// The things of the 2026-11-30 data in the FZK-Haus viewer (docs/building/fixtures-things.js, things-live.js, station.js, flag.js, states.js, fixtures-extra.js):
// every node of the data is drawn where the data puts it, the terrace door's frame is opaque and its glass transparent, the interior doors have handles that swing with the leaf,
// the railings have balusters, the stove glows and lights the room only when lit, the chimney is a PV shading obstacle, the TV screen is emissive only when on, the dish
// points as the data says, the water meter's dial shows the variable, the weather station (spinning cups, turning vane, pluggable connector, readings available or not, labelled
// virtual), the runs' `laying`, snow on the roof and the modules, the flag, no unhandled coplanar pairs, nothing renders when idle, es names, no page errors.
//   FZK_SYSTEMS_DIR=D:/.../data/cad/systems FZK_WEATHER_DIR=... node check_building_things.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, readSystemsJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, e) => typeof a === "number" && Math.abs(a - b) <= e;
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const data = await readSystemsJson();   // the folder of FZK_SYSTEMS_DIR or the published file (_fzk_data.mjs: one place for the version, retries on the network)

const browser = await launchBrowser({ args: FZK_ARGS });
async function openPage(o = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, locale: o.lang || "en" });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errs.push("console: " + m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=high${o.lang && o.lang !== "en" ? "&lang=" + o.lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { page, errs, ev } = await openPage();
await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); });

// ---- 1. every node is drawn where the data puts it (5 cm) ----
const nodes = await ev((list) => {
  const A = window.reteBuilding, out = { bad: [], n: 0, shifted: A.svc.report.shifted.map((s) => s.id) };
  const probe = A.camera.position.constructor;
  for (const [id, p] of list) {
    const t = A.svc.thingFor(id); out.n++;
    if (!t) { out.bad.push(id + ": no thing"); continue; }
    t.obj.updateMatrixWorld(true); const b = { min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9] };
    t.obj.traverse((o) => { if (!o.isMesh || o.name === "hit") { return; } o.geometry.computeBoundingBox(); const bb = o.geometry.boundingBox; for (const x of [bb.min.x, bb.max.x]) for (const y of [bb.min.y, bb.max.y]) for (const z of [bb.min.z, bb.max.z]) { const v = new probe(x, y, z).applyMatrix4(o.matrixWorld); for (let k = 0; k < 3; k++) { b.min[k] = Math.min(b.min[k], v.getComponent(k)); b.max[k] = Math.max(b.max[k], v.getComponent(k)); } } });
    const onBoard = /^(breaker|rcd|meter|panel|grid-connection|feed-in-breaker|bonding-bar)$/.test(t.d.type) && t.obj.position.distanceTo(new probe(...p)) <= 0.3;   // modules are drawn on the front of the distribution board (0.215 m deep), in front of the data's point
    const inside = onBoard || out.shifted.includes(id) /* a plate set against its wall: the page says so in svc.report.shifted */ || [0, 1, 2].every((k) => p[k] >= b.min[k] - 0.05 && p[k] <= b.max[k] + 0.05), moved = t.obj.position.distanceTo(new probe(...p)) <= 0.05;
    if (!inside && !moved) out.bad.push(id + " (" + t.d.type + ") p=" + p.join(",") + " box " + b.min.map((v) => v.toFixed(2)) + " .. " + b.max.map((v) => v.toFixed(2)));
  }
  return out;
}, data.nodes.map((n) => [n.id, n.p]));
notes.nodes = { n: nodes.n, bad: nodes.bad.length };
check(nodes.n === data.nodes.length && nodes.bad.length === 0, "every node has a drawn object at its position (5 cm): " + JSON.stringify(nodes.bad.slice(0, 8)));
const unknown = await ev(() => window.reteBuilding.svc.nodes.filter((t) => t.unknown).map((t) => t.id));
check(unknown.length === 0, "no node type falls back to the generic box: " + JSON.stringify(unknown));

// ---- 2. the terrace door: opaque frame, transparent glass, closed and open ----
const door = await ev(async () => {
  const A = window.reteBuilding, o = A.systems.openings.find((x) => x.operation === "sliding"), res = {};
  for (const st of ["closed", "open"]) {
    A.setState(o.guid, st, { instant: true }); A.settleStates(); A.renderNow();
    const r = { frame: [], glass: [] };
    A.meshByGuid.get(o.guid).traverse((m) => { if (!m.isMesh) return; const l = A.lookOf(m); if (!l) return; const role = m.userData.role; if (["frame", "sash", "bar", "handle"].includes(role)) r.frame.push(l.alpha); else if (role === "glass") r.glass.push(l.alpha); });
    res[st] = r;
  }
  A.setState(o.guid, "closed", { instant: true });
  return res;
});
for (const st of ["closed", "open"]) check(door[st].frame.length > 3 && door[st].frame.every((a) => a >= 0.99) && door[st].glass.length >= 3 && door[st].glass.every((a) => a < 0.9), `the terrace door (${st}): ${door[st].frame.length} frame parts opaque, ${door[st].glass.length} glass panes transparent: ${JSON.stringify(door[st])}`);
// the colour modes keep them apart
const modes = await ev(async () => {
  const A = window.reteBuilding, o = A.systems.openings.find((x) => x.operation === "sliding"), out = {};
  for (const m of ["realistic", "classes"]) { try { A.setColourMode(m); } catch { continue; } A.renderNow(); const f = [], g = []; A.meshByGuid.get(o.guid).traverse((x) => { if (!x.isMesh) return; const l = A.lookOf(x); if (!l) return; (x.userData.role === "glass" ? g : x.userData.role === "frame" ? f : []).push(l.alpha); }); out[m] = { frameMin: Math.min(...f), glassMax: Math.max(...g) }; }
  A.setColourMode("realistic"); return out;
});
check(Object.values(modes).every((m) => m.frameMin >= 0.9 && m.glassMax < 0.99 || m.frameMin > m.glassMax), "frame parts stay more opaque than the glass in every colour mode: " + JSON.stringify(modes));

