// The roof window of the FZK-Haus viewer (docs/building/roofwindow.js, roofwindow-geom.js, fixtures-roofwindow.js, structure.js, thermal.js, minimap.js; data 2026-11-30 `roofWindow`):
// a real hole in the roof slab (rays through the pane and the gap, rays around it hit the roof and return its guid, the cut rafter is gone between its trimmers, the trimmers and stubs
// are drawn), the sash turns to each state's angle about the data's axis, the sun shines through onto the gallery floor and the blind darkens it, the drive works only with power
// (the scenario roof-window-battery-flat leaves it stuck, the handle bar still moves it), the rain rule closes it once with a log line (on the weather and clock events, never a timer),
// picking, x-ray, isolate and a section cut still work on the roof, no node of the system is the generic box, no unhandled coplanar pair, nothing renders when idle, es and de, no page errors.
// Section 13 is the two round gable windows (docs/building/roundwindow.js, states.js articulateRound; data 2026-12-03 `operation: centre-pivot-round`): they open to 15 and 60 degrees about the horizontal axis through
// their centre, every state is reachable by every route, the sash angle is the state's about the right axis, a ray through the gap passes when open, the sash never reaches the fixed ring or the collar, reset, es and de verbs.
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=D:/.../data/cad/weather node check_building_roofwindow.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, readSystemsJson } from "./_fzk_data.mjs";
import { readFile } from "node:fs/promises";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, e) => typeof a === "number" && Math.abs(a - b) <= e;
const data = await readSystemsJson();   // the folder of FZK_SYSTEMS_DIR or the published file (_fzk_data.mjs: one place for the version, retries on the network)
const RW = data.roofWindow;
if (!RW) { console.log(JSON.stringify({ verdict: "SKIP", note: "this data has no roofWindow" })); process.exit(0); }

const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 760 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push("console: " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=${o.lang && o.lang !== "en" ? "low" : "high"}${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const en = await openPage();
const { errs, ev } = en;
await ev(() => { window.reteBuilding.scenery.set({ animate: false }); });

// ---- 1. the data and the page agree on what is there ----
const base = await ev((rw) => {
  const A = window.reteBuilding, R = A.roofWindow;
  return { has: !!R, cut: A.roofCut, state: R && R.state(), values: A.states(rw.id), unknown: A.svc.nodes.filter((t) => t.unknown).map((t) => t.id), layer: A.svc.layerState().find((l) => l.id === "roof-window"), stateful: A.stateList().some((s) => s.id === rw.id), thermalSurface: A.systems.thermal.surfaces.some((s) => s.id === rw.thermal.surface) };
}, RW);
notes.base = { cut: base.cut, values: base.values, layer: base.layer };
check(base.has && base.cut && base.cut.hole && base.cut.rafter, "the roof window starts and the hole and the clipped rafter were made: " + JSON.stringify(base.cut));
check(base.state === "closed" && JSON.stringify(base.values) === JSON.stringify(Object.keys(RW.sash.states)), "its states are the data's, default closed: " + JSON.stringify(base.values));
check(base.unknown.length === 0, "no node of the system (or any other) falls back to the generic box: " + JSON.stringify(base.unknown));
check(base.layer && base.layer.nodes === RW.drive.nodes.length, "the seven nodes are in the roof-window layer: " + JSON.stringify(base.layer));

// ---- 2. the hole in the roof: area, no triangle in the opening, rafter clipped, trimmers and stubs ----
const geo = await ev(async (rw) => {
  const THREE = await import("three"), A = window.reteBuilding, P = A.roofWindow.plane, roofG = rw.host.roofElement, roof = A.meshByGuid.get(roofG), pos = roof.geometry.attributes.position;
  const rect = rw.opening.cornersUV, u0 = Math.min(...rect.map((c) => c[0])), u1 = Math.max(...rect.map((c) => c[0])), v0 = Math.min(...rect.map((c) => c[1])), v1 = Math.max(...rect.map((c) => c[1]));
  let top = 0, inside = 0; const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (let i = 0; i < pos.count; i += 3) {
    a.fromBufferAttribute(pos, i); b.fromBufferAttribute(pos, i + 1); c.fromBufferAttribute(pos, i + 2);
    const n = b.clone().sub(a).cross(c.clone().sub(a)), ar = n.length() / 2; n.normalize();
    if (n.dot(P.N) > 0.999) { top += ar; const m = a.clone().add(b).add(c).multiplyScalar(1 / 3), q = P.uvd(m); if (q.u > u0 + 1e-6 && q.u < u1 - 1e-6 && q.v > v0 + 1e-6 && q.v < v1 - 1e-6) inside++; }
  }
  const raf = A.meshByGuid.get(rw.structure.cutRafter.guid), rp = raf.geometry.attributes.position, [ra, rb] = rw.structure.cutRafter.removedAlongSlopeM; let inRaf = 0, below = 0, above = 0;
  for (let i = 0; i < rp.count; i++) { const q = P.uvd(new THREE.Vector3().fromBufferAttribute(rp, i)); if (q.v > ra + 1e-4 && q.v < rb - 1e-4) inRaf++; if (q.v <= ra + 1e-4) below++; if (q.v >= rb - 1e-4) above++; }
  const th = (id) => { const t = A.svc.thingFor(id); if (!t) return null; t.obj.updateWorldMatrix(true, true); const box = new THREE.Box3(); t.obj.traverse((o) => { if (o.isMesh && o.name !== "hit") { o.geometry.computeBoundingBox(); box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)); } }); const s = box.getSize(new THREE.Vector3()), p = A.systems.nodes.find((n) => n.id === id).p; return { size: s.toArray().map((x) => +x.toFixed(3)), centre: box.getCenter(new THREE.Vector3()).toArray().map((x) => +x.toFixed(3)), p, visible: t.obj.visible, type: t.d.type }; };
  const mem = {}; for (const id of [...rw.structure.trimmers, ...rw.structure.stubs]) mem[id] = th(id);
  return { top: +top.toFixed(4), inside, wanted: +(13 * 6.351 - rw.opening.areaM2).toFixed(4), inRaf, below, above, mem, tris: pos.count / 3 };
}, RW);
notes.geo = { top: geo.top, tris: geo.tris, rafterInside: geo.inRaf };
check(geo.inside === 0 && near(geo.top, geo.wanted, 0.02), `no triangle of the roof's outer face lies in the opening and its area is the plane minus the opening: ${geo.top} vs ${geo.wanted}, inside ${geo.inside}`);
check(geo.inRaf === 0 && geo.below > 0 && geo.above > 0, `the cut rafter has no vertex between its trimmers and keeps both ends: inside ${geo.inRaf}, below ${geo.below}, above ${geo.above}`);
for (const [id, m] of Object.entries(geo.mem)) check(m && m.visible && [0, 1, 2].every((k) => near(m.centre[k], m.p[k], 0.02)), `${id} is drawn at the point of the data: ${JSON.stringify(m)}`);
check(geo.mem["trimmer-roofwindow-low"] && near(geo.mem["trimmer-roofwindow-low"].size[0], 1.32, 0.01), "the trimmer is 1.32 m long");
check(geo.mem["rafter-stub-roofwindow-up"] && geo.mem["rafter-stub-roofwindow-up"].size[1] > 2.5, "the upper stub reaches towards the ridge: " + JSON.stringify(geo.mem["rafter-stub-roofwindow-up"]));

