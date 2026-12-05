// Steps in first person (docs/building/step-walk.js, hooked into walk.js): where the walking surface changes level by a riser the eye takes a STEP, not a jump and not a ramp.
// The surfaces are registered by the modules that draw them (app.walkSurfaces: house floor, porch slab and step, deck and its step, pool paving, plant house floor and steps);
// surfaceZ(x, y) is the highest of them over the terrain (a smooth follow: the garden relief is never stepped). A riser of 5-35 cm plays over 0.22-0.30 s on an eased curve with a
// bob of 1.5-2.5 cm (an up-step lifts a little over the new level and settles, a down-step drops under it and cushions) and slows the walker; two risers in a row are two steps;
// a drop of 35 cm or more is a hop with a landing dip; a rise over 45 cm blocks; in the air (a jump) a level change is a plain ease with no bob; reduced motion: no bob.
// It asserts, walking by the keys like a person (the pointer lock is not needed): the front door in and out (two porch steps, the eye ends at floor + 1.65 m, out: the pad level),
// the terrace door over the deck and its step (two risers of 16 cm), the plant house (three risers of 15 cm), the pulse bounds (duration, overshoot, a bounded eye speed on every
// frame), the garden hollow without any pulse, a jump over the steps without a pulse, crouching through the door, reduced motion without a bob, a hop and a wall made of
// registered surfaces, the geometry (no riser over 20 cm at the front, terrace and plant house doors; the porch, the deck and its step exist and match the surfaces), the pulse
// formula at 240 Hz in the page (a deterministic run of the module), and no page errors.
// Needs the network for the house (data.graphplaza.com), FZK_SYSTEMS_DIR and FZK_LAND_DIR as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... FZK_LAND_DIR=... node check_building_steps.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();
const near = (a, b, e) => Math.abs(a - b) <= e;
const laps = []; let lapAt = Date.now(); const lap = (n) => { laps.push(n + " " + ((Date.now() - lapAt) / 1000).toFixed(1)); lapAt = Date.now(); };   // seconds per section

// helpers in the page: window.__sp
function helpers() {
  const a = window.reteBuilding;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await sleep(20); return !!f(); };
  const key = (type, k) => window.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true, cancelable: true }));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
  // a sample after the page's own step of this frame, timed by the frame (the rAF time): the eye's change over the same interval the walker moved in.
  // (read in our rAF callback with performance.now(), a sample could see the step of the frame before, timed by this one: with uneven software-GL frames
  // a 0.1 s step over a 0.05 s interval read twice the speed, 6.3 m/s for a jump that lands at about 3)
  const frameAfterStep = () => new Promise((r) => requestAnimationFrame((ts) => setTimeout(() => r(ts), 0)));
  const evs = [];
  a.on("step", (e) => evs.push({ ...e }));
  const W = () => a.walk.state;
  // walk from (x0, y0) to (x1, y1) holding W; o.jumpAt: press Space when this far along (m); o.keys: more keys held (e.g. "shift", "c"); o.settle: wait for the pulses to end
  async function go(x0, y0, x1, y1, o = {}) {
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy), yaw = Math.atan2(-dx, dy);
    a.walk.teleport(x0, y0, { yaw, pitch: 0, storey: 0 });
    for (const k of o.keys || []) key("keydown", k);
    await until(() => !a.walk.stepStats().busy && W().zOff === 0, 3000); await sleep(150);
    const n0 = evs.length, samples = []; let jumped = false;
    const z = () => a.camera.position.z;
    samples.push({ t: await frameAfterStep(), z: z(), s: 0 });
    key("keydown", "w");
    const end = performance.now() + (o.timeout || 25000);
    while (performance.now() < end) {
      const ts = await frameAfterStep();
      const s = (W().x - x0) * dx / len + (W().y - y0) * dy / len;
      samples.push({ t: ts, z: z(), s, zo: W().zOff });
      if (o.jumpAt != null && !jumped && s >= o.jumpAt) { jumped = true; key("keydown", " "); key("keyup", " "); }
      if (s >= len - 0.05) break;
    }
    key("keyup", "w");
    const settled = await until(() => !a.walk.stepStats().busy && W().zOff === 0 && !W().vz, 4000);
    await sleep(200); await nextFrame();
    const final = { z: z(), x: W().x, y: W().y, cr: W().cr || 0, settled };
    for (const k of o.keys || []) key("keyup", k);
    await sleep(100);
    return { samples, evs: evs.slice(n0).map((e) => ({ ...e })), final, reached: (final.x - x0) * dx / len + (final.y - y0) * dy / len >= len - 0.3 };
  }
  window.__sp = { a, W, sleep, until, key, go, evs, nextFrame };
}