// ---- 3. handles on the interior doors move with the leaf ----
const handles = await ev((ops) => {
  const A = window.reteBuilding, out = [], P = A.camera.position.constructor;
  for (const o of ops.filter((x) => x.kind === "door" && !x.exterior && x.operation !== "sliding")) {
    const g = A.meshByGuid.get(o.guid); let lever = null; g.traverse((m) => { if (m.isMesh && /^lever/.test(m.userData.part || "")) lever = m; });
    if (!lever) { out.push({ id: o.label, lever: false }); continue; }
    const at = () => { lever.updateWorldMatrix(true, false); lever.geometry.computeBoundingBox(); const v = lever.geometry.boundingBox.getCenter(new P()); return v.applyMatrix4(lever.matrixWorld); };
    A.setState(o.guid, "closed", { instant: true }); A.settleStates(); const c = at();
    A.setState(o.guid, "open", { instant: true }); A.settleStates(); const q = at();
    A.setState(o.guid, "closed", { instant: true }); A.settleStates();
    const hinge = new P(...o.hinge), d = new P(o.closed[0], o.closed[1], 0);
    out.push({ id: o.label, lever: true, moved: +c.distanceTo(q).toFixed(2), height: +(c.z - o.hinge[2]).toFixed(2), alongLeaf: +c.clone().sub(hinge).setZ(0).dot(d).toFixed(2), width: o.width, parent: lever.parent && lever.parent.type });
  }
  return out;
}, await ev(() => window.reteBuilding.systems.openings));
check(handles.length >= 3 && handles.every((h) => h.lever && h.moved > 0.3 && near(h.height, 1.05, 0.03) && h.alongLeaf > h.width * 0.8 && h.alongLeaf < h.width), "every interior door leaf carries a lever handle at 1.05 m on the latch side that moves with the leaf: " + JSON.stringify(handles));

// ---- 3b. every door: the frame (lining) stays fixed in the wall opening, open or closed; only the leaf with its handle moves about the hinge ----
const frames = await ev(() => {
  const A = window.reteBuilding, P = A.camera.position.constructor, out = [];
  const boxOf = (g, moving, skip) => {
    g.updateMatrixWorld(true); const b = { min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9] }; let n = 0;
    g.traverse((m) => { if (!m.isMesh || !!m.userData.moving !== moving || (skip && skip.includes(m.userData.role))) return; n++; m.geometry.computeBoundingBox(); const bb = m.geometry.boundingBox;
      for (const x of [bb.min.x, bb.max.x]) for (const y of [bb.min.y, bb.max.y]) for (const z of [bb.min.z, bb.max.z]) { const v = new P(x, y, z).applyMatrix4(m.matrixWorld); for (let k = 0; k < 3; k++) { b.min[k] = Math.min(b.min[k], v.getComponent(k)); b.max[k] = Math.max(b.max[k], v.getComponent(k)); } } });
    return n ? b : null;
  };
  const dist = (a, b) => (a && b) ? Math.max(...[0, 1, 2].map((k) => Math.max(Math.abs(a.min[k] - b.min[k]), Math.abs(a.max[k] - b.max[k])))) : -1;
  for (const r of A.stateList().filter((x) => x.kind === "door")) {
    const g = A.meshByGuid.get(r.id), od = A.systems.openings.find((o) => o.guid === r.id); if (!g || !g.isGroup) { out.push({ id: r.label, nogroup: true }); continue; }
    A.setState(r.id, "closed", { instant: true }); A.settleStates(); const fc = boxOf(g, false), lc = boxOf(g, true, ["handle"]);
    A.setState(r.id, "open", { instant: true }); A.settleStates(); const fo = boxOf(g, false), lo = boxOf(g, true, ["handle"]);
    A.setState(r.id, "closed", { instant: true }); A.settleStates();
    out.push({ id: r.label, hasFrame: !!fc, frameShift: +dist(fc, fo).toFixed(4), leafShift: +dist(lc, lo).toFixed(3),
      hingeInFrame: !!fc && od.hinge[0] >= fc.min[0] - 0.05 && od.hinge[0] <= fc.max[0] + 0.05 && od.hinge[1] >= fc.min[1] - 0.05 && od.hinge[1] <= fc.max[1] + 0.05,
      leafInFrame: !!fc && !!lc && [0, 1, 2].every((k) => (od.operation === "sliding" && k === (fc.max[0] - fc.min[0] < fc.max[1] - fc.min[1] ? 0 : 1)) /* a sliding panel runs on a track offset in front of the fixed panel (states.js): only its width and height must stay in the opening */ || lc.min[k] >= fc.min[k] - 0.01 && lc.max[k] <= fc.max[k] + 0.01),
      frameInWall: !!fc && [...A.nodeByGuid].some(([gw, nd]) => { if (!/^IfcWall/.test(nd.c) || !A.meshByGuid.get(gw)) return false; const o = A.meshByGuid.get(gw); const b = boxOf(o, false) || { min: [1e9, 1e9, 1e9], max: [-1e9, -1e9, -1e9] }; const mid = [(fc.min[0] + fc.max[0]) / 2, (fc.min[1] + fc.max[1]) / 2]; return mid[0] >= b.min[0] - 0.02 && mid[0] <= b.max[0] + 0.02 && mid[1] >= b.min[1] - 0.02 && mid[1] <= b.max[1] + 0.02; }) });
  }
  return out;
});
notes.doorFrames = frames.map((f) => [f.id, f.frameShift, f.leafShift]);
check(frames.length === 5 && frames.every((f) => f.hasFrame && f.frameShift <= 0.001 && f.leafShift > 0.3), "every door keeps its frame fixed (open and closed the same within 1 mm) and its leaf moves: " + JSON.stringify(frames.map((f) => [f.id, f.hasFrame, f.frameShift, f.leafShift])));
check(frames.every((f) => f.hingeInFrame && f.leafInFrame), "every door's hinge lies in its frame and its closed leaf lies inside the frame's box: " + JSON.stringify(frames.map((f) => [f.id, f.hingeInFrame, f.leafInFrame])));
check(frames.every((f) => f.frameInWall), "every door's frame sits in a wall (its middle inside a wall's box, 2 cm): " + JSON.stringify(frames.map((f) => [f.id, f.frameInWall])));