// ---- 3. rays: through the pane (closed) and the gap (open), around the opening, and the app's own picking ----
const rays = await ev(async (rw) => {
  const THREE = await import("three"), A = window.reteBuilding, R = A.roofWindow, P = R.plane, roofG = rw.host.roofElement, [pu, pv] = rw.sash.pivotUV;
  const win = []; R.root.traverse((o) => { if (o.isMesh && !/^rw-hit/.test(o.name) && o.material.visible !== false) win.push(o); });
  const house = []; A.nodeByGuid.forEach((n, g) => { if (n.c === "IfcSlab" || n.c === "IfcWallStandardCase") { const o = A.meshByGuid.get(g); if (o) house.push(o); } });
  const label = (o) => (o.userData.guid ? (o.userData.guid === roofG ? "roof" : (A.nodeByGuid.get(o.userData.guid) || {}).c) : o.name);
  const shoot = (u, v) => { A.house.updateMatrixWorld(true); const rc = new THREE.Raycaster(P.pt(u, v, 0).addScaledVector(P.N, 2), P.N.clone().negate(), 0, 12); return rc.intersectObjects([...win, ...house], true).map((h) => label(h.object)); };
  const out = { settled: {} };
  for (const s of ["closed", "open"]) {
    R.hand(s); R.settle(); const mid = shoot(pu, pv), up = shoot(pu, s === "open" ? pv - 0.69 : pv + 0.64);   // open (top-hung): the bottom edge swings out, the gap is below it
    out[s] = { mid: mid.slice(0, 4), up: up.slice(0, 4) };
  }
  R.hand("closed"); R.settle();
  out.ring = [[6.5, 1.2], [6.5, 3.4], [5.9, 2.263], [7.1, 2.263], [9, 2], [3, 4]].map(([u, v]) => { const h = shoot(u, v); return [u, v, h[0]]; });
  // the app's own picking, from outside and from inside
  const cv = A.renderer.domElement, rect = cv.getBoundingClientRect(), look = (eye, tg) => { A.camera.position.set(...eye); A.controls.target.set(...tg); A.camera.lookAt(...tg); A.camera.updateMatrixWorld(true); A.controls.update(); A.renderNow(); };
  const at = (w) => { const v = w.clone().project(A.camera); return [rect.left + (v.x + 1) / 2 * rect.width, rect.top + (1 - v.y) / 2 * rect.height]; };
  const pick = (w) => { const p = at(w), h = A.pickAt(p[0], p[1]); return h && h.id; };
  look([4.4, 12.6, 6.4], [6, 8.5, 4.2]); out.pickOut = { window: pick(P.pt(pu, pv, 0.02)), roof: pick(P.pt(8.2, 2.263, 0)) === roofG, roofId: pick(P.pt(8.2, 2.263, 0)) };
  look([6.2, 6.5, 3.6], [6, 8.5, 4.3]); out.pickIn = { window: pick(P.pt(pu, pv + 0.4, 0.04)), handle: pick(R.objects.handleHit.getWorldPosition(new THREE.Vector3())) };
  out.go = await (await import("/building/inspector.js")).viewIt(rw.id);   // "go to it" in the inspector
  return out;
}, RW);
notes.rays = { closed: rays.closed, open: rays.open };
check(rays.closed.mid[0] === "rw-glass" && !rays.closed.mid.includes("roof") && rays.closed.mid.includes("IfcSlab"), "closed: a ray from above the roof at the centre hits the glass, then the gallery, not the roof tiles: " + JSON.stringify(rays.closed.mid));
check(rays.closed.up.length && /^rw-/.test(rays.closed.up[0]), "closed: a ray near the head hits the sash or the frame: " + JSON.stringify(rays.closed.up));
check(!rays.open.up.some((n) => /^rw-(glass|sash|frame)$/.test(n)) && rays.open.up.includes("IfcSlab"), "open: a ray through the gap beside the turned sash passes to the gallery: " + JSON.stringify(rays.open.up));
check(rays.ring.every((r) => r[2] === "roof"), "rays around the opening hit the roof slab and return its guid: " + JSON.stringify(rays.ring));
check(rays.pickOut.window === RW.id && rays.pickOut.roof, "picking from outside: the window, and the roof beside it returns the roof's guid: " + JSON.stringify(rays.pickOut));
check(rays.go === true, "the inspector's \"go to it\" finds the roof window in the model: " + rays.go);
check(rays.pickIn.window === RW.id && rays.pickIn.handle === RW.id + "-handle", "picking from inside: the window and its handle bar: " + JSON.stringify(rays.pickIn));