// metrics of a walk (node side)
function frames(r) {
  let worst = 0; const rate = [];
  for (let i = 1; i < r.samples.length; i++) { const dt = Math.min((r.samples[i].t - r.samples[i - 1].t) / 1000, 0.1) || 0.016; rate.push(Math.abs(r.samples[i].z - r.samples[i - 1].z) / dt); worst = Math.max(worst, rate[rate.length - 1]); }
  return { worstRate: worst };
}
const steps = (r) => r.evs.filter((e) => e.kind === "step");

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const ctx = await browser.newContext({ viewport: { width: 320, height: 200 } });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|Raycaster\.camera/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=low`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, arg) => page.evaluate(f, arg);
  await ev(async () => {
    const a = window.reteBuilding; if (a.scenery) a.scenery.set({ animate: false }); if (a.facade) a.facade.set({ detail: "medium" });
    await a.loadWalk();
    const until = async (f, ms) => { const end = performance.now() + ms; while (!f() && performance.now() < end) await new Promise((r) => setTimeout(r, 30)); return f(); };
    await until(() => a.facade && a.facade.info && a.facade.info().deck, 20000);
    a.walk.enter({ x: -6, y: 5, yaw: -Math.PI / 2, storey: 0, lock: false });
    if (a.walk.setBodyMotion) a.walk.setBodyMotion(false);   // the head bob (walk.js, 12 mm) is the camera's own: this check measures the step pulses alone
  });
  await ev(helpers);
  const ready = (Date.now() - t0) / 1000;

  lap("s");
  // ---- 0. the surfaces and the geometry of the doors
  const geo = await ev(() => {
    const { a } = window.__sp, L = a.walkSurfaces.list, byId = (id) => L.find((s) => s.id === id), out = {};
    const ids = L.map((s) => s.id);
    out.ids = ids;
    const fl = a.walk.surfaceZ, h = a.land ? a.land.terrainZ : -0.03;
    // the supports along a straight line, every 2 cm: the distinct levels in order
    const line = (x0, y0, x1, y1) => { const n = Math.round(Math.hypot(x1 - x0, y1 - y0) / 0.02), zs = []; for (let i = 0; i <= n; i++) { const z = fl(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n); if (!zs.length || Math.abs(z - zs[zs.length - 1]) > 1e-6) zs.push(+z.toFixed(3)); } return zs; };
    out.front = line(-3, 5, 2, 5); out.terrace = line(6, -3.5, 6, 1.5); out.plant = line(3.2, -7.5, 1.2, -7.5); out.pad = h;
    const risers = (zs) => Math.max(0, ...zs.slice(1).map((z, i) => Math.abs(z - zs[i])));
    out.maxFront = risers(out.front); out.maxTerrace = risers(out.terrace); out.maxPlant = risers(out.plant);
    out.porch = byId("porch-slab-0"); out.porchStep = byId("porch-step-0"); out.deck = L.filter((s) => /^deck-\d/.test(s.id)).length; out.deckStep = L.filter((s) => /^deck-step/.test(s.id)).length;
    // the drawn deck boards and step: a mesh of the facade covers the registered rectangles
    const info = a.facade.layout(); out.deckInfo = info.deck ? { rects: info.deck.rects.length, steps: (info.deck.steps || []).length } : null;
    out.gardenFree = fl(-8, 7) === a.groundZ(-8, 7);
    return out;
  });
  check(geo.ids.includes("house-floor") && geo.ids.includes("pool-paving") && geo.ids.includes("plant-house-floor") && geo.porch && geo.porchStep && geo.deck >= 2 && geo.deckStep >= 3, "the modules registered their surfaces (house floor, porch slab and step, deck and its step, pool paving, plant house): " + geo.ids.join(","));
  check(geo.maxFront <= 0.2 + 1e-6 && geo.front.length >= 4, "the front door: the levels along the path are " + JSON.stringify(geo.front) + ", no riser over 20 cm");
  check(geo.maxTerrace <= 0.2 + 1e-6 && geo.terrace.length >= 4, "the terrace door: the levels from the pad over the deck's step and the deck are " + JSON.stringify(geo.terrace) + ", no riser over 20 cm");
  check(geo.maxPlant <= 0.2 + 1e-6 && geo.plant.length >= 4, "the plant house: sill, two steps and the floor 0.75 m under the terrain " + JSON.stringify(geo.plant) + ", no riser over 20 cm");
  check(geo.deckInfo && geo.deckInfo.rects === geo.deck && geo.deckInfo.steps === geo.deckStep, "the surfaces of the deck and its step are the drawn ones: " + JSON.stringify(geo.deckInfo));
  check(geo.gardenFree, "in the garden the surface is the terrain itself");

  lap("s");
  // ---- 1. the front door in and out
  await ev(() => { const { a } = window.__sp; for (const n of a.graph.nodes) if (n.c === "IfcDoor" && /Haustuer|Terrassentuer/.test(n.l)) a.setState(n.n, "open", { instant: true }); });
  await ev(() => window.__sp.until(() => window.reteBuilding.openness && window.reteBuilding.graph.nodes.filter((n) => /Haustuer|Terrassentuer/.test(n.l)).every((n) => window.reteBuilding.openness(n.n) >= 0.9), 6000));
  const inn = await ev(() => window.__sp.go(-2.0, 5.0, 1.0, 5.0));
  const out1 = await ev(() => window.__sp.go(1.0, 5.0, -2.0, 5.0));
  const fin = (r) => r.final.z;
  check(inn.reached && steps(inn).length === 2 && steps(inn).every((e) => e.dz > 0.1 && e.dz < 0.15), "front door in: two step pulses up (13 cm each, the third riser at the threshold is 3.6 cm: a plain ease): " + JSON.stringify(inn.evs));
  check(near(fin(inn), 0.001 + 1.65, 0.01), "front door in: ends at floor + 1.65 m: " + fin(inn));
  check(out1.reached && steps(out1).length === 2 && steps(out1).every((e) => e.dz < -0.1 && e.dz > -0.15), "front door out: two step pulses down, mirrored: " + JSON.stringify(out1.evs));
  check(near(fin(out1), -0.3 + 1.65, 0.01), "front door out: ends at the pad level + 1.65 m: " + fin(out1));
  lap("s");
  // ---- 2. the terrace door over the deck
  const tin = await ev(() => window.__sp.go(6.0, -2.7, 6.0, 0.8));
  const tout = await ev(() => window.__sp.go(6.0, 0.8, 6.0, -2.7));
  check(tin.reached && steps(tin).length === 2 && steps(tin).every((e) => near(e.dz, 0.16, 0.01)), "terrace door in: two step pulses up (the deck's step, then the deck, 16 cm each): " + JSON.stringify(tin.evs));
  check(near(fin(tin), 0.001 + 1.65, 0.01), "terrace in: ends at floor + 1.65 m: " + fin(tin));
  check(tout.reached && steps(tout).length === 2 && steps(tout).every((e) => near(e.dz, -0.16, 0.01)) && near(fin(tout), -0.3 + 1.65, 0.01), "terrace out: two step pulses down and the pad level: " + JSON.stringify(tout.evs) + " " + fin(tout));
  lap("s");
  // ---- 3. the plant house: its door leaf blocks the doorway while it is closed (fixtures-pool.js), the steps behind it are walked with it open
  const shut = await ev(() => { const a = window.reteBuilding; a.setState("plant-house", "closed"); return { st: a.getState("plant-house"), blocked: a.walk.blocked(2.45, -7.5, 0), free: !a.walk.blocked(3.4, -7.5, 0) }; });
  check(shut.st === "closed" && shut.blocked && shut.free, "the plant house's closed door blocks its doorway: " + JSON.stringify(shut));
  await ev(() => window.reteBuilding.setState("plant-house", "open"));
  const pin = await ev(() => window.__sp.go(3.4, -7.5, 1.2, -7.5));
  const pout = await ev(() => window.__sp.go(1.2, -7.5, 3.4, -7.5));
  check(pin.reached && steps(pin).length === 3 && steps(pin).every((e) => near(e.dz, -0.15, 0.01)) && near(fin(pin), -0.75 + 1.65, 0.01), "plant house in: three steps down of 15 cm, the floor 0.75 m under the terrain: " + JSON.stringify(pin.evs) + " " + fin(pin));
  check(pout.reached && steps(pout).length === 3 && steps(pout).every((e) => near(e.dz, 0.15, 0.01)) && near(fin(pout), -0.3 + 1.65, 0.01), "plant house out: three steps up: " + JSON.stringify(pout.evs) + " " + fin(pout));
  lap("s");
  // ---- 4. the pulse bounds and the eye speed
  const all = [...inn.evs, ...out1.evs, ...tin.evs, ...tout.evs, ...pin.evs, ...pout.evs].filter((e) => e.kind === "step");
  check(all.length >= 14 && all.every((e) => e.dur >= 0.219 && e.dur <= 0.301 && e.over >= 0.0149 && e.over <= 0.0251), "every step lasts 0.22-0.30 s and bobs 1.5-2.5 cm: " + JSON.stringify(all.map((e) => [e.dur, e.over])));
  const rates = [inn, out1, tin, tout, pin, pout].map((r) => frames(r).worstRate);
  check(Math.max(...rates) <= 2.0, "the eye never moves faster than 2 m/s on any frame (a 16 cm step over 0.25 s peaks near 1.5 m/s): " + rates.map((v) => v.toFixed(2)));
  // the bob seen in the samples: an up-step does not drop below the old level, nor a down-step rise over it
  const lim = (r, up) => { const z = r.samples.map((s) => s.z), a = Math.min(z[0], r.final.z), b = Math.max(z[0], r.final.z); return { lo: Math.min(...z) - a, hi: Math.max(...z) - b, up }; };
  const li = lim(inn, true), lo = lim(out1, false);
  check(li.lo > -0.006 && li.hi < 0.03 && lo.lo > -0.03 && lo.hi < 0.006, "the eye stays within 3 cm of the two levels of the walk: " + JSON.stringify([li, lo]));
  lap("s");
  // ---- 5. the garden hollow: smooth, no pulse
  const hol = await ev(() => window.__sp.go(14, 0.5, 19.5, 13.5, { keys: ["shift"], timeout: 30000 }));
  const hz = hol.samples.map((s) => s.z), span = Math.max(...hz) - Math.min(...hz);
  check(hol.evs.length === 0 && span > 0.2 && frames(hol).worstRate < 1.3, "the garden hollow: no pulse, the eye follows the relief by " + span.toFixed(2) + " m at a smooth speed " + frames(hol).worstRate.toFixed(2) + " m/s: " + JSON.stringify(hol.evs));
  lap("s");
  // ---- 6. a jump over the porch steps: no pulse, the new level at the end, no bob after landing
  const jmp = await ev(() => window.__sp.go(-1.9, 5.0, 0.9, 5.0, { jumpAt: 0.45 }));
  check(jmp.reached && steps(jmp).length === 0 && near(jmp.final.z, 0.001 + 1.65, 0.01) && frames(jmp).worstRate < 5, "a jump across the porch steps adds no step pulse and ends on the floor: " + JSON.stringify(jmp.evs) + " " + jmp.final.z + " rate " + frames(jmp).worstRate.toFixed(2));
  lap("s");
  // ---- 7. crouching through the door: the same two steps, the crouched eye at the end
  const cr = await ev(() => window.__sp.go(-2.0, 5.0, 1.0, 5.0, { keys: ["c"] }));
  check(cr.reached && steps(cr).length === 2 && near(cr.final.z, 0.001 + 1.0, 0.02) && near(cr.final.cr, 1, 0.01), "crouched through the front door: two steps, the eye at floor + 1.0 m: " + JSON.stringify([steps(cr).length, cr.final.z, cr.final.cr]));
  lap("s");
  // ---- 8. reduced motion: the eased change only
  await page.emulateMedia({ reducedMotion: "reduce" });
  const red = await ev(() => window.__sp.go(-2.0, 5.0, 1.0, 5.0));
  const zr = red.samples.map((s) => s.z);
  check(red.reached && steps(red).length === 2 && steps(red).every((e) => e.over === 0) && Math.max(...zr) <= red.final.z + 0.002 && Math.min(...zr) >= zr[0] - 0.002 && near(red.final.z, 0.001 + 1.65, 0.01), "reduced motion: two steps without a bob (the eye never over the new level): " + JSON.stringify(steps(red)));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  lap("s");
  // ---- 9. a hop (a drop of 60 cm), a wall (a rise of 60 cm), the surfaces made on the spot
  const hop = await ev(async () => {
    const { a, go, sleep } = window.__sp;
    a.walkSurfaces.add({ id: "t-pit", box: [-7, 4, -5.5, 6], z: -0.9, carve: true });
    const r = await go(-8, 5, -6.3, 5);
    a.walkSurfaces.remove("t-pit");
    a.walkSurfaces.add({ id: "t-block", box: [-7, 2, -5.5, 4], z: 0.3 });
    const w = await go(-8, 3, -4.8, 3, { timeout: 5000 });
    a.walkSurfaces.remove("t-block"); await sleep(50);
    return { r, w };
  });
  const hp = hop.r.evs.filter((e) => e.kind === "hop");
  check(hop.r.evs.length === 1 && hp.length === 1 && near(hp[0].dz, -0.6, 0.02) && hp[0].over >= 0.04 && hp[0].over <= 0.07 && near(hop.r.final.z, -0.9 + 1.65, 0.02), "a drop of 60 cm is one hop with a landing dip of 4-7 cm, ending on the new level: " + JSON.stringify(hop.r.evs) + " " + hop.r.final.z);
  check(frames(hop.r).worstRate <= 6, "the hop falls at 6 m/s at most, like the walker's own fall: " + frames(hop.r).worstRate.toFixed(2));
  check(!hop.w.reached && hop.w.final.x < -7.3 + 0.5 && hop.w.evs.length === 0, "a rise of 60 cm blocks like a wall (the walker stops at x " + hop.w.final.x.toFixed(2) + ")");
  lap("s");
  // ---- 10. the pulse formula at 240 Hz (the module alone, on the registered porch)
  const sim = await ev(async () => {
    const m = await import("/building/step-walk.js");
    const W = { active: true, x: -0.5, y: 5, storey: 0, zOff: 0, vz: 0 }, S = m.createStepWalk({ W, R: 0.25, floorZ: () => 0.001, boxOf: () => null, swimming: () => false });
    const up = (() => { W.x = -1.3; S.reset(); S.frame(1 / 240); const zs = [W.sz = 0]; W.x = -1.05; S.moved(); zs.push(W.sz); for (let i = 0; i < 120; i++) { S.frame(1 / 240); zs.push(W.sz); } return zs; })();
    const dn = (() => { W.x = -0.5; S.reset(); S.frame(1 / 240); W.x = -0.8; S.moved(); const zs = []; for (let i = 0; i < 120; i++) { S.frame(1 / 240); zs.push(W.sz); } return zs; })();
    const sp = (() => { W.x = -1.3; S.reset(); S.frame(1 / 240); W.x = -1.05; S.moved(); let m1 = 1; for (let i = 0; i < 40; i++) { S.frame(1 / 240); m1 = Math.min(m1, S.speed()); } return m1; })();
    return { up, dn, sp, idle: (() => { for (let i = 0; i < 200; i++) S.frame(1 / 240); return W.sz; })() };
  });
  const peak = Math.max(...sim.up), t1 = sim.up.length - [...sim.up].reverse().findIndex((v) => Math.abs(v) > 1e-6);
  check(sim.up[1] < -0.12 && peak > 0.014 && peak < 0.026 && t1 > 0.2 * 240 && t1 < 0.31 * 240 && sim.up.slice(2, 40).every((v, i, a) => i === 0 || v >= a[i - 1] - 1e-9), "an up-step: the eye starts at the old level, rises monotonically, lifts 1.5-2.5 cm over the new one and settles in 0.22-0.30 s: " + JSON.stringify({ start: sim.up[1], peak, settleS: t1 / 240 }));
  check(Math.min(...sim.dn) < -0.0149 && Math.min(...sim.dn) > -0.0251 * 1, "a down-step drops 1.5-2.5 cm below the new level and cushions (two drops in a row overlap): " + Math.min(...sim.dn));
  check(sim.sp <= 0.78 && sim.sp >= 0.6 && sim.idle === 0, "the walker slows to about three quarters during a step, and stands still after: " + JSON.stringify({ speed: sim.sp, idle: sim.idle }));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +((Date.now() - t0) / 1000).toFixed(1), loadSeconds: +ready.toFixed(1), laps, fails }, null, 2));
  if (fails.length) process.exit(1);
};
main().catch((e) => { console.error(e); process.exit(2); });