// ---- 4. the railings have balusters ----
const rails = await ev(() => window.reteBuilding.railings);
notes.railings = rails.map((r) => ({ bars: r.bars, posts: r.posts, worst: r.worstClearM }));
check(rails.length === 2 && rails.every((r) => r.bars >= 10 && r.worstClearM <= 0.12 && r.rodsRemoved > 0 && r.spans >= 2), "both railings have vertical bars with a clear spacing of at most 12 cm: " + JSON.stringify(rails.map((r) => [r.bars, r.worstClearM])));
const postGap = rails.every((r) => (r.to - r.from) / r.spans <= 1.25 + 0.2);
check(postGap, "posts at most about 1.2 m apart: " + JSON.stringify(rails.map((r) => [r.spans, +(r.to - r.from).toFixed(2)])));

// ---- 5. stove, chimney, PV obstacle ----
const stove = await ev(async () => {
  const A = window.reteBuilding, o = {}, T = A.things, lamp = A.svc.thingFor("stove").dyn.lamp;
  const look = () => { A.renderNow(); const l = A.lookOf(lamp); return { light: T.stoveLight("stove").intensity, em: l ? Math.max(...l.emissive) : null }; };
  o.out = look(); A.setState("stove", "lit"); await new Promise((r) => setTimeout(r, 300)); o.lit = look(); A.setState("stove", "out"); await new Promise((r) => setTimeout(r, 300)); o.out2 = look();
  return o;
});
check(stove.out.light === 0 && stove.out.em < 0.01 && stove.lit.light > 1 && stove.lit.em > 0.3 && stove.out2.light === 0 && stove.out2.em < 0.01, "the stove glows and lights the room only when lit: " + JSON.stringify(stove));
const chim = await ev((d) => {
  const A = window.reteBuilding, P = A.camera.position.constructor; let top = -1e9; const cap = A.svc.thingFor("chimney-cap"), ch = A.svc.thingFor("chimney");
  for (const t of [ch, cap]) { t.obj.updateMatrixWorld(true); t.obj.traverse((m) => { if (m.isMesh && m.name !== "hit") { m.geometry.computeBoundingBox(); top = Math.max(top, m.geometry.boundingBox.max.clone().applyMatrix4(m.matrixWorld).z); } }); }
  return { top, mouth: ch.d.props.capZ, casts: [...ch.meshes].every((m) => m.userData.cast) };
}, data);
check(near(chim.mouth, 5.6, 1e-6) && chim.top >= chim.mouth - 0.02 && chim.top <= chim.mouth + 0.3 && chim.casts, "the chimney reaches the data's height (mouth 5.60 m, cap on top) and casts a shadow: " + JSON.stringify(chim));
const obs = await ev(async () => {
  const A = window.reteBuilding; const o = { before: A.energy && A.energy.addObstacle ? A.energy.obstacles().length : null };
  await A.loadEnergy(); await new Promise((r) => setTimeout(r, 1200)); const en = A.energy;
  o.after = en.obstacles().map((x) => x.label); o.reg = A.things.chimneyObstacle().registered;
  const date = "2026-06-21", base = { treesShade: false, skyView: false }, sum = () => { const s = en.runDay(date, { ...base, _store: false }).series.pvDcW; let a = 0; for (let i = 24; i <= 44 && i < s.length; i++) a += s[i]; return a; };
  const withC = sum(); const id = A.things.chimneyObstacle().id; en.removeObstacle(id); const without = sum(); A.things.chimneyObstacle().forget(); A.things.chimneyObstacle().reRegister();
  o.withC = withC; o.without = without; o.again = en.obstacles().length; return o;
});
check(obs.reg && obs.after.includes("Chimney") && obs.withC < obs.without - 1 && obs.again === 1, "the chimney is registered as a PV obstacle once the energy module is loaded and the morning production drops with it: " + JSON.stringify(obs));