// ---- 4. the sash angle of every state, the flap, the wall of the context menu ----
const ang = await ev(async (rw) => {
  const THREE = await import("three"), A = window.reteBuilding, R = A.roofWindow, P = R.plane, out = {}, [pu, pv] = rw.sash.pivotUV;
  const hg = rw.hingeAxis, hmid = new THREE.Vector3(...hg.p0).add(new THREE.Vector3(...hg.p1)).multiplyScalar(0.5);
  for (const s of Object.keys(rw.sash.states)) {
    R.hand(s); R.settle();   // by hand: the drive cannot reach wide and cleaning (2026-12-02)
    const sash = R.objects.sash; sash.updateWorldMatrix(true, true);
    const o0 = sash.localToWorld(new THREE.Vector3(0, 0, 0)), dir = sash.localToWorld(new THREE.Vector3(0, 1, 0)).sub(o0);   // the sash's up-slope axis
    const piv = new THREE.Vector3().setFromMatrixPosition(R.objects.pivot.matrixWorld), top = sash.localToWorld(new THREE.Vector3(0, 0.76, 0)), bottom = sash.localToWorld(new THREE.Vector3(0, -0.76, 0));
    out[s] = { angle: +(Math.atan2(-dir.dot(P.N), dir.dot(P.V)) * 180 / Math.PI).toFixed(2), api: +R.angle().toFixed(2), flap: +R.flap().toFixed(2), axis: R.axisOf(s), axisKept: +piv.distanceTo(P.pt(pu, pv, 0)).toFixed(4), topToHinge: +top.distanceTo(hmid).toFixed(3), bottomOut: +bottom.clone().sub(P.pt(pu, pv - 0.76, 0)).dot(P.N).toFixed(3), topIn: +top.clone().sub(P.pt(pu, pv + 0.76, 0)).dot(P.N).toFixed(3) };
  }
  R.hand("closed"); R.settle();
  return out;
}, RW);
notes.angles = ang;
for (const [s, o] of Object.entries(RW.sash.states)) {
  check(near(ang[s].angle, o.angleDeg, 0.1) && near(ang[s].api, o.angleDeg, 0.01) && ang[s].axis === (o.axis || null), `state ${s}: the sash is at ${o.angleDeg} degrees about the ${o.axis || "-"} axis: ${JSON.stringify(ang[s])}`);
  if (o.axis === "hinge") check(ang[s].topToHinge < 0.06 && near(ang[s].bottomOut, o.edgeDisplacementNormalM, 0.03), `state ${s}: the top edge stays at the hinge and the bottom edge swings OUT by the data's displacement: ${JSON.stringify(ang[s])}`);
  if (o.axis === "pivot") check(near(ang[s].topIn, -0.26, 0.03) && near(ang[s].bottomOut, 0.26, 0.03), `state ${s}: the top edge goes 0.26 m INTO the room and the bottom edge 0.26 m out (about the centre pivot, the data's sweep): ${JSON.stringify(ang[s])}`);
  check(near(ang[s].flap, o.ventFlapOpen ? 1 : 0, 0.01), `state ${s}: the vent flap is ${o.ventFlapOpen ? "open" : "shut"}`);
}
check(near(ang.closed.axisKept, 0, 0.002) && near(ang.cleaning.axisKept, 0, 0.002), "the pivot axis is the data's (centre of the frame, in the roof plane) and stays put in the cleaning turn");
check(ang.tilted.angle === ang.ajar.angle && ang.tilted.axis === "hinge", "tilted is the alias of ajar (10 degrees about the hinge)");

// ---- 5. sun through the opening onto the gallery floor; the blind darkens the patch ----
await ev(() => { const A = window.reteBuilding; A.sun.set({ date: "2026-06-21", time: 17 }); A.weather && A.weather.setScenario("clear"); });
const sun = await ev(async (rw) => {
  const THREE = await import("three"), A = window.reteBuilding, R = A.roofWindow, g = A.sun.get(), d = g.direction, C = new THREE.Vector3(...rw.position.centre), floorZ = rw.room.finishedFloorZ;
  const patch = C.clone().addScaledVector(d, -(C.z - floorZ) / d.z);
  const cast = []; A.nodeByGuid.forEach((n, gd) => { if (["IfcWallStandardCase", "IfcSlab", "IfcMember", "IfcBeam"].includes(n.c)) { const o = A.meshByGuid.get(gd); if (o) cast.push(o); } }); R.root.traverse((o) => { if (o.isMesh && o.castShadow) cast.push(o); });
  const free = () => { A.house.updateMatrixWorld(true); return new THREE.Raycaster(patch, d.clone().normalize(), 0, 60).intersectObjects(cast, true).slice(0, 2).map((h) => h.object.name || (A.nodeByGuid.get(h.object.userData.guid) || {}).l); };
  const dot = d.dot(R.plane.N), out = { patch: patch.toArray().map((x) => +x.toFixed(2)), dot: +dot.toFixed(2), elevation: g.elevation, upRay: free() };
  A.setState("rw-blind", "down"); R.settle(); out.downRay = free();
  A.setState("rw-blind", "half"); R.settle(); out.halfLen = +R.blindLength().toFixed(2);
  A.setState("rw-blind", "up"); R.settle();
  // pixels: a camera over the patch
  const cv = A.renderer.domElement, gl = A.renderer.getContext(), look = (eye, tg) => { A.camera.position.set(...eye); A.controls.target.set(...tg); A.camera.lookAt(...tg); A.camera.updateMatrixWorld(true); A.controls.update(); A.renderNow(); };
  look([patch.x + 2.5, patch.y - 3.2, 5.2], [patch.x, patch.y, floorZ]);
  const lum = () => { A.renderNow(); const v = patch.clone().project(A.camera), x = Math.round((v.x + 1) / 2 * cv.width), y = Math.round((v.y + 1) / 2 * cv.height), buf = new Uint8Array(4 * 41 * 41); gl.readPixels(x - 20, y - 20, 41, 41, gl.RGBA, gl.UNSIGNED_BYTE, buf); let s = 0; for (let i = 0; i < buf.length; i += 4) s += (buf[i] + buf[i + 1] + buf[i + 2]) / 3; return s / 1681; };
  out.lumUp = +lum().toFixed(1); A.setState("rw-blind", "down"); R.settle(); out.lumDown = +lum().toFixed(1); A.setState("rw-blind", "up"); R.settle();
  A.setState(rw.id, "open"); R.settle(); out.lumOpen = +lum().toFixed(1); A.setState(rw.id, "closed"); R.settle();
  return out;
}, RW);
notes.sun = sun;
check(sun.dot > 0.3 && sun.upRay.length === 0, "in the evening of 21 June the sun is on the north-west plane and its ray from the gallery floor reaches it through the opening: " + JSON.stringify(sun));
check(sun.downRay.length && sun.downRay[0] === "rw-blind-cloth", "the lowered blind is what stops that ray: " + JSON.stringify(sun.downRay));
check(sun.lumUp - sun.lumDown >= 4, `the light patch on the gallery floor is there and vanishes with the blind down (luminance ${sun.lumUp} vs ${sun.lumDown})`);
check(near(sun.halfLen, (RW.blind.fabricTravelM) / 2 + 0.015, 0.03), "the blind at half has run half the travel: " + sun.halfLen);

