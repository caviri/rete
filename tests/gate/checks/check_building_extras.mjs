// Crouching, the camera held to the face, and the television's picture in the FZK-Haus viewer (docs/building/walk.js, tools.js, photos-boot.js, tv-live.js, i18n/extras.js).
// Crouch (Left Ctrl or C hold; a tap of Ctrl toggles; Cmd does not crouch; Shift is still run): the eye eases from 1.65 m down to 1.0 m without a jump (bounded step per frame), the walk is
// 45 % of its speed (distance over simulated time), the release restores the eye, under a low roof slope (a point where the standing walker is blocked and the crouched one is not)
// the walker stays down after the release and stands up outside; the crouch is frozen in the air, ignored while flying (Ctrl stays fast, Shift stays down), and ended by the stair climb;
// Ctrl+W is prevented, Cmd keyup drops the held keys, a beforeunload question is armed only while Ctrl or C is held.
// Camera: with the camera instrument held, the right button held raises the body to the eye (centred, quarter turn, the screen fills most of the view height), the viewfinder is the
// live view (its canvas changes when the view turns), a picture taken while raised has no camera body in it, the release lowers it and restores the fov.
// Television: off / standby / unpowered (breaker tripped): no picture, no ticker; on and powered: a canvas that changes while the page animates and is frozen with animation off, an idle
// page renders nothing; the channels cycle; the dish misaligned or the multiswitch unplugged (the data's scenarios) is "no signal" while the House monitor input works; rain
// degrades the satellite quality (not the terrestrial one) and heavy rain gives "no signal"; es / de have every string.
// Switching the set on (the report "the TV freezes the page"): the boot card appears in the same call; the 5 s after have no task or frame longer than the page's own worst + 50 ms; neither
// the thermal nor the energy model is run; the Aerial pictures are made one small render at a time in the background (renderer state identical after each; first picture and a count that rises);
// walking meanwhile is as smooth as without the set; hidden: no picture is made, shown: it resumes; complete + animation off: nothing is rendered or scheduled.
// Needs the network for the house (data.graphplaza.com) and the weather unless FZK_SYSTEMS_DIR / FZK_WEATHER_DIR answer them. About 2 to 4 minutes with software GL (the pictures take a while there).
// Usage: FZK_SYSTEMS_DIR=D:/.../data/cad/systems PGPORT=8090 node check_building_extras.mjs   (EX_SHOTS=/out/ writes screenshots)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const SHOTS = process.env.EX_SHOTS || "";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); if (process.env.EX_TRACE) console.error((ok ? "ok   " : "FAIL ") + what.slice(0, 200)); };

async function openPage(browser, query, size) {
  const ctx = await browser.newContext({ viewport: size });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 240)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 240)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a) };
}

// helpers inside the page: key events with the codes the walker reads, a per-frame recorder on the page's own ticker, canvas hashes
const HELPERS = () => {
  const A = () => window.reteBuilding;
  const ex = window.__ex = {
    key(type, key, code, o = {}) { const e = new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, ctrlKey: key === "Control" ? type === "keydown" : !!o.ctrl, metaKey: /^Meta/.test(code) ? type === "keydown" : !!o.meta, shiftKey: key === "Shift" && type === "keydown" }); window.dispatchEvent(e); return e.defaultPrevented; },
    kd: (k, c, o) => ex.key("keydown", k, c, o), ku: (k, c, o) => ex.key("keyup", k, c, o),
    // record every frame for `ms` of real time: dt, eye z, crouch, position
    rec(ms, stop) {
      return new Promise((res) => {
        const out = [], t0 = performance.now();
        A().addTicker((dt) => { const i = A().walk.info(); out.push({ dt, z: i.flying ? i.z : A().camera.position.z, c: i.crouch, x: i.x, y: i.y }); if ((stop && stop()) || performance.now() - t0 > ms) { res(out); return false; } }, { scope: "3d" });
      });
    },
    // simulated seconds and distance covered while recording `ms`
    async run(ms) { const w = A().walk.info(), s = await ex.rec(ms), l = s[s.length - 1], T = s.reduce((a, f) => a + f.dt, 0); return { speed: Math.hypot(l.x - w.x, l.y - w.y) / T, dist: Math.hypot(l.x - w.x, l.y - w.y), T, s }; },
    waitFor(f, ms = 8000) { return new Promise((res) => { const t0 = performance.now(), id = setInterval(() => { let v = false; try { v = f(); } catch { /* not yet */ } if (v || performance.now() - t0 > ms) { clearInterval(id); res(!!v); } }, 40); }); },
    hash(cv) { const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; let h = 0; for (let i = 0; i < d.length; i += 7) h = (h * 31 + d[i]) | 0; return h; },
    px(cv) { const g = cv.getContext("2d"); return g.getImageData(0, 0, cv.width, cv.height); },
    diff(a, b) { let s = 0, n = 0; for (let i = 0; i < a.data.length; i += 16) { s += Math.abs(a.data[i] - b.data[i]); n++; } return s / n; },
    async blobPx(blob) { const b = await createImageBitmap(blob), c = new OffscreenCanvas(b.width, b.height), g = c.getContext("2d"); g.drawImage(b, 0, 0); return g.getImageData(0, 0, b.width, b.height); },
    frac(img, rgb, tol) { let n = 0, m = 0; for (let i = 0; i < img.data.length; i += 8) { m++; if (Math.abs(img.data[i] - rgb[0]) < tol && Math.abs(img.data[i + 1] - rgb[1]) < tol && Math.abs(img.data[i + 2] - rgb[2]) < tol) n++; } return n / m; },
  };
};

