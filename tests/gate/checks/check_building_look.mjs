// Mouse look in first person (docs/building/walk.js with mouse-look.js): the view turns by what the hand does, never by what the browser gets wrong.
// Chromium on Windows sends, now and then under pointer lock, one pointermove of hundreds to thousands of pixels (and often one right after the lock
// is taken); a headless browser has no real mouse and no real lock, so this check stands in for both: document.pointerLockElement, requestPointerLock
// and exitPointerLock are replaced before the page loads (the lock is granted a task later and pointerlockchange fires, as in a browser) and the
// page's own listener is fed synthetic pointermove streams (each followed by its mousemove, as Chromium sends them). It asserts:
//   normal motion turns by exactly movement x 0.0022 rad/px; a 2,000 px spike, a spike and its opposite correction, a spike right after the lock and a
//   bad sample among the coalesced samples of one event turn by less than 0.3 degrees beyond the good samples; fast flicks (a smooth one of 270 degrees,
//   an abrupt one, a short one) turn by exactly their movement; pitch stops at +-1.4 rad and the roll stays zero; nothing turns while the lock is
//   not ours or during the glide into first person, nothing carries over a lock -> unlock -> lock cycle, and the glide ends where it was going;
//   the glide out keeps orientation and position together (the orbit controls do not take the camera over); after five enter/leave cycles (one of
//   them a leave and an enter in the same task) one event turns once, there is one listener (Chromium: DevTools protocol) and the walker moves at its
//   speed (one ticker); a 2 s frame moves the walker by a tenth of a second's walk at most, and the movement the hand made meanwhile (the coalesced
//   samples of the event after it) is kept. Every case is judged by the page's own rules, so a slow or loaded runner does not change a verdict.
// Needs the network for the house (data.graphplaza.com) and FZK_SYSTEMS_DIR as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_look.mjs
import { launchBrowser, selectedBrowserName } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();