// ---- 6. thermal: the surface is there with its tilt, the blind factor and the open window change the gallery ----
const th = await ev(async (rw) => {
  const A = window.reteBuilding; await A.loadThermal();
  const up = A.thermal.windowSun(17, "2026-06-21", 1).windows.find((w) => w.id === rw.thermal.surface); A.setState("rw-blind", "down");
  const dn = A.thermal.windowSun(17, "2026-06-21", 1).windows.find((w) => w.id === rw.thermal.surface); A.setState("rw-blind", "up");
  const room = (r) => r.rows.find((x) => x.room === "Galerie"), r1 = A.thermal.run({ date: "2026-06-21" }); A.setState(rw.id, "open"); A.roofWindow.settle(); const r2 = A.thermal.run({ date: "2026-06-21" }); A.setState(rw.id, "closed"); A.roofWindow.settle();
  return { up, dn, closed: room(r1).meanC, open: room(r2).meanC, inWindows: r1.windowRows.some((w) => w.id === rw.thermal.surface) };
}, RW);
notes.thermal = th;
check(th.up && th.up.areaM2 === RW.thermal.areaM2 && th.up.azimuthDeg === RW.thermal.azimuthDeg && th.up.irradianceWm2 > 300, "surf-galerie-076 is a window of the thermal model with the data's area and azimuth and the irradiance of its tilted plane: " + JSON.stringify(th.up));
check(th.dn && near(th.dn.transmittedW / th.up.transmittedW, RW.blind.solarFactor.down, 0.03), "the blind's solar factor multiplies its gain: " + JSON.stringify([th.up && th.up.transmittedW, th.dn && th.dn.transmittedW]));
check(th.closed - th.open > 0.2, `the open roof window cools the gallery in the model day (${th.closed} vs ${th.open} C mean)`);

// ---- 7. the drive, the battery, the handle bar; the rain rule ----
const beh = await ev(async (rw) => {
  const A = window.reteBuilding, R = A.roofWindow, out = { log: {} }, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const closes = () => A.logs.entries().filter((e) => e.source === "roof-window" && /closed the roof window/.test(e.message)).length;
  const warns = () => A.logs.entries().filter((e) => e.source === "roof-window" && e.level === "warn").length;
  const thrown = (f) => { try { f(); return null; } catch (e) { return String(e.message || e); } };
  out.hasWeather = !!(A.weather && A.weather.active());
  if (out.hasWeather) {
    A.weather.setScenario({ rain: 0 }); A.setState(rw.id, "open"); R.settle(); await sleep(60);
    A.weather.setScenario({ rain: 3 }); await sleep(80);
    out.afterRain = R.state(); out.closes1 = closes();
    A.sun.set({ time: 17.1 }); A.weather.setScenario({ rain: 3.5 }); await sleep(80); out.closes1b = closes();
    A.setState(rw.id, "tilted"); R.settle(); await sleep(80); out.override = [R.state(), R.override().active, closes()];   // a command to open while it rains: the rule is paused
    A.sun.set({ time: 17.4 }); await sleep(80); out.afterOverride = [R.state(), closes()];   // ten minutes later (the clock event): it closes
    A.weather.setScenario({ rain: 0 }); A.setState(rw.id, "vent"); await sleep(40); A.weather.setScenario({ rain: 2 }); await sleep(80); out.vent = [R.state(), closes()];
    A.weather.setScenario({ rain: 0 }); await sleep(40);
  }
  // the battery is flat: the scenario of the data
  A.setState(rw.id, "open"); R.settle();
  A.svc.applyScenario("roof-window-battery-flat"); await sleep(40);
  out.drive = R.drive(); out.err = thrown(() => A.setState(rw.id, "closed")); out.stuck = R.state();
  out.errBlind = thrown(() => A.setState("rw-blind", "down")); out.blindStuck = R.blind();
  out.hand = (() => { A.roofWindow.hand("closed"); R.settle(); return [R.state(), R.angle()]; })();
  out.hand2 = (() => { A.roofWindow.hand("open"); R.settle(); return [R.state(), R.angle()]; })();
  if (out.hasWeather) { const w0 = warns(); A.weather.setScenario({ rain: 3 }); await sleep(80); out.flatRain = [R.state(), warns() - w0, R.warnings().map((x) => x.key)]; A.weather.setScenario({ rain: 0 }); }
  A.roofWindow.hand("closed"); R.settle();
  A.svc.resetStates(); await sleep(40); out.after = [R.drive().ok, R.blind()];
  out.timers = /setInterval|setTimeout/.test(await (await fetch("building/roofwindow.js")).text());
  return out;
}, RW);
notes.behaviour = beh;
if (beh.hasWeather) {
  check(beh.afterRain === "closed" && beh.closes1 === 1 && beh.closes1b === 1, `rain closes an open window once, with one log line, and later events do not repeat it: ${beh.afterRain}, lines ${beh.closes1}/${beh.closes1b}`);
  check(beh.override[0] === "tilted" && beh.override[1] === true && beh.override[2] === 1 && beh.afterOverride[0] === "closed" && beh.afterOverride[1] === 2, "a command to open while it rains pauses the rule for the data's ten minutes, then the clock event closes it: " + JSON.stringify([beh.override, beh.afterOverride]));
  check(beh.vent[0] === "closed", "the vent flap is closed with the rule too: " + JSON.stringify(beh.vent));
  check(beh.flatRain[0] === "open" && beh.flatRain[1] >= 1 && beh.flatRain[2].includes("rain:warn:power"), "with the battery flat the rain does not close it and the data's warning is raised: " + JSON.stringify(beh.flatRain));
} else notes.rain = "no weather file (set FZK_WEATHER_DIR): the rain rule was not run";
check(beh.drive && beh.drive.ok === false && /power|battery|flat/i.test(beh.err || "") && beh.stuck === "open", `the scenario roof-window-battery-flat leaves the window stuck with a clear message: ${JSON.stringify([beh.drive, beh.err, beh.stuck])}`);
check(/power|battery|flat/i.test(beh.errBlind || "") && beh.blindStuck === "up", "the blind does not move either: " + JSON.stringify([beh.errBlind, beh.blindStuck]));
check(beh.hand[0] === "closed" && near(beh.hand[1], 0, 0.01) && beh.hand2[0] === "open" && near(beh.hand2[1], 30, 0.01), "the handle bar still moves it by hand with a flat battery: " + JSON.stringify([beh.hand, beh.hand2]));
check(beh.after[0] === true && beh.after[1] === "up", "reset gives the drive its power back: " + JSON.stringify(beh.after));
check(beh.timers === false, "the module sets no timer: its rules run on the weather, clock and state events");