// ---- 6. TV, dish, aerial ----
const tv = await ev(async () => {
  const A = window.reteBuilding; A.scenery.set({ animate: true, wind: 0.4 }); const T = A.things, lamp = A.svc.thingFor("tv-set").dyn.lamp, em = () => { A.renderNow(); const l = A.lookOf(lamp); return Math.max(...l.emissive); }, o = {};
  o.standby = [em(), T.tvWash("tv-set").led]; A.setState("tv-set", "on"); await new Promise((r) => setTimeout(r, 300)); o.on = [em(), T.tvWash("tv-set").led, [T.tvWash("tv-set").running, A.tv.info().showing]];
  A.setState("tv-set", "off"); await new Promise((r) => setTimeout(r, 300)); o.off = [em(), T.tvWash("tv-set").led]; A.setState("tv-set", "standby");
  const d = A.svc.thingFor("tv-dish"), l = A.svc.thingFor("tv-lnb"), v = l.obj.position.clone().sub(d.obj.position).normalize(), ptr = A.systems.services.tv.pointing.vector, info = T.dish();
  const ang = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180 / Math.PI;
  o.beamFromNodes = ang([v.x, v.y, v.z], ptr); o.beamBuilt = ang(info.beam, ptr); o.faceVsBeam = ang(info.face, info.beam); o.rim = [info.rimWidthM, info.rimHeightM];
  return o;
});
check(tv.standby[0] < 0.01 && tv.standby[1] > 0 && tv.on[0] > 0.1 && tv.on[1] === 0 && tv.on[2][0] === false && tv.on[2][1] === true && tv.off[0] < 0.01 && tv.off[1] === 0, "the TV screen is emissive only when on (standby: a red LED; no colour wash ticker any more, the picture of tv-live.js shows instead): " + JSON.stringify(tv));
check(tv.beamFromNodes < 1 && tv.beamBuilt < 1 && near(tv.faceVsBeam, 24, 1), "the dish's beam axis is the data's pointing vector within 1 degree (the reflector face is 24 degrees lower): " + JSON.stringify([tv.beamFromNodes, tv.beamBuilt, tv.faceVsBeam]));

// ---- 7. the water meter ----
const meter = await ev(async () => {
  const A = window.reteBuilding, id = "water-meter-pit", T = A.things, o = { start: T.dial(id) };
  A.statevars.setValue("water-meter-reading", id, 123.456, { source: "simulation" }); await new Promise((r) => setTimeout(r, 200)); o.set = T.dial(id);
  const m = A.svc.thingFor(id).dyn.dial, c = m.userData.canvas, px = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let mn = 255, mx = 0; for (let i = 0; i < px.length; i += 4) { mn = Math.min(mn, px[i]); mx = Math.max(mx, px[i]); }
  o.contrast = mx - mn; A.statevars.setValue("water-meter-reading", id, 0, { source: "simulation" }); return o;
});
check(meter.start.text === "00000.000" && meter.set.text === "00123.456" && near(meter.set.value, 123.456, 1e-9) && meter.contrast > 150, "the dial text equals the water-meter-reading variable and is drawn: " + JSON.stringify(meter));

// ---- 8. the weather station ----
const st1 = await ev(async () => {
  const A = window.reteBuilding, S = A.station, W = A.weather, o = {}; A.scenery.set({ animate: false });
  o.defaultAvail = S.available("ws-anemometer"); o.reason = S.why("ws-anemometer"); o.others = ["ws-temperature", "ws-humidity", "ws-pressure", "ws-vane", "ws-rain-gauge", "ws-pyranometer"].map((i) => S.available(i));
  W.setScenario({ wind: 15, windDir: 200 }); await new Promise((r) => setTimeout(r, 400));
  const r0 = S.rotor(); await new Promise((r) => setTimeout(r, 1200)); o.offDelta = Math.abs(S.rotor() - r0); o.vaneOff = S.vaneBearing() * 180 / Math.PI; o.northAz = A.sun.site.northAzimuthDeg;
  A.scenery.set({ animate: true, wind: 0.4 }); W.setScenario({ wind: 2, windDir: 200 }); await new Promise((r) => setTimeout(r, 500));
  let a = S.rotor(); await new Promise((r) => setTimeout(r, 1500)); let b = S.rotor(); o.calm = ((b - a) + 2 * Math.PI) % (2 * Math.PI) / 1.5; o.calmOmega = S.omega();
  W.setScenario({ wind: 15, windDir: 200 }); await new Promise((r) => setTimeout(r, 500)); a = S.rotor(); await new Promise((r) => setTimeout(r, 400)); b = S.rotor(); o.storm = ((b - a) + 2 * Math.PI) % (2 * Math.PI) / 0.4; o.stormOmega = S.omega();
  W.setScenario({ wind: 6, windDir: 120 }); o.want = (120 + o.northAz) % 360; const angD = (p, q) => Math.abs(((p - q + 540) % 360) - 180);   // the vane turns at a limited rate: wait until it has arrived (a slow machine draws few frames), up to 12 s
  for (let i = 0; i < 48; i++) { await new Promise((r) => setTimeout(r, 250)); o.vaneAnim = S.vaneBearing() * 180 / Math.PI; if (angD(o.vaneAnim, o.want) < 3) break; }
  A.scenery.set({ animate: false }); return o;
});
check(st1.defaultAvail === false && /not connected/i.test(st1.reason) && st1.others.every(Boolean), "the anemometer reading is unavailable by default (not connected), the others are available: " + JSON.stringify([st1.defaultAvail, st1.reason, st1.others]));
check(st1.offDelta < 1e-6, "the cups do not turn while the animation is off: " + st1.offDelta);
// (the measured turns are the angle change over a window modulo a full turn: at 34 rad/s a 0.4 s window is 2 turns and more, so the measurement aliases; the model's own omega is the premise)
check(st1.stormOmega > st1.calmOmega * 3 && st1.calm > 0, "the cups turn faster in the storm than in calm weather (omega " + st1.calmOmega.toFixed(2) + " vs " + st1.stormOmega.toFixed(2) + " rad/s, measured " + st1.calm.toFixed(2) + " vs " + st1.storm.toFixed(2) + ")");
check(angDiff(st1.vaneOff, (200 + st1.northAz) % 360) < 5 && angDiff(st1.vaneAnim, st1.want) < 5, "the vane's heading equals the wind direction (plus the site's north) within 5 degrees: " + JSON.stringify([st1.vaneOff, st1.vaneAnim, st1.want]));
const st2 = await ev(async () => {
  const A = window.reteBuilding, S = A.station, o = {};
  A.setState("ws-conn-anemometer", "connected"); await new Promise((r) => setTimeout(r, 2500)); o.plugged = S.available("ws-anemometer"); o.plug = S.plug("ws-conn-anemometer"); o.state = A.getState("ws-anemometer");
  A.svc.applyScenario("ws-cable-cut"); o.cut = S.sensors().map((s) => [s.id, s.available, s.reason]); o.cutSeries = A.readings.values("ws-anemometer").map((x) => String(x.value));
  A.svc.resetStates(); await new Promise((r) => setTimeout(r, 300)); o.afterReset = S.available("ws-anemometer");
  A.setState("ws-conn-anemometer", "connected"); await new Promise((r) => setTimeout(r, 600)); const ok = A.readings.series("ws-anemometer"); o.okSeries = A.readings.values("ws-anemometer").map((x) => String(x.value)); o.kinds = ok.map((x) => x.kind);
  A.setState("ws-conn-anemometer", "disconnected"); await new Promise((r) => setTimeout(r, 2500)); o.unplugged = S.available("ws-anemometer"); o.plug2 = S.plug("ws-conn-anemometer");
  const w = A.svc.thingFor("ws-logger"); o.led = w.dyn.lamp.userData.mats.glowColor; return o;
});
check(st2.plugged === true && st2.plug.u < 0.05 && st2.state === "yes", "connecting the anemometer makes its reading available and puts the plug in: " + JSON.stringify([st2.plugged, st2.plug, st2.state]));
check(st2.cut.every((c) => !c[1] && c[2]) && /No signal/.test(st2.cutSeries.join("|")) && st2.afterReset === false, "under ws-cable-cut every sensor is unavailable with the reason given: " + JSON.stringify([st2.cut.slice(0, 2), st2.cutSeries]));
check(st2.okSeries.some((x) => /Virtual instrument/.test(String(x))) && st2.kinds.includes("gauge") && st2.unplugged === false && st2.plug2.free, "readings are labelled as a virtual instrument, show a gauge when available, and the plug hangs free when pulled out: " + JSON.stringify([st2.okSeries, st2.kinds, st2.plug2]));
check(st2.led === "#ffb020", "the logger's LED is amber while a sensor is unplugged: " + st2.led);
const rain = await ev(() => { const A = window.reteBuilding; A.weather.setScenario({ rain: 5 }); A.sun.set({ date: "2026-11-29", time: 12 }); const a = A.station.rain(); A.sun.set({ date: "2026-11-29", time: 18 }); const b = A.station.rain(); A.weather.resetScenario(); return [a, b]; });
check(rain[1] > rain[0] && rain[0] > 0, "the rain gauge accumulates the day's rain up to the current hour: " + JSON.stringify(rain));