const main = async () => {
  const t0 = Date.now();
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser, "", { width: 960, height: 560 });
  await ev(HELPERS);
  await ev(() => { const A = window.reteBuilding; A.scenery && A.scenery.set({ animate: false }); });
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: SHOTS + name + ".png" }); };
  const START = [8.6, 1.3, -Math.PI / 4];
  const home = () => ev((s) => window.reteBuilding.walk.teleport(s[0], s[1], { yaw: s[2], storey: 0 }), START);
  await ev(async () => { await window.reteBuilding.walk.enter({ lock: false }); await window.reteBuilding.loadWalk(); if (window.reteBuilding.walk.setBodyMotion) window.reteBuilding.walk.setBodyMotion(false); });   // no head bob (walk.js): the crouch is measured on the eye alone
  await page.waitForFunction(() => window.reteBuilding.tools && window.reteBuilding.tools.visible(), null, { timeout: 30000 });
  await home(); await page.waitForTimeout(400);

  // ================= crouch =================
  const i0 = await ev(() => window.reteBuilding.walk.info());
  check(Math.abs(i0.z - 1.65) < 0.02 && i0.crouch === 0, "standing: the eye is at 1.65 m: " + JSON.stringify(i0));
  const sp0 = await ev(async () => { const p = window.__ex.run(900); window.__ex.kd("w", "KeyW"); const r = await p; window.__ex.ku("w", "KeyW"); return { speed: r.speed, dist: r.dist }; });
  await home();
  const spS = await ev(async () => { const p = window.__ex.run(900); window.__ex.kd("Shift", "ShiftLeft"); window.__ex.kd("w", "KeyW"); const r = await p; window.__ex.ku("w", "KeyW"); window.__ex.ku("Shift", "ShiftLeft"); return { speed: r.speed, dist: r.dist }; });
  check(Math.abs(sp0.speed - 1.7) < 0.15, "standing speed 1.7 m/s: " + sp0.speed.toFixed(2));
  check(Math.abs(spS.speed - 3.4) < 0.3, "Shift is still run (3.4 m/s): " + spS.speed.toFixed(2));
  await home();
  const down = await ev(async () => { const p = window.__ex.rec(1100); window.__ex.kd("Control", "ControlLeft"); return await p; });
  const zs = down.map((f) => f.z), fin = zs[zs.length - 1], maxStep = Math.max(...zs.slice(1).map((z, i) => Math.abs(z - zs[i]))), mono = zs.slice(1).every((z, i) => z <= zs[i] + 1e-6);
  check(Math.abs(fin - 1.0) < 0.02, "holding Left Ctrl lowers the eye to 1.0 m: " + fin);
  check(mono && maxStep <= 0.46 && zs.some((z) => z < 1.62 && z > 1.03), `the eye eases down: monotone, no jump (largest step ${maxStep.toFixed(3)} m, ${zs.filter((z) => z < 1.64 && z > 1.01).length} frames in between)`);
  notes.crouchFrames = zs.length; notes.crouchMaxStep = +maxStep.toFixed(3);
  await shot("crouch");
  const bu = await ev(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  check(bu === true, "a beforeunload question is armed while Ctrl is held");
  const spC = await ev(async () => { const p = window.__ex.run(1200); window.__ex.kd("w", "KeyW", { ctrl: true }); const r = await p; window.__ex.ku("w", "KeyW"); return { speed: r.speed, dist: r.dist }; });
  check(Math.abs(spC.speed / sp0.speed - 0.45) < 0.06 && spC.dist > 0.3, `crouched the walk is 45 % of the speed: ${spC.speed.toFixed(2)} vs ${sp0.speed.toFixed(2)} m/s`);
  const up = await ev(async () => { const p = window.__ex.rec(1000); window.__ex.ku("Control", "ControlLeft"); return await p; });
  const uz = up.map((f) => f.z);
  check(Math.abs(uz[uz.length - 1] - 1.65) < 0.02 && uz.slice(1).every((z, i) => z >= uz[i] - 1e-6) && Math.max(...uz.slice(1).map((z, i) => Math.abs(z - uz[i]))) <= 0.46, "releasing stands up again, eased, to 1.65 m: " + uz[uz.length - 1]);
  const bu2 = await ev(() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  check(bu2 === false, "the beforeunload question is gone after the release");
  // C holds, a tap of Ctrl toggles, Ctrl+W is prevented and still walks
  const ck = await ev(async () => { const X = window.__ex, A = window.reteBuilding; X.kd("c", "KeyC"); const a = await X.waitFor(() => A.walk.info().crouch > 0.99, 4000); X.ku("c", "KeyC"); const b = await X.waitFor(() => A.walk.info().crouch === 0, 4000); return { a, b }; });
  check(ck.a && ck.b, "C crouches while held and releases: " + JSON.stringify(ck));
  const tp = await ev(async () => { const X = window.__ex, A = window.reteBuilding; X.kd("Control", "ControlLeft"); X.ku("Control", "ControlLeft"); const on = await X.waitFor(() => A.walk.info().crouch > 0.99, 4000); const bu = (() => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })(); X.kd("Control", "ControlLeft"); X.ku("Control", "ControlLeft"); const off = await X.waitFor(() => A.walk.info().crouch === 0, 4000); return { on, off, bu }; });
  check(tp.on && tp.off && tp.bu === false, "a tap of Ctrl toggles the crouch on and off (no beforeunload question without a held key): " + JSON.stringify(tp));
  await home();
  const cw = await ev(async () => { const X = window.__ex, A = window.reteBuilding; X.kd("Control", "ControlLeft"); const w0 = A.walk.info(); const pr = X.kd("w", "KeyW", { ctrl: true }); const r = await X.run(700); X.ku("w", "KeyW"); X.ku("Control", "ControlLeft"); return { pr, dist: r.dist }; });
  check(cw.pr === true && cw.dist > 0.15, "Ctrl+W is prevented (what a page can) and still walks: " + JSON.stringify(cw));
  {   // mouse captured: Ctrl + any other key is cancelled and reaches no shortcut of the page; with the cursor free the shortcuts are back
    const cs = await ev(async () => {
      const X = window.__ex, A = window.reteBuilding, nap = (ms) => new Promise((r) => setTimeout(r, ms)), was = A.walk.info().mouse, out = {}; A.walk.captureMouse(); await nap(100); out.mouse0 = A.walk.info().mouse;
      const side0 = JSON.stringify(A.shell.state());
      X.kd("Control", "ControlLeft"); // dispatched on the body as a real key press is (on the window itself every listener would be "at target" and run in the order of registration); S is left out: Ctrl+S walks back
      const press = (k) => { const e = new KeyboardEvent("keydown", { key: k, code: "Key" + k.toUpperCase(), bubbles: true, cancelable: true, ctrlKey: true }); document.body.dispatchEvent(e); return e.defaultPrevented; };
      out.captured = ["u", "p", "f", "r", "j", "b", "k", "z"].map(press); X.ku("Control", "ControlLeft");
      await nap(300); out.shellSame = JSON.stringify(A.shell.state()) === side0; if (!out.shellSame) out.shell = [side0, JSON.stringify(A.shell.state())]; out.palette = !!(document.querySelector("#palette") && !document.querySelector("#palette").hidden && document.querySelector("#palette").offsetParent);
      if (A.walk.info().crouch > 0) { X.kd("Control", "ControlLeft"); X.ku("Control", "ControlLeft"); await X.waitFor(() => A.walk.info().crouch === 0, 4000); }
      A.walk.freeMouse(); await nap(100); out.mouse1 = A.walk.info().mouse;
      out.free = press("y");   // a key the page has no shortcut for: not cancelled by the walk with the cursor free
      if (was === "free") A.walk.freeMouse(); else A.walk.captureMouse(); await nap(100);
      return out;
    });
    check(cs.mouse0 === "captured" && cs.captured.every((v) => v === true) && cs.shellSame && !cs.palette && cs.mouse1 === "free" && cs.free === false, "mouse captured: Ctrl + U, P, F, R, J, B, K, Z are cancelled and open nothing; with the cursor free the walk cancels nothing: " + JSON.stringify(cs));
  }
  {   // the walker's body: standing still the camera breathes a few millimetres (the eye the walker reports does not move); none with the page's animation off or setBodyMotion(false)
    const bm = await ev(async () => {
      const A = window.reteBuilding, nap = (ms) => new Promise((r) => setTimeout(r, ms)), an0 = A.scenery.get().animate;
      const range = async (ms) => { const zs = [], t0 = performance.now(); while (performance.now() - t0 < ms) { zs.push(A.walk.bodyMotion().offsetM); await new Promise((r) => requestAnimationFrame(r)); } return +((Math.max(...zs) - Math.min(...zs)) * 1000).toFixed(2); };
      A.scenery.set({ animate: true }); A.walk.setBodyMotion(true); await nap(300); const on = await range(3000), info = A.walk.bodyMotion();
      A.scenery.set({ animate: false }); await nap(600); const still = await range(1000);
      A.scenery.set({ animate: true }); A.walk.setBodyMotion(false); await nap(300); const off = await range(1000);
      A.scenery.set({ animate: an0 });
      return { on, still, off, info };
    });
    check(bm.on >= 2 && bm.on <= 8 && bm.still <= 0.3 && bm.off <= 0.3 && bm.info.on === true, "standing still the camera breathes 2 to 8 mm in 3 s (the body's own offset); not with the animation off, not with setBodyMotion(false) (mm): " + JSON.stringify(bm));
  }
  // Cmd: the keyup drops every held key
  await home();
  const mc = await ev(async () => {
    const X = window.__ex, A = window.reteBuilding; X.kd("w", "KeyW"); X.kd("Meta", "MetaLeft"); await new Promise((r) => setTimeout(r, 500)); const c = A.walk.info().crouch;
    X.ku("Meta", "MetaLeft"); await new Promise((r) => setTimeout(r, 150)); const r = await X.run(600); return { c, dist: r.dist, crouchAfter: await X.waitFor(() => A.walk.info().crouch === 0, 4000) };
  });
  check(mc.c === 0 && mc.dist < 0.03 && mc.crouchAfter, "Cmd does not crouch; its keyup clears the held W (no stuck key): " + JSON.stringify(mc));
  // jump: the crouch is frozen in the air (decision), flight ignores it
  await home();
  const jp = await ev(async () => {
    const X = window.__ex, A = window.reteBuilding; X.kd("c", "KeyC"); await X.waitFor(() => A.walk.info().crouch > 0.99, 4000);
    const p = X.rec(700); A.walk.jump(); const s = await p; X.ku("c", "KeyC"); await X.waitFor(() => A.walk.info().crouch === 0, 4000);
    return { cs: [...new Set(s.filter((f) => f.z > 1.01).map((f) => f.c))], up: Math.max(...s.map((f) => f.z)) };
  });
  check(jp.cs.length === 1 && jp.cs[0] === 1 && jp.up > 1.05, "in the air the crouch is frozen (the jump starts from the crouched eye): " + JSON.stringify(jp));
  const fl = await ev(async () => {
    const X = window.__ex, A = window.reteBuilding; A.walk.setFlying(true); await new Promise((r) => setTimeout(r, 300));
    const z0 = A.walk.info().z; X.kd("Control", "ControlLeft"); await new Promise((r) => setTimeout(r, 500)); const c = A.walk.info().crouch; X.ku("Control", "ControlLeft");
    X.kd(" ", "Space"); await new Promise((r) => setTimeout(r, 900)); const z1 = A.walk.info().z; X.ku(" ", "Space");
    X.kd("Shift", "ShiftLeft"); await new Promise((r) => setTimeout(r, 900)); const z2 = A.walk.info().z; X.ku("Shift", "ShiftLeft");
    A.walk.setFlying(false); return { z0, c, z1, z2, flying: A.walk.isFlying() };
  });
  check(fl.c === 0 && fl.z1 > fl.z0 + 0.1 && fl.z2 < fl.z1 - 0.1, "flight is unaffected: Ctrl does not crouch, Space rises, Shift descends: " + JSON.stringify(fl));
  // under a low roof slope: a point the standing walker cannot enter and the crouched one can
  const low = await ev(async () => {
    const A = window.reteBuilding, W = A.walk; let P = null;
    for (let x = 0.5; x < 12 && !P; x += 0.2) for (let y = 0.5; y < 10 && !P; y += 0.2) if (W.blocked(x, y, 1, 1.7) && !W.blocked(x, y, 1, 1.0)) {
      for (const [dx, dy] of [[0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]]) { const q = [x + dx, y + dy]; if (!W.blocked(q[0], q[1], 1, 1.7)) { P = { x, y, q, d: [-dx, -dy] }; break; } }
    }
    return P;
  });
  check(!!low, "found a place upstairs where only the crouched walker can stand: " + JSON.stringify(low));
  if (low) {
    const u = await ev(async (P) => {
      const X = window.__ex, A = window.reteBuilding, W = A.walk; W.teleport(P.q[0], P.q[1], { storey: 1, yaw: 0 }); await new Promise((r) => setTimeout(r, 300));
      const stand = W.info(); W.step(P.d[0] * 0.8, P.d[1] * 0.8); const sm = W.info(); // standing: stopped before it
      X.kd("c", "KeyC"); await X.waitFor(() => W.info().crouch > 0.99, 4000);
      const moved = W.step(P.d[0] * 0.8, P.d[1] * 0.8); const under = W.info(); const standOk = !W.blocked(under.x, under.y, 1, 1.7);
      X.ku("c", "KeyC"); const s = await X.rec(900); const held = W.info();
      W.step(-P.d[0] * 1.2, -P.d[1] * 1.2); const rel = await X.waitFor(() => W.info().crouch === 0, 6000); const out = W.info();
      return { moved, standOk, heldCrouch: held.crouch, heldZ: held.z, rel, out: out.z, standMoved: Math.hypot(sm.x - stand.x, sm.y - stand.y), storey: out.storey };
    }, low);
    check(u.moved > 0.1 && u.standOk === false, "crouched, the walker goes in under the slope where the standing one is blocked: " + JSON.stringify(u));
    check(u.heldCrouch > 0.99 && u.heldZ < 3.8, "after the release it stays crouched under the low obstacle: " + JSON.stringify({ c: u.heldCrouch, z: u.heldZ }));
    check(u.rel && Math.abs(u.out - (u.storey ? 2.701 : 0.001) - 1.65) < 0.05, "and stands up once it is clear: " + JSON.stringify({ rel: u.rel, z: u.out }));
  }
  // the stair: the crouch is ignored during the climb, which ends standing
  await ev((s) => { window.reteBuilding.walk.teleport(s[0], s[1], { yaw: s[2], storey: 0 }); }, START);
  const st = await ev(async () => {
    const X = window.__ex, A = window.reteBuilding, W = A.walk; X.kd("Control", "ControlLeft"); await X.waitFor(() => W.info().crouch > 0.99, 4000);
    const ok = W.climb(); const p = X.rec(45000, (r) => !W.state.climbing); const s = await Promise.race([p, new Promise((r) => setTimeout(() => r(null), 45500))]);   // the climb follows the spiral stair now (stair-walk.js): a turn of the stair takes longer than the old straight glide, and longer still on a slow machine
    const fin = W.info(); X.ku("Control", "ControlLeft"); await X.waitFor(() => W.info().crouch === 0 || true, 100);
    return { ok, climbing: W.state.climbing, storey: fin.storey, z: fin.z, steps: s ? Math.max(...s.slice(1).map((f, i) => Math.abs(f.z - s[i].z))) : null };
  });
  check(st.ok && st.climbing === false && st.storey === 1 && st.steps != null && st.steps < 0.3, "the stair climb from a crouch has no jump in the eye and ends upstairs: " + JSON.stringify(st));
  await ev(() => { const W = window.reteBuilding.walk; W.teleport(8.6, 1.3, { yaw: -Math.PI / 4, storey: 0 }); });
  await page.waitForTimeout(300);

  // ================= the camera at the face =================
  const cam = await ev(async () => {
    const centre = (p) => { const th = p.rotation[0], c = p.screen.c, s = p.scale; return [p.position[0] + s * c[0], p.position[1] + s * (c[1] * Math.cos(th) - c[2] * Math.sin(th)), p.position[2] + s * (c[1] * Math.sin(th) + c[2] * Math.cos(th))]; };
    const A = window.reteBuilding, X = window.__ex; A.tools.page(2); A.tools.select("camera"); await new Promise((r) => setTimeout(r, 900));
    const cv = A.renderer.domElement, p0 = A.tools.heldPose(); const fov0 = A.camera.fov;
    cv.dispatchEvent(new PointerEvent("pointerdown", { button: 2, buttons: 2, bubbles: true, pointerType: "mouse", pointerId: 7 }));
    const up = await X.waitFor(() => A.tools.raised() > 0.99 && Math.abs(A.camera.fov - 28) < 1, 8000);
    await new Promise((r) => setTimeout(r, 300)); const p1 = A.tools.heldPose(), v1 = X.px(p1.viewfinder);
    A.walk.teleport(8.6, 1.3, { yaw: -Math.PI / 4 + 0.9 }); A.requestRender(); await new Promise((r) => setTimeout(r, 900)); const v2 = X.px(A.tools.heldPose().viewfinder);
    const ph = await A.photos.take({ source: "test" }), g = await A.photos.get(ph.id), pimg = await X.blobPx(g.blob), ph2 = await A.photos.take({ instrument: true }), g2 = await A.photos.get(ph2.id), pimg2 = await X.blobPx(g2.blob);
    const body = [42, 47, 54], capBody = X.frac(pimg, body, 14), tmp = document.createElement("canvas"); tmp.width = cv.width; tmp.height = cv.height; tmp.getContext("2d").drawImage(cv, 0, 0);
    const cvBody = X.frac(tmp.getContext("2d").getImageData(0, 0, tmp.width, tmp.height), body, 14);
    window.__vf = X.hash(p1.viewfinder);
    return { up, p0, p1: { ...p1, viewfinder: null }, centre: centre(p1), vfDiff: X.diff(v1, v2), capBody, cvBody, withBody: X.diff(pimg, pimg2), fovRaised: A.camera.fov, fov0, size: [p1.viewfinder.width, p1.viewfinder.height] };
  });
  const hr = Math.tan(19 * Math.PI / 180) * 0.16;
  check(cam.up && cam.p1.raise > 0.99, "right button held: the camera body is raised (ease finished): " + cam.p1.raise);
  check(Math.abs(cam.centre[0]) < 0.01 && Math.abs(cam.centre[1]) < 0.01 && cam.centre[2] > -0.25 && cam.centre[2] < -0.1 && Math.abs(cam.p1.rotation[0] - Math.PI / 2) < 0.05, "the raised pose: the screen is centred on the view axis, 16 cm away, turned to the eye: " + JSON.stringify([cam.centre, cam.p1.rotation]));
  check(cam.p0.position[0] > 0.04 && cam.p0.position[1] < -0.03 && cam.p0.raise === 0, "lowered it was at the lower right: " + JSON.stringify(cam.p0.position));
  check(Math.abs((cam.p1.screen.h * cam.p1.scale) / (2 * hr) - 0.82) < 0.04, "the screen fills 82 % of the view height: " + ((cam.p1.screen.h * cam.p1.scale) / (2 * hr)).toFixed(2));
  check(cam.vfDiff > 2, "the viewfinder is the live view: its canvas changes when the view turns (" + cam.vfDiff.toFixed(1) + ")");
  check(cam.withBody > 6, `the picture taken while raised has no camera body; one taken with "include the held instrument" has it (they differ by ${cam.withBody.toFixed(1)})`);
  await shot("camera_raised");
  const lo = await ev(async () => { const A = window.reteBuilding, X = window.__ex; A.renderer.domElement.dispatchEvent(new PointerEvent("pointerup", { button: 2, buttons: 0, bubbles: true, pointerType: "mouse", pointerId: 7 })); const ok = await X.waitFor(() => A.tools.raised() === 0 && Math.abs(A.camera.fov - 70) < 0.01, 8000); await new Promise((r) => setTimeout(r, 200)); return { ok, p: A.tools.heldPose(), fov: A.camera.fov }; });
  check(lo.ok && lo.p.position[0] > 0.04 && lo.fov === 70, "release lowers the camera and restores the fov: " + JSON.stringify({ ok: lo.ok, x: lo.p.position[0], fov: lo.fov }));
  await shot("camera_lowered");
  await ev(() => { window.reteBuilding.tools.select("hand"); });

  // ================= the television =================
  await home(); await page.waitForTimeout(300);
  const off0 = await ev(() => { const A = window.reteBuilding; A.setState("tv-set", "off"); const i = A.tv.info(); return { i, vis: A.tv.screen.visible }; });
  check(!off0.vis && !off0.i.ticking && off0.i.state === "off", "off: dark screen, no ticker: " + JSON.stringify({ vis: off0.vis, t: off0.i.ticking }));
  const sb = await ev(() => { const A = window.reteBuilding; A.setState("tv-set", "standby"); return { vis: A.tv.screen.visible, t: A.tv.info().ticking }; });
  check(!sb.vis && !sb.t, "standby: dark screen, no ticker");
  // ---- switching the set on (the freeze of the report): the boot card at once, no long task, nothing of the models started, the Aerial pictures made in the background ----
  await ev(() => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const duck = () => ({ set(x, y) { this.x = x; this.y = y; return this; }, copy(o) { this.x = o.x; this.y = o.y; this.z = o.z; this.w = o.w; this.r = o.r; this.g = o.g; this.b = o.b; return this; } });
    const snap = () => { const R = A.renderer; return JSON.stringify([R.getPixelRatio(), R.getSize(duck()), R.getViewport(duck()), R.getScissor(duck()), R.getScissorTest(), R.getClearColor(duck()), R.getClearAlpha(), R.autoClear, R.info.autoReset, R.shadowMap.autoUpdate, R.getRenderTarget() === null, A.camera.aspect, R.domElement.width, R.domElement.height]); };
    const lt = [], fr = []; let po = null; try { po = new PerformanceObserver((l) => l.getEntries().forEach((e) => lt.push(Math.round(e.duration)))); po.observe({ entryTypes: ["longtask"] }); } catch { po = null; }
    let run = true, last = performance.now(); (function f(n) { fr.push([Math.round(n), n - last]); last = n; if (run) requestAnimationFrame(f); })(last);
    const X = window.__tvx = { A, sleep, snap, lt, fr, tl: [], bad: 0, t0: 0, s0: snap(), timer: 0, stop() { run = false; clearInterval(X.timer); po && po.disconnect(); },
      async sample(ms, walk) { fr.length = 0; lt.length = 0; const g0 = A.tv.info().gen; if (walk) window.__ex.kd("w", "KeyW"); await sleep(ms); if (walk) window.__ex.ku("w", "KeyW"); const g1 = A.tv.info().gen, d = fr.map((f) => f[1]).sort((a, b) => a - b); return { med: Math.round(d[d.length >> 1] || 0), max: Math.round(d[d.length - 1] || 0), lt: Math.max(0, ...lt), renders: g1.renders - g0.renders, skipped: g1.skipped - g0.skipped }; } };
  });
  const walkBase = await ev(async () => { const X = window.__tvx; X.A.scenery.set({ animate: true }); await X.sleep(600); return X.sample(2200, true); });
  await home(); await page.waitForTimeout(300);
  // EX_PROFILE=1: a CPU profile of the page for the switch-on window, the functions with the most time in notes.tvProfile (a debugging aid; off by default)
  const cdp = process.env.EX_PROFILE ? await page.context().newCDPSession(page) : null;
  if (cdp) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 500 }); await cdp.send("Profiler.start"); }
  const sw = await ev(async () => {
    const X = window.__tvx, A = X.A, ex = window.__ex, ev0 = { thermal: 0, energy: 0 }; A.on("thermal", () => ev0.thermal++); A.on("energy", () => ev0.energy++);
    // the check's own read-backs of the screen canvas (getImageData, toDataURL) are long tasks of their own with a software renderer (measured: 250 ms in the window): the hash of the
    // standby screen is taken before the windows, the boot card is copied canvas to canvas at the switch-on and read only after the window
    const h0 = ex.hash(A.tv.canvas());
    A.scenery.set({ animate: true }); await X.sleep(600); X.fr.length = 0; X.lt.length = 0; await X.sleep(4000);   // the page's own frames for as long as the window below
    const bd = X.fr.map((f) => f[1]).sort((a, b) => a - b), base = { med: Math.round(bd[bd.length >> 1]), max: Math.round(bd[bd.length - 1]), lt: Math.max(0, ...X.lt) }; X.fr.length = 0; X.lt.length = 0;
    X.s0 = X.snap();
    X.t0 = performance.now(); X.timer = setInterval(() => { const g = A.tv.info().gen; const l = X.tl[X.tl.length - 1]; if (!l || l[1] !== g.fresh) X.tl.push([Math.round(performance.now() - X.t0), g.fresh]); if (X.snap() !== X.s0) X.bad++; }, 50);
    A.setState("tv-set", "on"); const sync = performance.now() - X.t0;
    const i1 = A.tv.info(), cv = A.tv.canvas(), copy = document.createElement("canvas"); copy.width = cv.width; copy.height = cv.height; copy.getContext("2d").drawImage(cv, 0, 0);
    await X.sleep(5000);
    const bootPng = copy.toDataURL("image/png"), boot = { boot: i1.boot, showing: i1.showing, changed: ex.hash(copy) !== h0, gen: i1.gen.renders };
    return { base, boot, bootPng, sync: Math.round(sync), w: { lt: Math.max(0, ...X.lt), maxFrame: Math.round(Math.max(0, ...X.fr.map((f) => f[1]))) }, ev0, tl: X.tl.slice(), bad: X.bad, info: A.tv.info().gen };
  });
  if (cdp) {
    const { profile } = await cdp.send("Profiler.stop"), self = new Map(), byId = new Map(profile.nodes.map((n) => [n.id, n]));
    profile.samples.forEach((id, i) => { const n = byId.get(id), f = n.callFrame, k = (f.functionName || "(anon)") + " " + f.url.replace(/^.*\/building\//, "") + ":" + (f.lineNumber + 1); self.set(k, (self.get(k) || 0) + (profile.timeDeltas[i] || 0) / 1000); });
    notes.tvProfile = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, ms]) => Math.round(ms) + " ms " + k);
  }
  if (SHOTS) { const { writeFile } = await import("node:fs/promises"); await writeFile(SHOTS + "tv_boot_card.png", Buffer.from(sw.bootPng.split(",")[1], "base64")); }
  notes.tvSwitchOn = { syncMs: sw.sync, base: sw.base, window5s: sw.w, walkBase, gen: sw.info };
  check(sw.boot.boot && sw.boot.showing && sw.boot.changed && sw.boot.gen === 0 && sw.sync < 150, "switching on shows the boot card in the same call (before any frame), nothing is rendered for the Aerial yet: " + JSON.stringify({ boot: sw.boot, syncMs: sw.sync }));
  const bound = Math.round(Math.max(sw.base.max, sw.base.lt) * 1.25) + 50;   // software GL frames of the page itself vary by a quarter from one 4 s to the next
  check(sw.w.lt <= bound && sw.w.maxFrame <= bound + 50, `the 5 s after switch-on have no task or frame longer than the page's own worst of 4 s before (${sw.base.max} ms) x 1.25 + 50 ms: ` + JSON.stringify({ longtask: sw.w.lt, maxFrame: sw.w.maxFrame, base: sw.base, bound }));
  check(sw.ev0.thermal === 0 && sw.ev0.energy === 0, "the television does not run the thermal or the energy model (no event of either in the 5 s): " + JSON.stringify(sw.ev0));
  check(sw.bad === 0, "every background render leaves the renderer as it was (size, pixel ratio, viewport, scissor, clear colour, autoClear, shadow autoUpdate, target null, camera aspect): bad snapshots " + sw.bad);
  // walking while it generates: the frames stay as smooth as walking without the set (the generation waits while the view moves and the page is slow)
  const wkOn = await ev(async () => { const X = window.__tvx; const r = await X.sample(3000, true); return r; });
  await home(); await page.waitForTimeout(300);
  notes.tvWalking = { without: walkBase, generating: wkOn };
  check(wkOn.med <= walkBase.med * 1.3 + 25 && wkOn.max <= Math.max(walkBase.max, sw.base.max) * 1.3 + 80, "walking while the Aerial is generated stays as smooth as walking without the set (median and worst frame): " + JSON.stringify({ generating: wkOn, without: walkBase }));
  await ev(() => { window.reteBuilding.scenery.set({ animate: true }); });
  const on1 = await ev(async () => { const A = window.reteBuilding, X = window.__ex; const ok = await X.waitFor(() => A.tv.info().showing && A.tv.info().ticking, 8000); const cv = A.tv.canvas(); const h = [X.hash(cv)]; for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 450)); h.push(X.hash(cv)); } return { ok, n: new Set(h).size, info: A.tv.info() }; });
  check(on1.ok && on1.info.signal.status === "good" && on1.n >= 3, "on and powered: the screen shows a programme that changes while the page animates: " + JSON.stringify({ ok: on1.ok, distinct: on1.n, ch: on1.info.channel, baked: on1.info.baked }));
  await shot("tv_ch1_aerial");
  // ---- the Aerial fills in progressively and then the page is idle ----
  const midPng = await ev(() => window.reteBuilding.tv.canvas().toDataURL("image/png"));
  const png = async (name, d) => { if (SHOTS) { const { writeFile } = await import("node:fs/promises"); await writeFile(SHOTS + name + ".png", Buffer.from(d.split(",")[1], "base64")); } };
  await png("tv_aerial_receiving", midPng);
  const prog = await ev(async () => {
    const X = window.__tvx, A = X.A; A.scenery.set({ animate: false }); X.lt.length = 0; const t1 = performance.now(); let done = false;
    while (performance.now() - t1 < 100000) { await X.sleep(150); const g = A.tv.info().gen; if (g.complete && g.fresh >= g.target) { done = true; break; } }
    await X.sleep(300); const g = A.tv.info().gen;
    return { done, lt: Math.max(0, ...X.lt), tl: X.tl.slice(), bad: X.bad, gen: g, frames: A.tv.info().frames, png: A.tv.canvas().toDataURL("image/png"), pending: g.pending };
  });
  await png("tv_aerial_complete", prog.png);
  const counts = [...new Set(prog.tl.map((x) => x[1]))], first = prog.tl.find((x) => x[1] >= 1);
  notes.tvAerial = { firstFrameMs: first && first[0], timeline: prog.tl.filter((x, i) => i % 2 === 0).slice(0, 16), maxRenderMs: prog.gen.maxRenderMs, warmed: prog.gen.warmed + "/" + prog.gen.warmTotal, skipped: prog.gen.skipped, longtaskWhileGenerating: prog.lt };
  check(prog.done && prog.gen.fresh === prog.gen.target && !prog.gen.dead, "the Aerial pictures all arrive in the background (" + prog.gen.target + " of them): " + JSON.stringify({ done: prog.done, fresh: prog.gen.fresh, dead: prog.gen.dead }));
  check(first && first[0] < 60000 && counts.length >= 6, "the Aerial is available progressively: the first picture arrives (software GL: within 60 s) and the count rises step by step: " + JSON.stringify({ firstMs: first && first[0], distinct: counts.length, counts: counts.slice(0, 14) }));
  check(prog.gen.maxRenderMs < 1500 && prog.bad === 0, "one background slice is one small render (software GL, first sight of far geometry: under 1.5 s; a real GPU: a few ms) and the renderer is as it was after each: " + JSON.stringify({ maxRenderMs: prog.gen.maxRenderMs, bad: prog.bad }));
  // (the walker itself may draw a few frames: the set on is compared with the same seconds with the set in standby)
  const done1 = await ev(async () => { const A = window.reteBuilding, X = window.__tvx; await X.sleep(500); const f0 = A.frameCount, d0 = A.tv.info().draws; await X.sleep(1500); const g = A.tv.info().gen, on = { frames: A.frameCount - f0, draws: A.tv.info().draws - d0, ticking: A.tv.info().ticking, pending: g.pending, renders: g.renders };
    A.setState("tv-set", "standby"); await X.sleep(500); const f1 = A.frameCount; await X.sleep(1500); on.framesStandby = A.frameCount - f1; A.setState("tv-set", "on"); await X.sleep(1700); return on; });
  check(done1.frames <= done1.framesStandby + 3 && done1.draws === 0 && !done1.ticking && !done1.pending, "generation complete, animation off, the set on: nothing is rendered, drawn or scheduled: " + JSON.stringify(done1));
  // a hidden page makes no pictures; shown again (the next interaction) it goes on; while it does the old pictures keep playing (the look of the day changed)
  const hid = await ev(async () => {
    const A = window.reteBuilding, X = window.__tvx, time0 = A.sun.get().time; window.__time0 = time0; Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange"));
    A.sun.set({ time: 18.5 }); await X.sleep(1800); const g0 = A.tv.info().gen, f0 = A.tv.info().frames, r0 = g0.renders;
    await X.sleep(1500); const g1 = A.tv.info().gen;
    delete document.hidden; document.dispatchEvent(new Event("visibilitychange"));
    const t1 = performance.now(); let up = false; while (performance.now() - t1 < 40000) { await X.sleep(100); if (A.tv.info().gen.fresh >= 1) { up = true; break; } }
    return { hiddenRenders: g1.renders - r0, fresh0: g0.fresh, frames: f0, resumed: up, framesAfter: A.tv.info().frames, ms: Math.round(performance.now() - t1) };
  });
  check(hid.hiddenRenders === 0 && hid.fresh0 === 0 && hid.frames === 12 && hid.resumed && hid.framesAfter === 12, "hidden page: no picture is made (the old " + hid.frames + " keep playing); shown again: it resumes and refreshes them: " + JSON.stringify(hid));
  await ev(async () => { const A = window.reteBuilding, X = window.__tvx; A.sun.set({ time: window.__time0 }); const t1 = performance.now(); while (performance.now() - t1 < 100000) { await X.sleep(150); const g = A.tv.info().gen; if (g.complete && g.fresh >= g.target) break; } await X.sleep(300); });   // back to the first look, all fresh again: the checks below start from an idle set
  await ev(() => window.__tvx.stop());
  const idle = await ev(async () => {
    const A = window.reteBuilding, X = window.__ex; A.scenery.set({ animate: false }); await new Promise((r) => setTimeout(r, 700)); const cv = A.tv.canvas(), h0 = X.hash(cv), d0 = A.tv.info().draws;
    await new Promise((r) => setTimeout(r, 1500)); return { same: X.hash(cv) === h0, draws: A.tv.info().draws - d0, ticking: A.tv.info().ticking };
  });
  check(idle.same && idle.draws === 0 && !idle.ticking, "animation off: the frame is frozen and nothing ticks: " + JSON.stringify(idle));
  await ev(() => { window.reteBuilding.scenery.set({ animate: true }); });
  const chn = await ev(async () => {
    const A = window.reteBuilding, X = window.__ex, cv = A.tv.canvas(), res = [];
    for (let i = 0; i < 4; i++) { const before = X.px(cv); A.tv.next(); await new Promise((r) => setTimeout(r, 900)); const i2 = A.tv.info(); res.push({ n: i2.channel.num, d: X.diff(before, X.px(cv)), q: i2.signal.q, st: i2.signal.status }); window.__chShot = window.__chShot || {}; }
    return res;
  });
  check(chn.map((c) => c.n).join() === "2,3,4,1" && chn.every((c) => c.d > 3), "next channel steps 2, 3, 4 and back to 1 and each changes the picture: " + JSON.stringify(chn));
  for (const [n, nm] of [[2, "weather"], [3, "test"], [4, "monitor"]]) { await ev((k) => { window.reteBuilding.tv.setChannel(k); }, n); await page.waitForTimeout(900); await shot("tv_ch" + n + "_" + nm); }
  await ev(() => { const A = window.reteBuilding; A.tv.setChannel(1); A.tv.prev(); });
  check((await ev(() => window.reteBuilding.tv.info().channel.num)) === 4, "previous channel goes back (1 -> 4)");
  const acts = await ev(() => window.reteBuilding.tv.actions("tv-set").map((a) => a.id));
  check(["next", "prev", "signal"].every((k) => acts.includes(k)), "the remote verbs are offered: " + acts.join());
  await ev(() => { const A = window.reteBuilding; A.tv.setChannel(1); A.tv.signalInfo(true); }); await page.waitForTimeout(700); await shot("tv_signal_info");
  await ev(() => window.reteBuilding.tv.signalInfo(false));
  // the supply logic: the dish out of line, the multiswitch unplugged, the breaker tripped
  const sc = await ev(async () => {
    const A = window.reteBuilding, X = window.__ex, out = {}; A.tv.setChannel(1); await new Promise((r) => setTimeout(r, 500));
    for (const id of ["tv-dish-misaligned", "tv-multiswitch-unplugged"]) {
      A.svc.resetStates(); A.svc.applyScenario(id); A.setState("tv-set", "on"); await new Promise((r) => setTimeout(r, 700)); const i = A.tv.info(); A.tv.setChannel(2); await new Promise((r) => setTimeout(r, 500)); const i2 = A.tv.info();
      A.tv.setChannel(4); await new Promise((r) => setTimeout(r, 500)); const i4 = A.tv.info(); A.tv.setChannel(1);
      out[id] = { sat: [i.signal.status, i.signal.connected, i.showing, i.signal.reason], dtt: i2.signal.status, hdmi: [i4.signal.status, i4.signal.q, i4.showing], dish: A.getState("tv-dish") };
      if (id === "tv-dish-misaligned") { await new Promise((r) => setTimeout(r, 400)); }
    }
    return out;
  });
  for (const id of ["tv-dish-misaligned", "tv-multiswitch-unplugged"]) check(sc[id].sat[0] === "none" && sc[id].sat[1] === false && sc[id].sat[2] === true && sc[id].hdmi[0] === "good" && sc[id].hdmi[1] === 1 && sc[id].hdmi[2] === true, `scenario ${id}: "No signal" on the satellite channel (the set still shows it), the House monitor input works: ` + JSON.stringify(sc[id]));
  check(sc["tv-dish-misaligned"].dish === "misaligned", "the dish scenario puts the dish in the state misaligned");
  await ev(async () => { const A = window.reteBuilding; A.svc.resetStates(); A.setState("tv-set", "on"); A.svc.applyScenario("tv-dish-misaligned"); A.setState("tv-set", "on"); await new Promise((r) => setTimeout(r, 300)); A.tv.setChannel(1); await new Promise((r) => setTimeout(r, 900)); }); await shot("tv_no_signal");
  const trip = await ev(async () => { const A = window.reteBuilding; A.svc.resetStates(); A.setState("tv-set", "on"); A.svc.applyScenario("trip-rcd-1"); A.setState("tv-set", "on"); await new Promise((r) => setTimeout(r, 700)); const i = A.tv.info(); return { showing: i.showing, powered: i.powered, ticking: i.ticking, vis: A.tv.screen.visible }; });
  check(trip.powered === false && !trip.showing && !trip.ticking && !trip.vis, "an RCD trip (no power): the screen is dark and nothing ticks: " + JSON.stringify(trip));
  await ev(() => { const A = window.reteBuilding; A.svc.resetStates(); A.setState("tv-set", "on"); });
  await page.waitForTimeout(500);
  const back = await ev(async () => { const A = window.reteBuilding; await new Promise((r) => setTimeout(r, 600)); const i = A.tv.info(); return { s: i.signal.status, showing: i.showing, state: i.state }; });
  check(back.s === "good" && back.showing, "scenario reset: the signal and the picture are back: " + JSON.stringify(back));
  // rain: the satellite degrades, the terrestrial channel does not, heavy rain is no signal
  const rn = await ev(async () => {
    const A = window.reteBuilding, W = A.weather, out = { active: W.active ? W.active() : null }; if (!out.active) return out;
    A.tv.setChannel(1); out.dry = A.tv.info().signal.q;
    W.setScenario({ rain: 30, dT: 8 }); await new Promise((r) => setTimeout(r, 700)); const a = A.tv.info().signal; out.r12 = [a.rainMmH, a.q, a.status, a.marginDb];
    A.tv.setChannel(2); await new Promise((r) => setTimeout(r, 400)); out.dtt = A.tv.info().signal.q; A.tv.setChannel(1);
    W.setScenario({ rain: 45, dT: 8 }); await new Promise((r) => setTimeout(r, 700)); out.r20 = [A.tv.info().signal.q, A.tv.info().signal.status];
    await new Promise((r) => setTimeout(r, 200)); window.__rain20 = true;
    W.setScenario({ rain: 60, dT: 8 }); await new Promise((r) => setTimeout(r, 700)); out.r30 = [A.tv.info().signal.q, A.tv.info().signal.status];
    return out;
  });
  if (rn.active) {
    check(rn.dry === 1 && rn.r12[1] < 0.85 && rn.r12[1] > 0.5 && rn.r12[2] === "marginal" && rn.dtt === 1, "rain 30 mm/h (the data's link budget): the satellite quality drops to marginal, the terrestrial channel is untouched: " + JSON.stringify(rn));
    check(rn.r20[1] === "blocking" && rn.r30[1] === "none" && rn.r30[0] === 0, "heavy rain: blocking, then no signal: " + JSON.stringify([rn.r20, rn.r30]));
    await ev(async () => { const W = window.reteBuilding.weather; W.setScenario({ rain: 30, dT: 8 }); window.reteBuilding.tv.setChannel(1); await new Promise((r) => setTimeout(r, 1200)); }); await shot("tv_marginal");
    await ev(() => window.reteBuilding.weather.resetScenario());
  } else notes.rain = "the weather layer was not active (no weather data reachable): rain checks skipped";
  // night: the screen is the bright thing (screenshot only; the picture is an unlit plane)
  await ev(() => { const A = window.reteBuilding; A.sun.set({ date: "2026-11-29", time: 22.5 }); A.tv.setChannel(3); }); await page.waitForTimeout(1500); await shot("tv_night");
  await ev(() => { window.reteBuilding.sun.set({ time: 12 }); window.reteBuilding.scenery.set({ animate: false }); });
  const orb = await ev(async () => { const A = window.reteBuilding; A.setState("tv-set", "on"); await A.walk.leave(); await new Promise((r) => setTimeout(r, 2500)); const f0 = A.frameCount, d0 = A.tv.info().draws; await new Promise((r) => setTimeout(r, 1500)); return { frames: A.frameCount - f0, draws: A.tv.info().draws - d0, ticking: A.tv.info().ticking, on: A.getState("tv-set") }; });
  check(orb.frames === 0 && orb.draws === 0 && !orb.ticking, "the television is on and the page idles (animation off): it renders nothing: " + JSON.stringify(orb));
  const rd = await ev(() => { const r = window.reteBuilding.readings; return r && r.has ? { has: r.has("tv-set"), s: r.has("tv-set") ? r.series("tv-set").map((x) => x.label) : [] } : null; });
  check(rd && rd.has && rd.s.length >= 4, "readings: a provider for the television (state, channel, signal, quality): " + JSON.stringify(rd));

  check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 4)));
  await page.context().close();

  // ================= es / de =================
  for (const lang of ["es", "de"]) {
    const P = await openPage(browser, "?lang=" + lang, { width: 960, height: 560 });
    await P.ev(HELPERS);
    const r = await P.ev(async (lang) => {
      const A = window.reteBuilding; A.scenery.set({ animate: false });
      await A.walk.enter({ x: 8.6, y: 1.3, yaw: -Math.PI / 4, lock: false }); await A.loadWalk(); await new Promise((r) => setTimeout(r, 500));
      A.setState("tv-set", "on"); const bootPng = A.tv.canvas().toDataURL("image/png"); await new Promise((r) => setTimeout(r, 600)); A.tv.signalInfo(true); for (let i = 0; i < 4; i++) { A.tv.next(); await new Promise((r) => setTimeout(r, 450)); }
      A.svc.applyScenario("tv-dish-misaligned"); A.tv.setChannel(1); await new Promise((r) => setTimeout(r, 600)); A.tv.actions("tv-set").forEach((a) => a.label); A.readings && A.readings.has("tv-set") && A.readings.series("tv-set").forEach((s) => s.get && s.get());
      const mod = (await import("/building/i18n/extras.js")).default, keys = Object.keys(mod[lang]), miss = [...A.i18n.missing];
      return { bootPng, lang: A.i18n.lang, keys: keys.length, same: Object.keys(mod.es).join("|") === Object.keys(mod.de).join("|"), notIn: keys.filter((k) => !A.i18n.has(k)), missing: miss.filter((m) => keys.includes(m)), help: A.i18n.t("W A S D move · Shift run · Ctrl or C crouch · Space jump · Space ×2 fly · mouse look · click or E use · 1–9 tools · Tab more · T stick · right click menu · X or Esc free the mouse · F leave"), ex: A.tv.actions("tv-set").map((a) => a.label) };
    }, lang);
    check(r.lang === lang && r.keys > 40 && r.same && r.notIn.length === 0 && r.missing.length === 0, `${lang}: every string of the pack is there: ` + JSON.stringify({ n: r.keys, same: r.same, notIn: r.notIn, missing: r.missing }));
    check(/agacharse/.test(r.help) || /ducken/.test(r.help), `${lang}: the help line has the crouch key: ` + r.help.slice(0, 90));
    if (lang === "es" && SHOTS) await P.page.screenshot({ path: SHOTS + "tv_es.png" });
    if (SHOTS) { const { writeFile } = await import("node:fs/promises"); await writeFile(SHOTS + "tv_boot_" + lang + ".png", Buffer.from(r.bootPng.split(",")[1], "base64")); }
    check(P.errs.length === 0, `${lang}: no page errors: ` + JSON.stringify(P.errs.slice(0, 3)));
    await P.ctx.close();
  }
  await browser.close();
  const sec = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: sec, notes, fails }, null, 2));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