// ---- 8. the roof still works with picking, x-ray, isolate, colour mode and a section cut ----
const view = await ev(async (rw) => {
  const A = window.reteBuilding, roof = A.meshByGuid.get(rw.host.roofElement), alpha = () => (A.lookOf(roof) || {}).alpha, glass = A.roofWindow.objects.glass.material, frame = A.roofWindow.root.getObjectByName("rw-frame").material, out = { base: alpha() };
  A.svc.setXray(true); out.xray = [alpha(), frame.transparent]; A.svc.setXray(false); out.xrayOff = [alpha(), frame.transparent];
  A.svc.isolate("roof-window"); out.iso = alpha(); A.svc.isolate(null);
  A.setColourMode("class"); A.renderNow(); out.cls = (A.lookOf(roof) || {}).color; A.setColourMode("realistic");
  A.section.set("z", { enabled: true, position: 4.3 }); A.renderNow(); out.cut = [A.section.clipped([6, 8.54, 4.8]), A.section.clipped([6, 8.54, 3.5]), glass.clippingPlanes === A.clipPlanes]; A.section.reset(); A.renderNow();
  out.tri = roof.geometry.attributes.position.count / 3;
  return out;
}, RW);
notes.view = view;
check(view.base >= 0.99 && view.xray[0] < 0.5 && view.xray[1] === true && view.xrayOff[0] >= 0.99 && view.xrayOff[1] === false, "x-ray makes the roof and the window parts see-through and gives them back: " + JSON.stringify([view.base, view.xray, view.xrayOff]));
check(view.iso < 0.5, "isolating the roof-window system fades the roof (the hole is in its mesh): " + view.iso);
check(Array.isArray(view.cls) && view.cls.every((x) => typeof x === "number"), "the class colour mode builds from the cut roof: " + JSON.stringify(view.cls));
check(view.cut[0] === true && view.cut[1] === false && view.cut[2] === true, "a section cut clips the roof and the window parts: " + JSON.stringify(view.cut));

// ---- 9. the tool surface, the minimap, no coplanar pair, idle ----
const rest = await ev(async (rw) => {
  const A = window.reteBuilding;
  A.sun.set({ date: "2026-11-29", time: 12 }); A.setVisibility({ classes: ["Wall", "Slab", "Window", "Door", "Stair", "Railing", "Beam", "Member"], storeys: [0, 1], roof: true });
  const zf = await A.findCoplanar();
  A.scenery.set({ animate: false }); A.renderNow(); await new Promise((r) => setTimeout(r, 900));
  { let last = A.frameCount, quiet = 0; for (let i = 0; i < 40 && quiet < 1500; i++) { await new Promise((r) => setTimeout(r, 250)); if (A.frameCount === last) quiet += 250; else { quiet = 0; last = A.frameCount; } } }
  const f0 = A.frameCount; await new Promise((r) => setTimeout(r, 2500));
  return { unhandled: zf.unhandled.slice(0, 6).map((g) => g.pair + " " + g.area + " m2 at " + g.at.join(",")), still: A.frameCount - f0, draws: A.renderer.info.render.calls };
}, RW);
notes.rest = { still: rest.still, draws: rest.draws };
const mine = rest.unhandled.filter((g) => /rw-|window-(solar|battery|control|motor|blind)|rain-sensor|radio-switch|roof-trimmer|rafter-stub|Roof|Slab\/|Member/.test(g));
notes.coplanarOthers = rest.unhandled.filter((g) => !mine.includes(g));
check(mine.length === 0, "no unhandled coplanar pair with the roof window, its drive, its timber or the roof: " + JSON.stringify(mine));
check(rest.still === 0, "nothing renders when idle after the sash and the blind stopped: " + rest.still);