// ---- 9. the runs' laying ----
const lay = await ev((runs) => {
  const A = window.reteBuilding; A.svc.resetStates(); const o = { hiddenBad: [], visBad: [], n: [0, 0] };
  for (const r of runs) { const t = A.svc.thingFor(r.id), l = r.props && r.props.laying; if (!t) continue; if (["in-wall", "in-floor", "in-ceiling", "in-screed", "in-duct"].includes(l)) { o.n[0]++; if (t.obj.visible) o.hiddenBad.push(r.id); } else if (l === "surface") { o.n[1]++; if (!t.obj.visible) o.visBad.push(r.id); } }
  return o;
}, data.runs);
check(lay.n[0] > 20 && lay.n[1] > 20 && lay.hiddenBad.length === 0 && lay.visBad.length === 0, "in-wall, in-floor, in-ceiling and in-screed runs are hidden by default and surface runs visible: " + JSON.stringify({ n: lay.n, hiddenBad: lay.hiddenBad.slice(0, 5), visBad: lay.visBad.slice(0, 5) }));
const plinth = await ev((n) => { const A = window.reteBuilding, t = A.svc.thingFor("perimeter-insulation-south"); let nv = 0; t.meshes.forEach((m) => { nv += m.geometry.attributes.position.count; }); return { verts: nv, segments: n }; }, data.nodes.find((n) => n.id === "perimeter-insulation-south").segments.length);
check(plinth.verts === plinth.segments * 24, "the plinth is drawn from the data's segments (" + plinth.segments + " boxes): " + JSON.stringify(plinth));

// ---- 10. snow on the roof and the modules ----
const snow = await ev(async () => {
  const A = window.reteBuilding, o = {}; const { SNOW } = await import("/building/batch.js");
  o.flagged = A.batchSets().flatMap((s) => [...s.batches.values()]).filter((b) => b.spec.snow).length; o.pvFlagged = [...A.svc.batch.batches.values()].filter((b) => b.spec.snow).length;
  o.none = [A.weatherFx.snowCover(), SNOW.cover.value];
  A.sun.set({ date: "2026-01-15", time: 12 }); A.weather.setScenario("snow"); await new Promise((r) => setTimeout(r, 1500)); o.snow = [A.weatherFx.snowCover(), A.weather.ground().snowCm];
  return o;
});
check(snow.flagged >= 1 && snow.pvFlagged >= 1 && snow.none[0] === 0 && snow.snow[0] > 0.3, "snow depth above zero whitens the roof tiles and the PV glass (the shared cover is " + JSON.stringify(snow.snow) + "), none without: " + JSON.stringify(snow));
{ // a pixel: the roof seen from above, with and without snow
  const lum = async () => { await ev(() => { const A = window.reteBuilding; A.camera.position.set(6, -8, 9); A.controls.target.set(6, 3, 3.5); A.camera.lookAt(6, 3, 3.5); A.controls.update(); A.renderNow(); }); await sleep(400);
    const b64 = (await page.screenshot({ clip: { x: 520, y: 250, width: 160, height: 160 } })).toString("base64");
    return ev(async (s) => { const im = new Image(); im.src = "data:image/png;base64," + s; await im.decode(); const c = document.createElement("canvas"); c.width = c.height = 160; const g = c.getContext("2d"); g.drawImage(im, 0, 0); const d = g.getImageData(0, 0, 160, 160).data; let t = 0; for (let i = 0; i < d.length; i += 4) t += d[i] + d[i + 1] + d[i + 2]; return t / (d.length / 4) / 3; }, b64); };
  const withSnow = await lum();
  await ev(() => { window.reteBuilding.weather.setScenario("data"); window.reteBuilding.sun.set({ date: "2026-07-15", time: 12 }); }); await sleep(900);
  const without = await lum(); notes.roofLum = [withSnow, without];
  check(withSnow > without + 15, "the roof is whiter with snow than without (mean luminance " + withSnow.toFixed(0) + " vs " + without.toFixed(0) + ")");
  const gone = await ev(() => window.reteBuilding.weatherFx.snowCover()); check(gone === 0, "the snow cover clears at zero depth: " + gone);
}