// the stand-in pointer lock, installed before any module of the page runs
function fakeLock() {
  const P = (window.__pl = { el: null, requests: 0 });
  Object.defineProperty(Document.prototype, "pointerLockElement", { configurable: true, get() { return P.el; } });
  Element.prototype.requestPointerLock = function () { P.requests++; const el = this; return new Promise((res) => setTimeout(() => { P.el = el; document.dispatchEvent(new Event("pointerlockchange")); res(); }, 0)); };
  Document.prototype.exitPointerLock = function () { if (!P.el) return; P.el = null; setTimeout(() => document.dispatchEvent(new Event("pointerlockchange")), 0); };
}
// helpers in the page: window.__ml
function helpers() {
  const a = window.reteBuilding, cv = a.renderer.domElement, V = a.camera.position.constructor;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(20); return !!f(); };
  const opt = (dx, dy) => ({ bubbles: true, composed: true, pointerType: "mouse", pointerId: 1, isPrimary: true, movementX: dx, movementY: dy });
  const stamp = (e, t) => { if (t != null) Object.defineProperty(e, "timeStamp", { value: t }); return e; };
  // one pointermove (and the mousemove Chromium sends after it); `co` lists the coalesced samples [[dx, dy], ...]; `t` its time stamp
  const move = (dx, dy = 0, co = null, t = null) => {
    const o = opt(dx, dy); if (co) o.coalescedEvents = co.map(([x, y], i) => stamp(new PointerEvent("pointermove", opt(x, y)), t == null ? null : t - (co.length - 1 - i) * 0.5));
    cv.dispatchEvent(stamp(new PointerEvent("pointermove", o), t)); cv.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, composed: true, movementX: dx, movementY: dy }));
  };
  // a stream of events 16.7 ms apart (one per 60 Hz frame) on a clock of its own: the verdicts do not depend on how fast the runner is.
  // Each stream starts at least 0.4 s after the last one ended (the filter's memory of recent samples has faded by then).
  let clock = 0;
  const stream = async (list, gap = 1000 / 60) => {
    let t = Math.max(performance.now(), clock + 400);
    for (const d of list) { const [x, y] = Array.isArray(d) ? d : [d, 0]; move(x, y, null, t); t += gap; }
    clock = t;
  };
  const next = (span) => { const t = Math.max(performance.now(), clock + 400); clock = t + span; return t; };   // the start of a hand-made stream
  const W = () => a.walk.state;
  const pose = () => ({ yaw: W().yaw, pitch: W().pitch });
  const k = () => 0.0022 * (a.tools && a.tools.sensitivity ? a.tools.sensitivity() : 1);
  const camYaw = () => { const f = new V(0, 0, -1).applyQuaternion(a.camera.quaternion); return Math.atan2(-f.x, f.y); };
  const roll = () => new V(1, 0, 0).applyQuaternion(a.camera.quaternion).z;   // the camera's right vector out of the horizontal plane
  const locked = () => until(() => W().locked && !!window.__pl.el);
  const rest = () => sleep(350);   // the filter's memory of the last samples fades
  window.__ml = { a, cv, V, sleep, until, move, stream, next, W, pose, k, camYaw, roll, locked, rest };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 800, height: 500 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await page.addInitScript(fakeLock);
  await routeFzkData(page);
  // Chromium: the DevTools protocol names the script of every listener (the count of mouse-look listeners after the cycles)
  const cdp = selectedBrowserName() === "chromium" ? await ctx.newCDPSession(page) : null;
  const scripts = new Map();
  if (cdp) { cdp.on("Debugger.scriptParsed", (p) => scripts.set(p.scriptId, p.url)); await cdp.send("Debugger.enable"); }
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
  await page.evaluate(helpers);
  const ev = (f, arg) => page.evaluate(f, arg);
  const ready = (Date.now() - t0) / 1000;

  // ---- first person, the lock taken
  const st = await ev(async () => {
    const { a, locked } = window.__ml; await a.loadWalk(); a.walk.enter({ x: 2, y: 2, yaw: 0, storey: 0 }); return { locked: await locked(), requests: window.__pl.requests, listens: typeof a.walk.lookStats === "function" };
  });
  check(st.locked && st.requests >= 1, "entering first person takes the pointer lock: " + JSON.stringify(st));
  check(st.listens, "app.walk.lookStats() exists");

  // ---- streams while locked
  const L = await ev(async () => {
    const { a, move, stream, next, W, pose, k, roll, rest, sleep } = window.__ml, K = k(), R = {};
    await rest(); move(0, 0); await sleep(30);   // whatever the lock left behind is gone
    const turn = async (f) => { const p0 = pose(); await f(); await sleep(20); const p1 = pose(); return { yaw: p1.yaw - p0.yaw, pitch: p1.pitch - p0.pitch }; };
    R.K = K;
    R.normal = await turn(() => stream(Array.from({ length: 10 }, () => [12, 5])));
    R.normalWant = { yaw: -120 * K, pitch: -50 * K };
    await rest(); const d0 = a.walk.lookStats().dropped;
    R.spike = await turn(() => stream([10, 10, 10, 2000, 10, 10, 10])); R.spikeWant = -60 * K; R.spikeDropped = a.walk.lookStats().dropped - d0;
    await rest(); R.pair = await turn(() => stream([10, 1500, -1500, 10, 10])); R.pairWant = -30 * K;
    await rest(); R.vspike = await turn(() => stream([[0, 4], [0, 4], [0, -1800], [0, 4], [0, 4]])); R.vspikeWant = -16 * K;
    // a bad sample among the coalesced samples of one event (what a 1000 Hz mouse sends between two frames)
    await rest();
    const co = [...Array(6).fill([5, 0]), [700, 0], ...Array(6).fill([5, 0])], probe = new PointerEvent("pointermove", { pointerType: "mouse", movementX: 760, coalescedEvents: co.map(([x]) => new PointerEvent("pointermove", { pointerType: "mouse", movementX: x })) });
    R.coalescedInit = probe.getCoalescedEvents().length === co.length;   // a browser that cannot construct them skips this case
    R.coalesced = await turn(async () => { const t = next(17); move(760, 0, co, t); move(5, 0, null, t + 17); }); R.coalescedWant = -65 * K;
    // flicks: a smooth one of 270 degrees, an abrupt one (450 px a frame from rest), a short one
    const bell = [30, 90, 180, 300, 380, 400, 340, 240, 130, 50];
    await rest(); R.bell = await turn(() => stream(bell)); R.bellWant = -bell.reduce((s, v) => s + v, 0) * K;
    // abrupt: 700 px a frame from rest is longer than any allowance, held, then confirmed by the next; short: 300 px among 10 px samples, used
    // because the next one goes the same way and it is within 2.5 allowances
    await rest(); let c0 = a.walk.lookStats().confirmed; R.abrupt = await turn(() => stream([700, 700, 700, 350])); R.abruptWant = -2450 * K; R.abruptConfirmed = a.walk.lookStats().confirmed - c0;
    await rest(); c0 = a.walk.lookStats().confirmed; R.short = await turn(() => stream([10, 10, 10, 300, 100, 20])); R.shortWant = -450 * K; R.shortConfirmed = a.walk.lookStats().confirmed - c0;
    await rest(); R.back = await turn(() => stream([-30, -120, -260, -380, -260, -120, -30])); R.backWant = 1200 * K;
    // pitch: up to the clamp and down to it, never a roll
    await rest(); await stream(Array.from({ length: 30 }, () => [40, -200])); R.pitchUp = W().pitch; R.rollUp = roll();
    await rest(); await stream(Array.from({ length: 30 }, () => [-40, 200])); R.pitchDown = W().pitch; R.rollDown = roll();
    a.walk.teleport(W().x, W().y, { pitch: 0 }); await sleep(50);
    R.stats = a.walk.lookStats();
    return R;
  });
  const near = (x, y, e = 1e-6) => Math.abs(x - y) <= e;
  const SMALL = 0.005;   // rad: 0.3 degrees
  check(near(L.normal.yaw, L.normalWant.yaw) && near(L.normal.pitch, L.normalWant.pitch), "normal motion turns by movement x 0.0022: " + JSON.stringify([L.normal, L.normalWant]));
  check(near(L.spike.yaw, L.spikeWant, SMALL) && L.spikeDropped >= 1, "a 2,000 px spike does not turn the view: " + JSON.stringify([L.spike.yaw, L.spikeWant, L.spikeDropped]));
  check(near(L.pair.yaw, L.pairWant, SMALL), "a spike and its opposite correction do not turn the view: " + JSON.stringify([L.pair.yaw, L.pairWant]));
  check(near(L.vspike.pitch, L.vspikeWant, SMALL), "a vertical spike does not tilt the view: " + JSON.stringify([L.vspike.pitch, L.vspikeWant]));
  if (L.coalescedInit) check(near(L.coalesced.yaw, L.coalescedWant, SMALL), "a bad coalesced sample is dropped and the good ones of the same event are kept: " + JSON.stringify([L.coalesced.yaw, L.coalescedWant]));
  check(near(L.bell.yaw, L.bellWant), "a smooth flick of 270 degrees turns by exactly its movement: " + JSON.stringify([L.bell.yaw, L.bellWant]));
  check(near(L.abrupt.yaw, L.abruptWant) && L.abruptConfirmed >= 1, "an abrupt flick (700 px a frame from rest, 309 degrees) turns by exactly its movement, held one sample and confirmed: " + JSON.stringify([L.abrupt.yaw, L.abruptWant, L.abruptConfirmed]));
  check(near(L.short.yaw, L.shortWant) && L.shortConfirmed >= 1, "a short flick (300 px among 10 px samples) turns by exactly its movement: " + JSON.stringify([L.short.yaw, L.shortWant, L.shortConfirmed]));
  check(near(L.back.yaw, L.backWant), "a flick the other way turns by exactly its movement: " + JSON.stringify([L.back.yaw, L.backWant]));
  check(near(L.pitchUp, 1.4) && near(L.pitchDown, -1.4), "pitch stops at +-1.4 rad: " + JSON.stringify([L.pitchUp, L.pitchDown]));
  check(Math.abs(L.rollUp) < 1e-9 && Math.abs(L.rollDown) < 1e-9, "no roll at either clamp: " + JSON.stringify([L.rollUp, L.rollDown]));

  // ---- the lock: nothing while it is not ours, the first event after taking it is dropped, nothing carries over a cycle
  const U = await ev(async () => {
    const { a, move, stream, W, pose, k, locked, rest, sleep, until } = window.__ml, K = k(), R = {};
    a.walk.freeMouse(); R.unlocked = await until(() => !W().locked && !window.__pl.el);
    const p0 = pose(), q0 = a.camera.quaternion.toArray();
    await stream([300, 300, 300, 2000, -700]); await sleep(30);
    R.whileFree = { yaw: W().yaw - p0.yaw, pitch: W().pitch - p0.pitch, cam: a.camera.quaternion.toArray().map((v, i) => Math.abs(v - q0[i])).reduce((m, v) => Math.max(m, v), 0) };
    a.walk.captureMouse(); R.relocked = await locked();
    const p1 = pose(); move(900, 300); await sleep(20); R.firstAfterLock = { yaw: W().yaw - p1.yaw, pitch: W().pitch - p1.pitch };
    const p2 = pose(); move(2000); await sleep(20); move(10); await sleep(20); R.spikeAfterLock = W().yaw - p2.yaw; R.spikeAfterLockWant = -10 * K;
    // three cycles with movement while free and the first event of each lock: none of it is kept
    const p3 = pose();
    for (let i = 0; i < 3; i++) {
      document.exitPointerLock(); await until(() => !W().locked); await stream([250, 250, -400]);
      a.walk.captureMouse(); await locked(); move(600, -200); await sleep(20);
    }
    R.cycles = { yaw: W().yaw - p3.yaw, pitch: W().pitch - p3.pitch };
    await rest(); const p4 = pose(); move(10); await sleep(20); R.after = W().yaw - p4.yaw; R.afterWant = -10 * K;
    return R;
  });
  check(U.unlocked && near(U.whileFree.yaw, 0) && near(U.whileFree.pitch, 0) && U.whileFree.cam < 1e-9, "nothing turns while the lock is not ours: " + JSON.stringify(U.whileFree));
  check(U.relocked && near(U.firstAfterLock.yaw, 0) && near(U.firstAfterLock.pitch, 0), "the first event after taking the lock is dropped: " + JSON.stringify(U.firstAfterLock));
  check(near(U.spikeAfterLock, U.spikeAfterLockWant, SMALL), "a spike right after the lock does not turn the view: " + JSON.stringify([U.spikeAfterLock, U.spikeAfterLockWant]));
  check(near(U.cycles.yaw, 0) && near(U.cycles.pitch, 0), "nothing accumulates over lock -> unlock -> lock cycles: " + JSON.stringify(U.cycles));
  check(near(U.after, U.afterWant), "after the cycles one event turns by exactly its movement: " + JSON.stringify([U.after, U.afterWant]));

  // ---- the glides: the mouse waits for the glide in, the glide out is one motion
  const G = await ev(async () => {
    const { a, move, W, camYaw, locked, sleep, until, V } = window.__ml, R = {};
    a.walk.leave(); await sleep(300);
    a.walk.enter({ x: 2, y: 2, yaw: 0.5, storey: 0, animate: true }); await locked();
    R.gliding = !!W().gliding; const y0 = W().yaw;
    for (let i = 0; i < 4 && W().gliding; i++) { move(40, 10); await sleep(40); }
    R.duringGlide = W().yaw - y0;
    await until(() => !W().gliding, 6000); await sleep(60);
    R.afterGlide = { yaw: W().yaw, cam: camYaw() };
    // the glide out from a view away from the house: at every frame the orientation is the slerp at the progress the position shows
    a.walk.teleport(-3, 5, { yaw: Math.PI / 2, pitch: 0 }); await sleep(300);
    const Q = a.camera.quaternion.constructor, q0 = a.camera.quaternion.clone(), p0 = a.camera.position.clone(), ss = [];
    let on = true; const rec = () => { if (!on) return; ss.push([a.camera.quaternion.clone(), a.camera.position.clone()]); requestAnimationFrame(rec); };
    a.walk.leave({ animate: true }); requestAnimationFrame(rec);
    await until(() => a.controls.enabled, 6000); await sleep(80); on = false;
    const q1 = a.camera.quaternion.clone(), p1 = a.camera.position.clone(), dist = p0.distanceTo(p1) || 1;
    R.leave = ss.filter(([, p]) => p.distanceTo(p1) > 1e-3).map(([q, p]) => { const e = Math.min(1, p0.distanceTo(p) / dist); return [+e.toFixed(3), +(q.angleTo(new Q().slerpQuaternions(q0, q1, e)) * 180 / Math.PI).toFixed(2)]; });
    R.leaveTurnDeg = +(q0.angleTo(q1) * 180 / Math.PI).toFixed(1); R.mode = a.mode;
    return R;
  });
  check(G.gliding && near(G.duringGlide, 0), "the mouse does not turn during the glide into first person: " + JSON.stringify(G.duringGlide));
  check(near(G.afterGlide.yaw, 0.5) && near(Math.atan2(Math.sin(G.afterGlide.cam - 0.5), Math.cos(G.afterGlide.cam - 0.5)), 0, 1e-4), "the glide in ends where it was going, no snap after it: " + JSON.stringify(G.afterGlide));
  const gap = G.leave.reduce((m, [, deg]) => Math.max(m, deg), 0);
  check(G.mode === "orbit" && G.leave.length >= 1 && gap < 2, "the glide out turns and moves together (the orbit controls do not take the camera over): largest error " + gap + " deg " + JSON.stringify(G.leave.slice(0, 6)) + " of a " + G.leaveTurnDeg + " deg turn");

  // ---- five enter/leave cycles: one listener, one ticker
  const C = await ev(async () => {
    const { a, move, W, k, locked, rest, sleep, until } = window.__ml, R = {};
    for (let i = 0; i < 5; i++) { a.walk.enter({ x: 2, y: 2, yaw: 0, storey: 0, animate: i % 2 === 0 }); await sleep(120); a.walk.leave({ animate: i % 2 === 1 }); await sleep(120); }
    a.walk.enter({ x: 2, y: 2, yaw: 0, storey: 0 }); a.walk.leave(); a.walk.enter({ x: 2, y: 2, yaw: 0, storey: 0 });   // a leave and an enter in the same task
    R.locked = await locked(); await until(() => !W().gliding); move(0, 0); await rest();   // the first event after the lock is dropped by design
    const s0 = a.walk.lookStats().events, y0 = W().yaw; move(10); await sleep(20);
    R.events = a.walk.lookStats().events - s0; R.turn = W().yaw - y0; R.want = -10 * k();
    // the walker's speed: 1.7 m/s, by the ticker's own (capped) frame time
    const rs = []; let on = true, lt = 0, lx = W().x, ly = W().y;
    const rec = (now) => { if (!on) return; if (lt) rs.push(Math.hypot(W().x - lx, W().y - ly) / (1.7 * Math.min(0.1, (now - lt) / 1000))); lt = now; lx = W().x; ly = W().y; requestAnimationFrame(rec); };
    dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true })); requestAnimationFrame(rec); await sleep(1800); on = false; dispatchEvent(new KeyboardEvent("keyup", { key: "d", bubbles: true }));
    const mid = rs.slice(2).sort((x, y) => x - y); R.speed = mid.length ? +mid[Math.floor(mid.length / 2)].toFixed(3) : null; R.speedFrames = mid.length;
    return R;
  });
  check(C.locked && C.events === 1 && near(C.turn, C.want), "after five enter/leave cycles one event is handled once and turns once: " + JSON.stringify(C));
  check(C.speed != null && C.speed > 0.85 && C.speed < 1.15, "one walk ticker after the cycles: the walker moves at its speed (x" + C.speed + " over " + C.speedFrames + " frames)");
  if (cdp) {
    const { result } = await cdp.send("Runtime.evaluate", { expression: "document" });
    const { listeners } = await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId });
    const mine = listeners.filter((l) => (l.type === "pointermove" || l.type === "mousemove") && /\/building\/walk\.js/.test(scripts.get(l.scriptId) || ""));
    check(mine.length === 1, "one mouse-look listener of walk.js on the document after five cycles: " + JSON.stringify(mine.map((l) => [l.type, l.lineNumber])));
  }

  // ---- a 2 s frame: the walker moves by a tenth of a second's walk at most, the hand's movement meanwhile is kept
  const H = await ev(async () => {
    const { a, move, W, k, rest, sleep } = window.__ml, R = {};
    a.walk.teleport(2, 2, { yaw: 0, pitch: 0 }); await rest();
    const ps = []; let on = true; const rec = () => { if (!on) return; ps.push([W().x, W().y]); requestAnimationFrame(rec); };
    dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true })); requestAnimationFrame(rec); await sleep(500);
    const y0 = W().yaw, b0 = performance.now(); while (performance.now() - b0 < 2000) { /* the page is busy for 2 s */ }
    move(600, 0, Array.from({ length: 40 }, () => [15, 0])); R.turn = W().yaw - y0; R.want = -600 * k();   // the backlog, as Chromium hands it over: one event, its samples coalesced
    await sleep(700); on = false; dispatchEvent(new KeyboardEvent("keyup", { key: "d", bubbles: true }));
    let mx = 0; for (let i = 1; i < ps.length; i++) mx = Math.max(mx, Math.hypot(ps[i][0] - ps[i - 1][0], ps[i][1] - ps[i - 1][1]));
    R.maxStep = +mx.toFixed(3); R.frames = ps.length; R.stats = a.walk.lookStats();
    return R;
  });
  check(H.frames >= 3 && H.maxStep <= 0.1 * 1.7 + 0.03, "a 2 s frame does not teleport the walker: the largest step in a frame is " + H.maxStep + " m (" + H.frames + " frames)");
  check(near(H.turn, H.want), "the movement made during a 2 s frame is kept (the coalesced samples of the event after it): " + JSON.stringify([H.turn, H.want]));
  check(errs.length === 0, "no page errors: " + errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, readyS: ready, seconds: (Date.now() - t0) / 1000, filter: L.stats, coalescedInit: L.coalescedInit }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 400)] }, null, 2)); process.exit(1); });