// ---- 10. Spanish and German: every text the module shows has both translations with the same placeholders (the check_building_i18n check runs the whole page in both languages) ----
{
  const dir = new URL("../../../docs/building/", import.meta.url);
  const src = await readFile(new URL("roofwindow.js", dir), "utf8"), names = /const PACKS = \[([^\]]*)\]/.exec(await readFile(new URL("i18n.js", dir), "utf8"))[1].match(/'(\w+)'/g).map((x) => x.slice(1, -1)), pack = { es: {}, de: {} };
  for (const n of names) { const m = (await import(new URL(`i18n/${n}.js`, dir).href)).default; for (const l of ["es", "de"]) Object.assign(pack[l], m[l] || {}); }   // the packs, later over earlier, as i18n.js loads them
  const used = [...src.matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)].map((m) => m[1].replace(/\\'/g, "'")), holders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  const bad = [];
  for (const k of [...used, "Ventilate"]) for (const l of ["es", "de"]) { const v = pack[l] && pack[l][k]; if (!v || (l !== "en" && v === k && k !== "Ventilate") || holders(v) !== holders(k)) { if (!(k === "no power")) bad.push(l + ": " + k); } }
  notes.i18n = { keys: used.length };
  check(used.length >= 12 && bad.length === 0, "every text of the roof window module is in the es and de packs with the same placeholders: " + JSON.stringify(bad));
  const labels = RW.drive.nodes.map((id) => data.nodes.find((n) => n.id === id)).filter((n) => !n.labels || !n.labels.es || !n.labels.de);
  check(labels.length === 0 && RW.labels.es && RW.labels.de, "the data names every node of the drive in es and de: " + JSON.stringify(labels.map((n) => n.id)));
}
// ---- 11. top-hung with a cleaning pivot (2026-12-02): wide and cleaning are by hand, cleaning needs the blind up, the rain only warns there ----
const two = await ev(async (rw) => {
  const A = window.reteBuilding, R = A.roofWindow, out = {}, thrown = (f) => { try { f(); return null; } catch (e) { return e.message; } };
  A.svc.resetStates();
  out.cmdWide = thrown(() => A.setState(rw.id, "wide")); out.cmdClean = thrown(() => A.setState(rw.id, "cleaning")); out.stateAfter = R.state();
  A.setState("rw-blind", "down"); R.settle(); out.blindDown = thrown(() => R.hand("cleaning")); out.stateBlindDown = R.state();
  A.setState("rw-blind", "up"); R.settle(); R.hand("cleaning"); R.settle(); out.cleaning = [R.state(), +R.pivotAngle().toFixed(1), +R.hingeAngle().toFixed(1)];
  out.lowerInClean = thrown(() => A.setState("rw-blind", "down")); out.cmdBack = thrown(() => A.setState(rw.id, "closed"));
  if (A.weather && A.weather.setScenario) {
    const warns = () => R.warnings().filter((w) => /^rain:warn:hand/.test(w.key)).length;
    A.weather.setScenario({ rain: 3 }); R.evaluate(); out.rainClean = [R.state(), warns()];
    R.hand("closed"); R.settle(); A.weather.setScenario({ rain: 0 }); R.evaluate(); R.hand("wide"); R.settle(); A.weather.setScenario({ rain: 3 }); R.evaluate(); out.rainWide = [R.state(), warns()];
    R.hand("closed"); R.settle(); A.weather.setScenario({ rain: 0 }); R.evaluate(); R.hand("ajar"); R.settle(); A.weather.setScenario({ rain: 3 }); R.evaluate(); out.rainAjar = R.state(); A.weather.setScenario({ rain: 0 });
  }
  R.hand("closed"); R.settle();
  out.areas = ["ajar", "open", "wide", "cleaning"].map((s) => [s, rw.thermal.ventilation.effectiveOpeningAreaM2[s]]);
  out.acts = A.thingActions(rw.id).map((a) => a.id); out.handOnly = R.handOnly();
  return out;
}, RW);
notes.twoAxes = two;
check(/by hand/.test(two.cmdWide || "") && /by hand/.test(two.cmdClean || "") && two.stateAfter === "closed", "the drive (a command) cannot reach wide or cleaning: it refuses with the reason: " + JSON.stringify([two.cmdWide, two.cmdClean, two.stateAfter]));
check(/blind must be up/.test(two.blindDown || "") && two.stateBlindDown === "closed", "the cleaning turn is refused with the blind down, with the reason: " + JSON.stringify([two.blindDown, two.stateBlindDown]));
check(two.cleaning[0] === "cleaning" && near(two.cleaning[1], 160, 0.5) && two.cleaning[2] === 0 && /blind cannot be lowered/.test(two.lowerInClean || "") && /by hand/.test(two.cmdBack || ""), "with the blind up the sash turns 160 degrees about the pivot (hinge still); the blind stays up and only the handle brings it back: " + JSON.stringify([two.cleaning, two.lowerInClean, two.cmdBack]));
if (two.rainClean) {
  check(two.rainClean[0] === "cleaning" && two.rainClean[1] === 1 && two.rainWide[0] === "wide" && two.rainWide[1] >= 1 && two.rainAjar === "closed", "rain: the rule only WARNS in cleaning and wide (the sash stays), and closes ajar: " + JSON.stringify([two.rainClean, two.rainWide, two.rainAjar]));
}
check(JSON.stringify(two.areas) === JSON.stringify([["ajar", 0.293], ["open", 0.853], ["wide", 0.934], ["cleaning", 0.385]]) && two.handOnly.join() === ["wide", "cleaning"].join() && two.acts.includes("hand-wide") && two.acts.includes("hand-cleaning"), "the thermal model's free areas per state are the data's and the by-hand verbs are offered: " + JSON.stringify([two.areas, two.handOnly, two.acts]));

// ---- 12. every state from every other state, through the context menu (one click each: the drive's verb where it can, else a verb by hand), with the
// blind up and down, with the battery ok and flat: the item is there, the sash ends in the state at the data's angle about the data's axis; what cannot be done says why
const mx = await ev(async (rw) => {
  const A = window.reteBuilding, R = A.roofWindow, S = ["closed", "vent", "ajar", "open", "wide", "cleaning"], why = [], out = { rows: [], missing: [], wrong: [], refused: [] };
  const off = A.on("roofwindow", (e) => { if (e && e.blocked && e.why) why.push(e.why); });
  const to = async (s) => { if (s === "cleaning" && A.getState("rw-blind") !== "up") A.setState("rw-blind", "up", { auto: true }); R.hand(s); R.settle(); };
  for (const cond of ["ok-up", "ok-down", "flat-up", "flat-down"]) {
    A.svc.resetStates(); R.hand("closed"); R.settle(); A.setState("rw-blind", "up", { auto: true });
    if (cond.startsWith("flat")) A.svc.applyScenario("roof-window-battery-flat");
    for (const from of S) for (const target of S) {
      if (from === target) continue;
      await to(from); A.setState("rw-blind", cond.endsWith("down") && from !== "cleaning" ? "down" : "up", { auto: true }); R.settle();
      const items = A.contextMenu.itemsFor({ id: rw.id }), it = items.find((x) => x.id === "state:" + target || x.id === "act:hand-" + target);
      if (!it) { out.missing.push(`${cond} ${from}->${target}`); continue; }
      const w0 = why.length; it.run(); await new Promise((r) => setTimeout(r, 0)); R.settle();
      const st = R.state(), o = rw.sash.states[target];
      if (st === target) { if (Math.abs(R.angle() - o.angleDeg) > 0.05 || R.axisOf(target) !== (o.axis || null)) out.wrong.push(`${cond} ${from}->${target}: ${R.angle().toFixed(2)} deg about ${R.axisOf(target)}`); out.rows.push(`${cond} ${from}->${target} ${it.id}`); }
      else if (why.length > w0) out.refused.push(`${cond} ${from}->${target}: ${why[why.length - 1]}`);
      else out.wrong.push(`${cond} ${from}->${target}: stayed ${st} without a reason (${it.id})`);
    }
    A.svc.resetStates();
  }
  off(); R.hand("closed"); R.settle(); A.setState("rw-blind", "up", { auto: true });
  return out;
}, RW);
notes.matrix = { done: mx.rows.length, refused: mx.refused };
check(mx.missing.length === 0, "every state can be reached from every other in one item of the context menu (blind up and down, battery ok and flat): missing " + JSON.stringify(mx.missing));
check(mx.wrong.length === 0, "every item does what it says: the sash ends in the state at the data's angle about the data's axis, or says why not: " + JSON.stringify(mx.wrong.slice(0, 8)));
// the only refusals: turning for cleaning while the blind is down and the battery flat (the blind's motor cannot raise it), with the reason
check(mx.refused.every((r) => /^flat-down \w+->cleaning: .*(power|battery|flat)/i.test(r)) && mx.rows.length + mx.refused.length === 4 * 30, "the only refused transitions are into cleaning with the blind down on a flat battery, and they say why: " + JSON.stringify(mx.refused.slice(0, 6)));

// ---- 13. the round gable windows open (2026-12-03: operation centre-pivot-round; before, the data called them fixed and the owner saw "the circular windows upstairs don't open") ----
// closed 0, tilted 15, open 60 degrees: the SASH (frame ring, glass, glazing bars) turns about the horizontal axis along y through the centre of the opening, the top edge into the room, inside the fixed ring of the frame
const RO = (data.openings || []).filter((o) => o.operation === "centre-pivot-round"), RWD = data.roundWindows;
check(RO.length === 2 && RWD && RWD.windows.length === 2 && !(data.openings || []).some((o) => o.kind === "window" && o.operation === "fixed"), "the data's two round gable windows are centre-pivot windows and no window is fixed any more: " + RO.length);
const ro = await ev(async (ros) => {
  const THREE = await import("three"), A = window.reteBuilding, RWs = A.roundWindows, out = { per: {}, rays: {}, clr: {}, reset: {}, thermal: {}, signals: {}, facade: {} };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), DOUBLE = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }), settle = () => { A.settleStates(); A.renderNow(); };
  const tool = (name, args) => window.reteBuildingTools.call(name, args);
  A.shell.openInspector();
  for (const o of ros) {
    const g = o.guid, cen = new THREE.Vector3(...o.centre), inSide = Math.sign(A.HOUSE_CENTER.x - o.centre[0]), S = ["closed", "tilted", "open"], res = { values: A.states(g), has: !!(RWs && RWs.has(g)), routes: {}, wrong: [], miss: [] };
    const measure = () => {
      const piv = RWs.objects(g).pivot; piv.updateWorldMatrix(true, true);
      const q = piv.getWorldQuaternion(new THREE.Quaternion()), z = new THREE.Vector3(0, 0, 1).applyQuaternion(q), y = new THREE.Vector3(0, 1, 0).applyQuaternion(q), top = piv.localToWorld(new THREE.Vector3(0, 0, 0.425)), bot = piv.localToWorld(new THREE.Vector3(0, 0, -0.425));
      return { angle: +(Math.atan2(z.x, z.z) * 180 / Math.PI).toFixed(3), axisY: +y.y.toFixed(5), centre: +new THREE.Vector3().setFromMatrixPosition(piv.matrixWorld).distanceTo(cen).toFixed(5), topIn: +((top.x - cen.x) * inSide).toFixed(3), botOut: +(-(bot.x - cen.x) * inSide).toFixed(3) };
    };
    const routes = {
      api: async (s) => A.setState(g, s),
      menu: async (s) => { const it = A.contextMenu.itemsFor({ id: g }).find((x) => x.id === "state:" + s); if (!it) throw new Error("no menu item state:" + s); it.run(); },
      inspector: async (s) => { A.select(g, { focus: false }); await sleep(60); const b = document.querySelector('#info .stbtns button[data-st="' + s + '"]'); if (!b) throw new Error("no inspector button " + s); b.click(); },
      webmcp: async (s) => { await tool("set_element_state", { id: g, state: s }); },
      terminal: async (s) => { await tool("run_terminal_command", { line: "set " + g + " " + s }); },
    };
    for (const [rn, run] of Object.entries(routes)) {
      for (const from of S) for (const to of S) {
        if (from === to) continue;
        try { A.setState(g, from); settle(); await run(to); settle(); } catch (e) { res.miss.push(`${rn} ${from}->${to}: ${String(e.message).slice(0, 80)}`); continue; }
        const m = measure(), want = o.rotation.rotationSign * (o.stateAngles[to] || 0);
        if (A.getState(g) !== to || Math.abs(m.angle - want) > 0.1 || Math.abs(m.axisY - 1) > 1e-4 || m.centre > 1e-3 || Math.abs(RWs.angle(g) - o.stateAngles[to]) > 0.01) res.wrong.push(`${rn} ${from}->${to}: ${A.getState(g)} ${m.angle} (want ${want}) axis ${m.axisY} centre ${m.centre}`);
      }
      res.routes[rn] = true;
    }
    // the first-person click is toggleState (walk.js interact): closed -> open (60 degrees) -> closed
    A.setState(g, "closed"); settle(); A.toggleState(g); settle(); const t1 = [A.getState(g), measure().angle]; A.toggleState(g); settle(); res.toggle = [t1, [A.getState(g), measure().angle]];
    // the sash angle and the edges of every state: the top edge INTO the room, the bottom edge OUT, by 0.425 sin(angle)
    res.edges = {}; for (const s of S) { A.setState(g, s); settle(); const m = measure(); res.edges[s] = { angle: m.angle, topIn: m.topIn, botOut: m.botOut, openness: +A.openness(g).toFixed(3) }; }
    // rays along x through the window, from outside to inside: through the sash at (dy 0.15, dz 0.2), through the gap beside the turned sash at (dy 0, dz 0.33)
    const shoot = (dy, dz) => { const ob = RWs.objects(g), ms = []; ob.group.traverse((m) => { if (m.isMesh) ms.push(m); }); const sv = ms.map((m) => m.material); ms.forEach((m) => { m.material = DOUBLE; }); A.house.updateMatrixWorld(true);
      const hit = new THREE.Raycaster(new THREE.Vector3(cen.x - inSide * 1.5, cen.y + dy, cen.z + dz), new THREE.Vector3(inSide, 0, 0), 0, 3).intersectObjects(ms, false).map((h) => h.object.userData.role); ms.forEach((m, i) => { m.material = sv[i]; }); return hit; };
    res.rays = {}; for (const s of S) { A.setState(g, s); settle(); res.rays[s] = { sash: shoot(0.15, 0.2), gap: shoot(0, 0.33) }; }
    // clearance: no vertex of the sash comes within the fixed ring (0.44 m) or the collar's opening (0.50 m) at any angle (every 5 degrees from 0 to 60)
    res.clr = []; for (let d = 0; d <= 60; d += 5) { const c = RWs.clearance(g, d); res.clr.push([d, +c.maxRadius.toFixed(4), c.ringInner, c.collarInner]); }
    out.per[g] = res; A.setState(g, "closed"); settle();
  }
  // reset: both open, then reset the states: closed, the sash back at 0
  for (const o of ros) A.setState(o.guid, "open"); A.setState(ros[0].guid, "tilted"); settle();
  const before = ros.map((o) => A.getState(o.guid)); A.reset("states"); settle(); out.reset = { before, after: ros.map((o) => [A.getState(o.guid), RWs.angle(o.guid)]) };
  // the thermal model: the data's free area by state enters the room's air change (the roof window's model)
  await A.loadThermal(); const room = A.thermal.zones.find((z) => z.guid === ros[0].rooms[0]), ach = () => { A.thermal.publish({ surfaces: false }); return A.statevars.getValue("room-air-change-rate", room.guid); };
  for (const o of ros) A.setState(o.guid, "closed"); const base = ach(); out.thermal = { V: room.V, base, by: {} };
  for (const o of ros) { out.thermal.by[o.guid] = {}; for (const s of ["tilted", "open"]) { A.setState(o.guid, s); const d = ach() - base; out.thermal.by[o.guid][s] = { d: +d.toFixed(4), want: +(o.freeAreaByState[s] * 3600 * 0.25 / room.V).toFixed(4) }; } A.setState(o.guid, "closed"); }
  // signals: an open round window is a hole for the ray casts (the glass or frame crossed is `open`, no loss); closed it costs its dB
  out.signals = [];
  for (const w0 of ros) {   // the network's transmitter is on one side: the ray of the window on that side crosses it (the other window's rays do not)
    const pt = [w0.centre[0] + 0.75 * Math.sign(A.HOUSE_CENTER.x - w0.centre[0]), w0.centre[1], w0.centre[2]], crossOf = () => { A.signals.invalidate && A.signals.invalidate(); const r = A.signals.at(pt, {}), b = r.mobile[0].bands[0], c = b.crosses.find((x) => x.guid === w0.guid) || {}; return { note: c.note, db: c.db, rsrp: b.rsrp }; };
    A.setState(w0.guid, "closed"); settle(); const sc = crossOf(); A.setState(w0.guid, "open"); settle(); const so = crossOf(); A.setState(w0.guid, "closed"); settle(); out.signals.push({ label: w0.label, closed: sc, open: so });
  }
  // the facade: both are round windows to it (a trim collar round the opening, no shutters, no sill) although the operation is no longer "fixed"
  const sh = A.facade.shutters(); out.facade = { shutters: sh.filter((s) => ros.some((o) => s.window === o.label || s.window === o.guid)).length, shutterWindows: sh.length, round: A.facade.info().items.filter((i) => i.kind === "surround" && i.round).length };
  return out;
}, RO);
notes.round = { edges: Object.fromEntries(Object.entries(ro.per).map(([g, r]) => [g, r.edges])), toggle: Object.fromEntries(Object.entries(ro.per).map(([g, r]) => [g, r.toggle])), thermal: ro.thermal, signals: ro.signals, facade: ro.facade };
for (const o of RO) {
  const r = ro.per[o.guid], sign = o.rotation.rotationSign;
  check(r.has && JSON.stringify(r.values) === JSON.stringify(o.states) && JSON.stringify(r.values) === JSON.stringify(["closed", "tilted", "open"]), `${o.label}: the page has the data's three states (closed, tilted, open) and its round-window API: ${JSON.stringify(r.values)}`);
  check(Object.keys(r.routes).length === 5 && r.miss.length === 0, `${o.label}: every state is reachable from every other by each of the five routes (the API, the context menu, the inspector's buttons, the WebMCP tool, the terminal): missing ${JSON.stringify(r.miss.slice(0, 6))}`);
  check(r.wrong.length === 0, `${o.label}: through every route the sash ends at the state's angle (0, 15, 60 degrees x the rotation sign ${sign}) about +y through the data's centre, and the state is the one asked for: ${JSON.stringify(r.wrong.slice(0, 6))}`);
  check(r.toggle[0][0] === "open" && near(r.toggle[0][1], 60 * sign, 0.1) && r.toggle[1][0] === "closed" && near(r.toggle[1][1], 0, 0.1), `${o.label}: the first-person click (toggleState) opens it to 60 degrees and closes it again: ${JSON.stringify(r.toggle)}`);
  check(["tilted", "open"].every((s) => near(r.edges[s].topIn, 0.425 * Math.sin(o.stateAngles[s] * Math.PI / 180), 0.012) && near(r.edges[s].botOut, 0.425 * Math.sin(o.stateAngles[s] * Math.PI / 180), 0.012)) && r.edges.closed.topIn === 0 && near(r.edges.open.openness, 1, 0.001), `${o.label}: the top edge swings INTO the room and the bottom edge OUT by 0.425 sin(angle) (0.11 m tilted, 0.368 m open): ${JSON.stringify(r.edges)}`);
  check(r.rays.closed.sash.includes("glass") && r.rays.closed.gap.includes("glass") && r.rays.open.gap.length === 0 && r.rays.tilted.gap.length >= 1, `${o.label}: a ray through the pane hits the glass when closed, and a ray through the gap beside the turned sash passes when open (it hits the glass when closed): ${JSON.stringify(r.rays)}`);
  check(r.clr.every((c) => c[1] < c[2] && c[1] < c[3]) && r.clr.length === 13, `${o.label}: at every angle (0 to 60, every 5) the sash stays inside the fixed ring (0.44 m) and so clear of the collar (0.50 m): the widest vertex at ${Math.max(...r.clr.map((c) => c[1]))} m`);
}
check(ro.reset.before.join() !== "closed,closed" && ro.reset.after.every((a) => a[0] === "closed" && Math.abs(a[1]) < 1e-6), "reset (states) puts both round windows back to closed with the sash at 0 degrees: " + JSON.stringify(ro.reset));
check(RO.every((o) => ["tilted", "open"].every((s) => { const x = ro.thermal.by[o.guid][s]; return x.d > 0 && Math.abs(x.d - x.want) <= 0.02 * x.want + 0.0005; })), "the thermal model takes the data's free area by state (0.012 m2 tilted, 0.17 m2 open) like the roof window's: the room's air change rises by area x 0.25 m/s x 3600 / V: " + JSON.stringify(ro.thermal));
{ const hit = ro.signals.filter((s) => s.closed.db != null); check(hit.length >= 1 && hit.every((s) => s.open.note === "open" && s.open.db === 0 && s.closed.db > 0 && s.open.rsrp > s.closed.rsrp), "an open round window is a hole for the signal ray casts (open: no loss and a better signal where the ray crosses it; closed: its dB): " + JSON.stringify(ro.signals)); }
check(ro.facade.shutters === 0 && ro.facade.shutterWindows >= 9 && ro.facade.round === 2, "the facade still treats them as round windows (a collar each, no shutters): " + JSON.stringify(ro.facade));