// ---- 11. the flag ----
const flag = await ev(async () => {
  const A = window.reteBuilding, F = A.flag, W = A.weather, o = {}; if (!F) return null;
  A.sun.set({ date: "2026-11-29", time: 12 }); A.scenery.set({ animate: false }); W.setScenario({ wind: 8, windDir: 300 }); await new Promise((r) => setTimeout(r, 500));
  o.dir = F.direction().bearingDeg; o.want = (300 + 180 + A.sun.site.northAzimuthDeg) % 360; o.t0 = F.state().time; await new Promise((r) => setTimeout(r, 800)); o.t1 = F.state().time; o.animOff = F.state().animating;
  // waves while it runs: its clock moves with the frames (in software GL beside other runs, 900 ms held no frame): up to 15 s for it to move
  A.scenery.set({ animate: true, wind: 0.4 }); W.setScenario({ wind: 8, windDir: 300 });
  { const w0 = performance.now(); while (F.state().time === o.t1 && performance.now() - w0 < 15000) await new Promise((r) => setTimeout(r, 100)); }
  o.t2 = F.state().time; o.animOn = F.state().animating;
  W.setScenario({ wind: 0 }); await new Promise((r) => setTimeout(r, 300)); o.limp = F.state().limp; W.setScenario({ wind: 18 }); await new Promise((r) => setTimeout(r, 300)); o.storm = F.state().limp; o.amp = F.state().amplitude;
  A.scenery.set({ animate: false }); const cv = F.texture(), px = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; const seen = new Set(); for (let i = 0; i < px.length; i += 400) seen.add(px[i] + "," + px[i + 1] + "," + px[i + 2]); o.colours = seen.size;
  // the flag is the logo's blue with the graph mark in white, square: the field colour is there, white (the mark) covers 3 to 35 % of the pixels, its centre of mass is the canvas centre (5 %), canvas and plane are square
  { let white = 0, field = 0, sx = 0, sy = 0; const W = cv.width, H = cv.height; for (let i = 0; i < px.length; i += 4) { const r = px[i], g = px[i + 1], b = px[i + 2]; if (r > 235 && g > 235 && b > 235) { white++; const k = i / 4; sx += k % W; sy += Math.floor(k / W); } else if (Math.abs(r - 0x2a) < 24 && Math.abs(g - 0x6d) < 24 && Math.abs(b - 0xf4) < 24) field++; }
    o.white = white / (W * H); o.field = field / (W * H); o.cx = white ? sx / white / W - 0.5 : 9; o.cy = white ? sy / white / H - 0.5 : 9; o.canvasSquare = W === H;
    o.plane = [0, 0]; F.group.traverse((m) => { if (m.isMesh && m.geometry) { m.geometry.computeBoundingBox(); const b = m.geometry.boundingBox, d = [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z].sort((p, q) => p - q); if (d[0] < 0.05 && d[1] > 0.5) o.plane = [d[1], d[2]]; } }); } o.logo = F.state().logo; o.spot = F.spot; return o;
});
check(flag && angDiff(flag.dir, flag.want) < 15 && flag.t1 === flag.t0 && !flag.animOff && flag.t2 > flag.t1 && flag.limp > flag.storm && flag.field > 0.4 && flag.white >= 0.03 && flag.white <= 0.35 && Math.abs(flag.cx) < 0.05 && Math.abs(flag.cy) < 0.05 && flag.canvasSquare && flag.plane[0] > 0.5 && Math.abs(flag.plane[0] - flag.plane[1]) < 0.02 && flag.logo, "the flag streams downwind within 15 degrees, does not move with the animation off, waves while it runs, hangs limp at 0 m/s and its texture has the logo: " + JSON.stringify(flag));
await ev(() => { const A = window.reteBuilding; A.weather.resetScenario(); A.scenery.set({ animate: false }); });