// es and de: the verbs of the context menu and the labels of the states, in the page's language
for (const lang of ["es", "de"]) {
  const pg = await openPage({ lang });
  const r = await pg.ev(async (ros) => { const A = window.reteBuilding, out = []; for (const o of ros) { A.setState(o.guid, "closed"); const items = A.contextMenu.itemsFor({ id: o.guid }).filter((x) => /^state:/.test(x.id)).map((x) => [x.id, x.label]); out.push({ items, want: { "state:tilted": A.i18n.t("Tilt"), "state:open": A.i18n.t("Open") }, en: { "state:tilted": "Tilt", "state:open": "Open" }, label: A.i18n.dl("stateValues", "tilted", "tilted"), insp: (A.select(o.guid, { focus: false }), document.getElementById("info").textContent.length > 0) }); } return out; }, RO);
  notes["verbs_" + lang] = r[0].items;
  check(r.every((x) => x.items.length === 2 && x.items.every(([id, l]) => l === x.want[id] && l !== x.en[id])) && r.every((x) => x.label !== "tilted"), `${lang}: the round windows' context-menu verbs are translated (${JSON.stringify(r[0].items)}) and their states carry the data's ${lang} label (${r[0].label})`);
  check(pg.errs.length === 0, `${lang}: no page errors: ` + JSON.stringify(pg.errs.slice(0, 3)));
  await pg.page.context().close();
}

check(errs.length === 0, "no page errors: " + JSON.stringify(errs.slice(0, 5)));

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