// ---- 11b. the weathervane on the ridge (decoration: weathervane.js) ----
const vane = await ev(async () => {
  const A = window.reteBuilding, V = A.weathervane, W = A.weather, o = {}; if (!V) return null;
  const sl = (ms) => new Promise((r) => setTimeout(r, ms)), V3 = A.camera.position.constructor, RC = (await import("three")).Raycaster;
  A.reset("all"); await sl(800);   // the state of a fresh load (the sections before moved the clock and the weather), to compare with after a reset below
  const s0 = V.state(); o.fresh = { visible: s0.visible, from: s0.windFromDeg, z: s0.z };
  // on the ridge: rays from above 6 cm to either side of the spot (the two roof slabs meet exactly on the ridge line) meet the roof slabs; the vane stands on the higher, at its height
  const roofSlabs = A.graph.nodes.filter((n) => n.c === "IfcSlab" && /^Dach/.test(n.l)).map((n) => A.meshByGuid.get(n.n)); let hit = null;
  for (const dy of [-0.06, 0.06]) { const rc = new RC(new V3(V.spot[0], V.spot[1] + dy, 60), new V3(0, 0, -1), 0, 80); rc.camera = A.camera; const h = rc.intersectObjects(roofSlabs, true)[0]; if (h && (!hit || h.point.z > hit.z)) { let g = null; for (let p = h.object; p && !g; p = p.parent) g = p.userData && p.userData.guid; hit = { z: h.point.z, guid: g }; } }
  const node = hit && A.nodeByGuid.get(hit.guid), roofTop = Math.max(...roofSlabs.map((m) => new (A.houseBox.constructor)().setFromObject(m).max.z));
  o.ridge = { host: s0.host, hostLabel: s0.host && A.nodeByGuid.get(s0.host) ? A.nodeByGuid.get(s0.host).l : null, hit: hit && hit.guid, label: node && node.l, dz: hit ? +(s0.z - hit.z).toFixed(3) : 9, top: +(roofTop - s0.z).toFixed(2) };   // top: from the vane's foot to the highest point of the roof (the ridge)
  // the N arm points to true north: opposite the sun's horizontal direction at solar noon (latitude 49 N); the arrow into a 300 degree wind lies 30 degrees from W toward N, and against the flag (which streams downwind)
  A.sun.set({ date: "2026-06-21", time: 12 }); A.sun.set({ time: A.sun.get().solarNoon }); const d = A.sun.get().direction, h = Math.hypot(d.x, d.y), N = V.state().arms[0], Wa = V.state().arms[3];
  o.northDot = +((N[0] * d.x + N[1] * d.y) / h).toFixed(3);
  W.setScenario({ wind: 8, windDir: 300 }); await sl(300); const dir = V.direction().vector, c30 = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6), want = [c30 * Wa[0] + s30 * N[0], c30 * Wa[1] + s30 * N[1]];
  o.arrow = { bearing: V.direction().bearingDeg, dot: +(dir[0] * want[0] + dir[1] * want[1]).toFixed(3) };
  if (A.flag) { const f = A.flag.direction(), fb = f.vector || null; o.flagDot = fb ? +((dir[0] * fb[0] + dir[1] * fb[1]) / Math.hypot(fb[0], fb[1])).toFixed(3) : null; }
  // hides with the roof (the Roof toggle and the slab class), comes back; no part can be picked
  A.setVisibility({ roof: false }); await sl(50); o.noRoof = V.state().visible; A.setVisibility({ roof: true }); await sl(50); o.roofBack = V.state().visible;
  const rc2 = new RC(new V3(V.spot[0] - 3, V.spot[1], s0.z + 1.1), new V3(1, 0, 0), 0, 6); o.pickHits = rc2.intersectObject(V.group, true).length;
  // a reset puts it back as on the load
  A.setVisibility({ roof: false }); A.reset("all"); await sl(600); const s1 = V.state(); o.afterReset = { visible: s1.visible, from: s1.windFromDeg, z: s1.z };
  return o;
});
notes.vane = vane;
check(vane && /^Dach/.test(vane.ridge.hostLabel || "") && /^Dach/.test(vane.ridge.label || "") && Math.abs(vane.ridge.dz + 0.02) < 0.02 && vane.ridge.top < 0.25, "the weathervane stands on the ridge: on a roof slab, at the height rays from above find the roof there, within 25 cm of the roof's highest point: " + JSON.stringify(vane && vane.ridge));
check(vane && vane.northDot < -0.95 && vane.arrow.bearing === 300 && vane.arrow.dot > 0.99 && (vane.flagDot == null || vane.flagDot < -0.9), "the letters are set to true north (N against the noon sun) and the arrow points into the wind (300 degrees: between W and N; against the flag): " + JSON.stringify(vane && { north: vane.northDot, arrow: vane.arrow, flag: vane.flagDot }));
check(vane && vane.noRoof === false && vane.roofBack === true && vane.pickHits === 0 && JSON.stringify(vane.afterReset) === JSON.stringify(vane.fresh), "the vane hides with the roof, cannot be picked and a reset puts it back as on the load: " + JSON.stringify(vane && { noRoof: vane.noRoof, back: vane.roofBack, hits: vane.pickHits, fresh: vane.fresh, reset: vane.afterReset }));
await ev(() => { const A = window.reteBuilding; A.weather.resetScenario(); A.scenery.set({ animate: false }); });

// ---- 12. z-fighting, idle ----
const zf = await ev(async () => { const A = window.reteBuilding; A.sun.set({ date: "2026-11-29", time: 12 }); A.setVisibility({ classes: ["Wall", "Slab", "Window", "Door", "Stair", "Railing", "Beam", "Member"], storeys: [0, 1], roof: true }); const r = await A.findCoplanar(); return { pairs: r.pairs, unhandled: r.unhandled.slice(0, 6).map((g) => g.pair + " " + g.area + " m2 at " + g.at.join(",")) }; });
check(zf.unhandled.length === 0, "no unhandled coplanar pairs with the new things: " + JSON.stringify(zf));
const idle = await ev(async () => {
  const A = window.reteBuilding; A.scenery.set({ animate: false }); A.weather.resetScenario(); A.renderNow(); await new Promise((r) => setTimeout(r, 900));
  { let last = A.frameCount, quiet = 0; for (let i = 0; i < 40 && quiet < 1500; i++) { await new Promise((r) => setTimeout(r, 250)); if (A.frameCount === last) quiet += 250; else { quiet = 0; last = A.frameCount; } } }
  const f0 = A.frameCount; await new Promise((r) => setTimeout(r, 2500)); return { still: A.frameCount - f0, calls: A.renderer.info.render.calls };
});
check(idle.still === 0, "nothing renders when idle (all things default, animation off): " + JSON.stringify(idle));
notes.drawCalls = idle.calls;

// ---- 12b. every thing that has a state changes it when asked, through app.setState and through the context menu, and what is drawn follows ----
// Regression: a model (the pool) wrote its own state back over a person's choice in the same call, so the cover could not be opened; any wrapper or model that does that shows here.
// Exempt, with the reason: the weather station's reading flags (ws-*) are computed from the supply, and the auto-fill valve closes by itself at the level.
{
  const sw = await openPage();
  const r = await sw.ev(async () => {
    const A = window.reteBuilding, sleep = (ms) => new Promise((x) => setTimeout(x, ms)), CM = await import("/building/contextmenu.js");
    A.scenery.set({ animate: false });
    const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; };
    const sig = (id) => { const th = A.svc.thingFor(id), o = th ? th.obj : A.meshByGuid.get(id); if (!o) return null; let s = 0; o.updateMatrixWorld(true); o.traverse((m) => { if (m.isMesh && m.name !== "hit") { for (const e of m.matrixWorld.elements) s += e; let l = null; try { l = A.lookOf ? A.lookOf(m) : null; } catch { /* none */ } if (l) s += hash(JSON.stringify(l)) % 1000; } }); return +s.toFixed(4); };
    const settle = async () => { A.settleStates(); A.renderNow(); await sleep(10); };
    const VISUAL = new Set(["door", "window", "breaker", "rcd", "valve", "light", "light-outdoor", "tv-set", "pool-cover", "wood-stove", "dc-isolator"]);
    const EXEMPT = (id) => /^ws-/.test(id) || id === "pool-autofill-valve";
    const out = { n: 0, setFail: [], noVisual: [], menuFail: [], menuTried: 0, errors: [] }, seenType = new Map(), menuType = new Set();
    for (const rec of A.stateList()) {
      const id = rec.id, cur = rec.state; if (rec.values.length < 2 || EXEMPT(id)) continue;
      const target = rec.values.find((v) => v !== cur), th = A.svc && A.svc.thingFor(id), type = th ? th.d.type : rec.kind; out.n++;
      const visual = (rec.kind === "door" || rec.kind === "window" || VISUAL.has(type)) && (seenType.get(type) || 0) < 2; if (visual) seenType.set(type, (seenType.get(type) || 0) + 1);
      let s0 = null; if (visual) { await settle(); s0 = sig(id); }
      try { A.setState(id, target, { instant: true }); } catch (e) { out.errors.push([id, String(e.message).slice(0, 80)]); }
      if (visual) await settle();
      if (A.getState(id) !== target) out.setFail.push([id, type, cur, target, A.getState(id)]);
      else if (visual && s0 === sig(id)) out.noVisual.push([id, type, cur + ">" + target]);
      try { A.setState(id, cur, { instant: true, hand: true }); } catch { /* */ }
      if (!menuType.has(type)) {   // the context menu route, one thing of each type
        menuType.add(type); out.menuTried++;
        try { const it = CM.itemsFor({ id: th ? th.id : id }).find((i) => i.id === "state:" + target); if (!it || it.disabled) out.menuFail.push([id, type, "no item"]); else { it.run(); if (A.getState(id) !== target) out.menuFail.push([id, type, A.getState(id)]); } } catch (e) { out.menuFail.push([id, type, "err " + String(e.message).slice(0, 60)]); }
        try { A.setState(id, cur, { instant: true, hand: true }); } catch { /* */ }
      }
    }
    A.reset("all");
    return out;
  });
  notes.stateSweep = { things: r.n, menuTried: r.menuTried };
  check(r.n > 150 && r.setFail.length === 0, `every thing with a state takes the state it is given through app.setState (${r.n} things; not taken: ${JSON.stringify(r.setFail.slice(0, 8))})`);
  check(r.menuFail.length === 0, "the context menu's state action works for one thing of each type (" + r.menuTried + " types): " + JSON.stringify(r.menuFail.slice(0, 8)));
  check(r.noVisual.length === 0, "doors, windows, breakers, valves, lights, the TV, the stove and the cover look different after a state change: " + JSON.stringify(r.noVisual.slice(0, 8)));
  check(r.errors.length === 0, "no state change throws: " + JSON.stringify(r.errors.slice(0, 5)));
  await sw.page.context().close();
}

// ---- 13. Spanish names, no page errors ----
const es = await openPage({ lang: "es" });
const names = await es.ev(() => { const A = window.reteBuilding; return ["wood-stove", "tv-dish", "ws-anemometer", "dc-isolator", "water-filter"].map((id) => [id, A.svc.names.thing(id), (A.svc.thingFor(id) ? A.svc.names.type(A.svc.thingFor(id).d.type) : "no thing")]); });
const same = names.filter(([id, n, ty]) => !n || n === (data.nodes.find((x) => x.id === id) || {}).label || /^[a-z-]+$/.test(ty));
check(same.length === 0, "names and types are translated to Spanish: " + JSON.stringify(names));
const sig = await es.ev(() => { const A = window.reteBuilding; return A.station ? A.station.why("ws-anemometer") : null; });
check(/Sin señal/.test(sig || ""), "the 'no signal' reason is in Spanish: " + sig);
check(errs.length === 0 && es.errs.length === 0, "no page errors: " + JSON.stringify([...errs, ...es.errs].slice(0, 5)));

console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
await browser.close(); process.exit(fails.length ? 1 : 0);
