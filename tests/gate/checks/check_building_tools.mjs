// The hotbar and the handheld tools of first person in the FZK-Haus viewer (docs/building/tools.js, tool-samples.js, tool-models.js) and flying in
// first person (walk.js: a double tap of Space).
// Hotbar: nine slots in first person and none in orbit; the keys 1 to 9 select a tool and do not change the layout; the hand is today's behaviour (a click
// uses the door under the crosshair, a right click opens the context menu); with a tool in the hand a held right button narrows the field of view and the
// release restores it exactly, a short right click still opens the menu. Each instrument reads what the page's own models say (an independent computation from
// app.statevars, app.systems and app.svc for a fixed place): infrared thermometer, air quality, laser distance, multimeter (230 V, then 0 V with the breaker
// named), wall scanner (the runs within its radius, compared with a brute-force distance test; the bathroom pipes), lux (night < dusk < noon, lamps on > off),
// Geiger (labelled simulated, the mean inside the stated band), flashlight. The screen model updates when the value changes and is in the page language;
// measurements are logged, listed and marked; the markers clear. Flying: double Space, rise while held and stay up, Shift down, the ceiling indoors, free
// above the roof outdoors, landing on the right storey; a single Space is still a jump. The layout of the hotbar at 1400, 820 and 390 px.
// Usage (one container): FZK_SYSTEMS_DIR / FZK_WEATHER_DIR as in check_building_minimap.mjs, or the live addresses. node check_building_tools.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };
const ARGS = FZK_ARGS;
const near = (a, b, tol) => typeof a === "number" && Math.abs(a - b) <= tol;
const rectsOverlap = (a, b) => a && b && a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

async function openPage(browser, query, size) {
  const ctx = await browser.newContext({ viewport: size });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const ev = (f, a) => page.evaluate(f, a);
  return { page, errs, ev };
}

const main = async () => {
  const browser = await launchBrowser({ args: ARGS });
  const { page, errs, ev } = await openPage(browser, "", { width: 1400, height: 820 });
  await ev(() => { const a = window.reteBuilding; a.scenery && a.scenery.set({ animate: false }); });
  // keys that must arrive together or be held are dispatched inside the page: under software GL a frame takes a second and the driver's own key events arrive far apart
  const dispatch = (type, k) => page.evaluate(([type, k]) => window.dispatchEvent(new KeyboardEvent(type, { key: k === "Space" ? " " : k, bubbles: true })), [type, k]);
  const kb = { down: (k) => dispatch("keydown", k), up: (k) => dispatch("keyup", k), press: async (k) => { await dispatch("keydown", k); await dispatch("keyup", k); }, tap2: () => page.evaluate(() => { for (let i = 0; i < 2; i++) { window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", bubbles: true })); } }) };

  // ---- orbit: no hotbar; first person: nine slots; the keys 1 to 9 select and do not change the layout
  const orbit = await ev(() => { const e = document.getElementById("toolbar"); return { hasApi: !!window.reteBuilding.tools, shown: !!(e && !e.hidden && getComputedStyle(e).display !== "none") }; });
  check(!orbit.shown, "in orbit the hotbar is not shown");
  await ev(async () => { await window.reteBuilding.walk.enter({ lock: true }); await window.reteBuilding.loadWalk(); });
  await page.waitForFunction(() => window.reteBuilding.tools && window.reteBuilding.tools.visible(), null, { timeout: 20000 });
  await page.waitForTimeout(800);
  const bar = await ev(() => { const t = window.reteBuilding.tools; return { slots: t.slots(), count: t.slotCount(), vis: t.visible(), list: t.list().map((x) => x.id), sel: t.selected(), bounds: t.bounds() }; });
  check(bar.slots === 9 && bar.count === 9 && bar.vis, "first person: the hotbar shows nine slots: " + JSON.stringify(bar));
  check(bar.sel === "hand", "slot 1, the hand, is selected at the start: " + bar.sel);
  for (const id of ["hand", "ir", "air", "laser", "lux", "multi", "scan", "geiger", "flash"]) check(bar.list.includes(id), "tool registered: " + id);
  const layout0 = await ev(() => window.reteBuilding.viewport.getLayout());
  const keyMap = { "1": "hand", "2": "ir", "3": "air", "4": "laser", "5": "lux", "6": "multi", "7": "scan", "8": "geiger", "9": "flash" };
  for (const [k, id] of Object.entries(keyMap)) {
    await page.keyboard.press(k);
    const r = await ev(() => ({ sel: window.reteBuilding.tools.selected(), layout: window.reteBuilding.viewport.getLayout() }));
    check(r.sel === id && r.layout === layout0, `key ${k} selects ${id} and keeps the layout (${layout0}): ` + JSON.stringify(r));
  }
  await page.keyboard.press("1");
  await page.keyboard.press("Tab");
  check(await ev(() => window.reteBuilding.tools.page()) === 2, "Tab shows the second page");
  await page.keyboard.press("Tab");
  // the wheel cycles
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, 100); await page.waitForTimeout(150);
  check(await ev(() => window.reteBuilding.tools.selected()) === "ir", "the wheel moves to the next tool");
  await page.mouse.wheel(0, -100); await page.waitForTimeout(150);
  check(await ev(() => window.reteBuilding.tools.selected()) === "hand", "the wheel moves back");

  // the mouse buttons are driven with the mouse free (a pointer lock swallows the synthetic mouse of the test driver): the cursor is the aim
  const [cx, cy] = await ev(() => { const a = window.reteBuilding, r = a.renderer.domElement.getBoundingClientRect(); a.walk.freeMouse(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await page.mouse.move(cx, cy); await page.waitForTimeout(300);
  // ---- the hand: a click uses the door under the crosshair; a right click opens the context menu
  // the first entry now starts at the garden gate (walk.js gateSpawn), not in front of a door: stand 1 m in front of the front door, facing it
  await ev(async () => { const a = window.reteBuilding, T = await import("three"), n = a.graph.nodes.find((x) => x.c === "IfcDoor" && /Haustuer/.test(x.l)), b = new T.Box3().setFromObject(a.meshByGuid.get(n.n)), c = b.getCenter(new T.Vector3()), hc = a.houseBox.getCenter(new T.Vector3()), d = c.clone().sub(hc), o = Math.abs(d.x) > Math.abs(d.y) ? new T.Vector3(Math.sign(d.x), 0, 0) : new T.Vector3(0, Math.sign(d.y), 0); a.walk.teleport(c.x + o.x, c.y + o.y, { yaw: Math.atan2(o.x, -o.y), storey: 0 }); });
  await page.waitForTimeout(400);
  const door = await ev(() => { const a = window.reteBuilding, t = a.walk.target(); return t && t.kind === "door" ? { id: t.id, st: a.getState(t.id) } : null; });
  check(!!door, "the spawn faces a door within reach: " + JSON.stringify(door));
  if (door) {
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(600);
    const st1 = await ev((id) => window.reteBuilding.getState(id), door.id);
    check(st1 !== door.st, "hand: a click toggles the door: " + door.st + " -> " + st1);
    await page.mouse.click(cx, cy); await page.waitForTimeout(500);
  }
  await page.mouse.click(cx, cy, { button: "right" }); await page.waitForTimeout(400);
  check(await ev(() => window.reteBuilding.contextMenu.isOpen()), "hand: a right click opens the context menu at once");
  await ev(() => window.reteBuilding.contextMenu.close());
  {   // the bare hand: the right button HELD zooms too and its release opens no menu
    await page.mouse.move(cx, cy); await page.mouse.down({ button: "right" });
    await page.waitForFunction(() => window.reteBuilding.camera.fov < 31, null, { timeout: 8000 }).catch(() => {});
    const hz = await ev(() => ({ sel: window.reteBuilding.tools.selected(), fov: window.reteBuilding.camera.fov, open: window.reteBuilding.contextMenu.isOpen() }));
    await page.mouse.up({ button: "right" });
    await page.waitForFunction(() => window.reteBuilding.camera.fov === 70, null, { timeout: 8000 }).catch(() => {});
    const hb = await ev(() => ({ fov: window.reteBuilding.camera.fov, open: window.reteBuilding.contextMenu.isOpen() }));
    check(hz.sel === "hand" && hz.fov < 31 && hz.fov >= 28 && !hz.open && hb.fov === 70 && !hb.open, "hand: the right button held zooms in while it is held, and its release opens no menu: " + JSON.stringify({ held: hz, released: hb }));
  }

  // ---- a tool in the hand: the right button held zooms, released restores the field of view exactly; a short click is the menu
  await ev(() => window.reteBuilding.tools.select("ir"));
  const fov0 = await ev(() => window.reteBuilding.camera.fov);
  await page.mouse.move(cx, cy); await page.mouse.down({ button: "right" });
  await page.waitForFunction(() => window.reteBuilding.camera.fov < 31, null, { timeout: 8000 }).catch(() => {});
  const zoomed = await ev(() => ({ fov: window.reteBuilding.camera.fov, sens: window.reteBuilding.tools.sensitivity(), open: window.reteBuilding.contextMenu.isOpen() }));
  await page.mouse.up({ button: "right" });
  await page.waitForFunction(() => window.reteBuilding.camera.fov === 70, null, { timeout: 8000 }).catch(() => {});
  const back = await ev(() => ({ fov: window.reteBuilding.camera.fov, open: window.reteBuilding.contextMenu.isOpen() }));
  check(fov0 === 70 && zoomed.fov < 31 && zoomed.fov >= 28 && zoomed.sens < 0.5, "a held right button narrows the field of view (70 -> " + zoomed.fov.toFixed(1) + ") and slows the mouse (" + zoomed.sens.toFixed(2) + ")");
  check(back.fov === 70 && !back.open && !zoomed.open, "the release restores the field of view exactly and opens no menu: " + JSON.stringify(back));
  await page.mouse.down({ button: "right" }); await page.waitForTimeout(40); await page.mouse.up({ button: "right" }); await page.waitForTimeout(400);
  check(await ev(() => window.reteBuilding.contextMenu.isOpen()), "with a tool, a short right click still opens the context menu");
  await ev(() => window.reteBuilding.contextMenu.close());
  await ev(() => window.reteBuilding.tools.select("hand"));

  // ---- the instruments, in a fixed place: the hall, facing its north wall
  await ev(() => window.reteBuilding.walk.captureMouse());
  await page.waitForFunction(() => window.reteBuilding.walk.state.locked, null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(500);
  const fx = await ev(async () => {
    const a = window.reteBuilding, S = a.tools.samples;
    await S.ensureThermal(); await a.loadEnergy().catch(() => null);
    const hall = a.systems.rooms.find((r) => r.label === "Flur"), th = a.systems.thermal;
    a.walk.captureMouse(); a.walk.teleport(5, 5, { yaw: 0, pitch: 0, storey: 0 });
    return { hall: hall.guid, poly: hall.polygon, surfaces: th.surfaces.filter((s) => s.room === hall.guid).map((s) => ({ id: s.id, kind: s.kind, boundary: s.boundary, other: s.otherRoom, n: s.normal, p0: s.polygon[0], U: s.uValue })) };
  });
  await page.waitForTimeout(700);
  await ev(() => { const w = window.reteBuilding.walk.state, r = window.reteBuilding.renderer.domElement.getBoundingClientRect(); if (!w.locked) { w.free = true; w.ptr = [r.left + r.width / 2, r.top + r.height / 2]; } });   // where the pointer lock is refused the cursor is at the centre
  // laser distance: eye to the north wall plane (the hall's north edge), within 2 cm
  const yN = Math.max(...fx.poly.map((p) => p[1])), xE = Math.max(...fx.poly.map((p) => p[0])), yS = Math.min(...fx.poly.map((p) => p[1]));
  const laser = await ev(() => { const a = window.reteBuilding, e = a.camera.position, T0 = a.tools.selected(); const r = a.tools.sample("laser"); return { r: r.value, eye: e.z, w: { yaw: a.walk.state.yaw, pitch: a.walk.state.pitch, free: a.walk.state.free, locked: a.walk.state.locked, ptr: a.walk.state.ptr, x: a.walk.state.x, y: a.walk.state.y, fov: a.camera.fov, tool: T0 } }; });
  check(near(laser.r, yN - 5, 0.02), `laser distance to the north wall: ${laser.r} vs ${(yN - 5).toFixed(3)} ${JSON.stringify(laser.w)}`);
  // IR thermometer: the north wall's inside face from the thermal model's own numbers
  const ir = await ev(({ hall, surfaces }) => {
    const a = window.reteBuilding, sv = (v, t) => a.statevars.getValue(v, t), w = a.weather && a.weather.active() ? a.weather.now() : null;
    const r = a.tools.sample("ir"), s = r.surface && surfaces.find((x) => x.id === r.surface.id);
    if (!s) return { err: "no surface in the reading", r: { status: r.status, lines: r.lines } };
    const Tin = sv("room-air-temperature", hall), To = s.boundary === "outside" ? w.T : s.boundary === "room" ? sv("room-air-temperature", s.other) : s.boundary === "unheated" ? (Tin + w.T) / 2 : null;
    const rsi = { wall: 0.13, door: 0.13, window: 0.13, floor: 0.17, ceiling: 0.1, roof: 0.1 }[s.kind] ?? 0.13;
    return { got: r.value, want: To == null ? null : Tin - rsi * s.U * (Tin - To), boundary: s.boundary, name: r.status, tag: r.tag, id: s.id };
  }, fx);
  check(!ir.err && ir.want != null && near(ir.got, ir.want, 0.02), "infrared thermometer on the north wall equals the surface formula of the thermal model: " + JSON.stringify(ir));
  // air quality: the room's state variables
  const air = await ev(({ hall }) => {
    const a = window.reteBuilding, sv = (v) => a.statevars.getValue(v, hall), r = a.tools.sample("air");
    return { r: [r.temp, r.rh, r.co2], want: [sv("room-air-temperature"), sv("room-relative-humidity"), sv("room-co2")], status: r.status, rows: r.rows.length, lvl: r.rows.map((x) => x[2] && x[2].label) };
  }, fx);
  check(air.r.every((v, i) => near(v, air.want[i], 1e-9)) && air.rows === 3 && air.lvl.every(Boolean), "air quality equals the state variables of the room, with level words: " + JSON.stringify(air));
  // laser: length (two points), area (three), through the page's own use()
  const lz = await ev(({ }) => {
    const a = window.reteBuilding, T = a.tools; T.select("laser"); T.laserMode("length");
    const eye = a.camera.position.toArray(), n0 = T.measurements().length;
    const p1 = T.use({ dir: [0, 1, 0] }), p2 = T.use({ dir: [1, 0, 0] });
    const len = T.measurements().slice(n0);
    T.laserMode("area");
    const q = [T.use({ dir: [0, 1, 0] }), T.use({ dir: [1, 0, 0] }), T.use({ dir: [0, -1, 0] })];
    return { len, partial: p1 && p1.partial, area: T.measurements().slice(-1)[0], eye, q: q.map((x) => !!x) };
  }, {});
  const w1 = Math.hypot(xE - 5, yN - 5);
  check(lz.partial && lz.len.length === 1 && near(lz.len[0].value, w1, 0.03), `laser length: two points give the distance between them (${lz.len[0] && lz.len[0].value} vs ${w1.toFixed(3)})`);
  check(lz.area && lz.area.unit === "m²" && lz.area.extra && near(lz.area.value, lz.area.extra.w * lz.area.extra.h, 1e-6) && near(lz.area.extra.w, w1, 0.03), "laser area: three points make a rectangle of two edges: " + JSON.stringify(lz.area && lz.area.extra));
  await ev(() => window.reteBuilding.tools.laserMode("length"));
  // multimeter: a live socket, then its breaker tripped
  const mm = await ev(() => {
    const a = window.reteBuilding, T = a.tools, id = "sock-flur-1", p = a.svc.data.nodes.find((n) => n.id === id).p;
    a.walk.teleport(3, 5, { yaw: 0, pitch: 0 });
    const o = { origin: [3, 5, 1.0], point: p }, live = T.sample("multi", { point: p, origin: [3, 5, 1.0] });
    const tr = a.svc.trace(id), br = tr.path.map((x) => a.svc.things.get(x)).find((t) => t.d.type === "breaker" && !(t.d.props && t.d.props.main));
    a.svc.setState(br.id, "off");
    const dead = T.sample("multi", { point: p, origin: [3, 5, 1.0] });
    a.svc.setState(br.id, "on");
    void o;
    return { liveV: live.value, deadV: dead.value, why: dead.why, br: br.id, brLabel: br.d.label, deadBr: dead.breaker, target: live.target && live.target.id, screen: T.screenFor("multi", { point: p, origin: [3, 5, 1.0] }).text };
  });
  check(mm.liveV === 230 && mm.target === "sock-flur-1", "multimeter: 230 V on a live socket: " + JSON.stringify(mm));
  check(mm.deadV === 0 && mm.deadBr === mm.br && /off|breaker|Breaker|C\d/i.test(mm.why || "") && (mm.why || "").length > 3, "multimeter: 0 V after the breaker trips, with the breaker named: " + JSON.stringify({ v: mm.deadV, why: mm.why, br: mm.br }));
  // wall scanner: the runs within its radius against a brute-force distance test on the run polylines
  const brute = (a) => a.svc.runs.filter((th) => { const pts = th.d.path; let m = 1e9; const p = a.__sp; for (let i = 0; i + 1 < pts.length; i++) { const A = pts[i], B = pts[i + 1], ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], l2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2; let t = l2 ? ((p[0] - A[0]) * ab[0] + (p[1] - A[1]) * ab[1] + (p[2] - A[2]) * ab[2]) / l2 : 0; t = Math.max(0, Math.min(1, t)); m = Math.min(m, Math.hypot(p[0] - A[0] - ab[0] * t, p[1] - A[1] - ab[1] * t, p[2] - A[2] - ab[2] * t)); } return m <= 0.45; }).map((t) => t.id).sort();
  const scanFn = `(${brute.toString()})(window.reteBuilding)`;
  const sc1 = await ev((fnSrc) => {
    const a = window.reteBuilding, T = a.tools; T.select("scan"); a.walk.teleport(3.0, 5.1, { yaw: 0, pitch: -0.35 });
    const r = T.sample("scan"); a.__sp = r.scan.point;
    const want = eval(fnSrc);
    return { got: r.scan.runs.map((x) => x.id).sort(), want, n: r.scan.runs.length, screen: T.screenFor("scan").text, live: r.live };
  }, scanFn);
  check(sc1.n > 0 && JSON.stringify(sc1.got) === JSON.stringify(sc1.want), `wall scanner on the hall wall lists exactly the runs within its radius (${sc1.got.length}): ${JSON.stringify(sc1.got)} vs ${JSON.stringify(sc1.want)}`);
  await page.waitForTimeout(800);
  const gh = await ev(() => window.reteBuilding.tools.ghost());
  check(gh.count > 0 && gh.ring, "wall scanner: the ghost of the hidden runs is drawn in the world: " + JSON.stringify(gh));
  const sc2 = await ev((fnSrc) => {
    const a = window.reteBuilding, T = a.tools, bad = a.systems.rooms.find((r) => r.label === "Bad");
    const pipe = a.svc.runs.find((th) => /water/.test(th.system) && th.d.path.some((p) => p[0] >= Math.min(...bad.polygon.map((q) => q[0])) && p[0] <= Math.max(...bad.polygon.map((q) => q[0])) && p[1] >= Math.min(...bad.polygon.map((q) => q[1])) && p[1] <= Math.max(...bad.polygon.map((q) => q[1])) && p[2] > 0.3 && p[2] < 1.8));
    if (!pipe) return { err: "no water run in the bathroom" };
    const P = pipe.d.path.find((p) => p[2] > 0.3 && p[2] < 1.8 && p[0] >= Math.min(...bad.polygon.map((q) => q[0])) && p[0] <= Math.max(...bad.polygon.map((q) => q[0])) && p[1] >= Math.min(...bad.polygon.map((q) => q[1])) && p[1] <= Math.max(...bad.polygon.map((q) => q[1])));
    const cx = bad.polygon.reduce((s, q) => s + q[0], 0) / bad.polygon.length, cy = bad.polygon.reduce((s, q) => s + q[1], 0) / bad.polygon.length;
    const dir = [P[0] - cx, P[1] - cy, 0], l = Math.hypot(dir[0], dir[1]), o = [P[0] - (dir[0] / l) * 0.9, P[1] - (dir[1] / l) * 0.9, P[2]];
    const r = T.sample("scan", { origin: o, dir: [dir[0] / l, dir[1] / l, 0] }); a.__sp = r.scan.point;
    const want = eval(fnSrc);
    return { pipe: pipe.id, got: r.scan.runs.map((x) => x.id).sort(), want, kinds: r.scan.runs.map((x) => x.system), hit: r.status };
  }, scanFn);
  check(!sc2.err && sc2.want.length > 0 && JSON.stringify(sc2.got) === JSON.stringify(sc2.want), "wall scanner on the bathroom wall equals the brute-force list: " + JSON.stringify(sc2));
  check(!sc2.err && sc2.kinds.some((k) => /water/.test(k)), "the bathroom scan shows water pipes: " + JSON.stringify(sc2.kinds));
  // lux: night < dusk < noon outdoors, a lamp on > off indoors
  const lux = await ev(async () => {
    const a = window.reteBuilding, T = a.tools, o = { origin: [-3, 5, 1.2], dir: [0, 0, 1] }, at = (h) => { a.sun.set({ time: h }); return T.sample("lux", o).value; };
    const out = { night: at(0.5), noon: at(12.25) }; let dusk = null;
    for (let h = 14; h <= 18; h += 0.1) { a.sun.set({ time: h }); const e = a.sun.get().elevation; if (e > 1 && e < 4) { dusk = { h, e, v: T.sample("lux", o).value }; break; } }
    out.dusk = dusk;
    a.sun.set({ time: 0.5 });
    const inO = { origin: [2, 5, 1.0], dir: [0, 0, 1] }, id = "light-flur-1";
    a.setInteriorLights(false); const l0 = T.sample("lux", inO).value; a.svc.setState(id, "on"); a.svc.recompute && a.svc.recompute(); const lit = a.svc.things.get(id).lit; const l1 = T.sample("lux", inO).value; a.svc.setState(id, "off");
    return { ...out, lampOff: l0, lampOn: l1, lit, tag: T.sample("lux", o).tag };
  });
  check(lux.dusk && lux.night < lux.dusk.v && lux.dusk.v < lux.noon, "lux outdoors: night < dusk < noon: " + JSON.stringify(lux));
  check(lux.lit && lux.lampOn > lux.lampOff + 1 && lux.tag === "estimated", "lux indoors: lamp on > off, labelled estimated: " + JSON.stringify(lux));
  await ev(() => window.reteBuilding.sun.set({ time: 12.25 }));
  // geiger: labelled simulated, the mean inside the stated band
  const gg = await ev(() => {
    const a = window.reteBuilding, T = a.tools, mean = (o) => { let s = 0; const n = 400; for (let i = 0; i < n; i++) s += T.sample("geiger", o).value; return s / n; };
    const out = mean({ origin: [-3, 5, 1.65] }), ind = mean({ origin: [2, 5, 1.65] }), r = T.sample("geiger", { origin: [2, 5, 1.65] });
    return { out, ind, tag: r.tag, note: r.note, status: r.status, screen: T.screenFor("geiger", { origin: [2, 5, 1.65] }).text, desc: T.list().find((x) => x.id === "geiger").description };
  });
  check(gg.out >= 0.08 && gg.out <= 0.12, "geiger outdoors: mean " + gg.out.toFixed(3) + " within 0.08-0.12 uSv/h");
  check(gg.ind >= 0.1 && gg.ind <= 0.17 && gg.ind > gg.out, "geiger on the ground floor: mean " + gg.ind.toFixed(3) + " above outdoors, within 0.10-0.17");
  check(gg.tag === "simulated" && /imulated/.test(gg.note) && gg.screen.some((s) => /SIMULATED/i.test(s)) && /SIMULATED/.test(gg.desc), "geiger is labelled simulated on its screen, note and description: " + JSON.stringify({ tag: gg.tag, screen: gg.screen }));
  const hook = await ev(() => { const T = window.reteBuilding.tools; T.setRadiationModel(() => 0.5); const v = T.samples.expectedDose(window.reteBuilding.camera.position).dose; T.setRadiationModel(null); return v; });
  check(hook === 0.5, "setRadiationModel replaces the dose rate: " + hook);
  // IR thermometer on a device that is warm while it runs: the lit stove reads its stated typical value (the one the thermal camera paints), the stove that is out reads the room air
  const irStove = await ev(async () => {
    const a = window.reteBuilding, n = a.systems.nodes.find((x) => x.type === "wood-stove"), o = [n.p[0], n.p[1] + 1.6, 1.65], d = [0, -1.6, n.p[2] - 1.65], k = Math.hypot(...d), was = a.getState(n.id);
    const read = () => { const r = a.tools.sample("ir", { origin: o, dir: d.map((v) => v / k) }); return { v: r.value, id: r.target && r.target.id, tag: r.tag, line: (r.lines || [])[0] }; };
    a.setState(n.id, "out"); await new Promise((r) => setTimeout(r, 400)); const out = read();
    a.setState(n.id, "lit"); await new Promise((r) => setTimeout(r, 400)); const lit = read();
    a.setState(n.id, was); await new Promise((r) => setTimeout(r, 300));
    return { id: n.id, out, lit, air: a.statevars.getValue("room-air-temperature", n.room) };
  });
  check(/^stove(-door)?$/.test(irStove.out.id) && irStove.lit.id === irStove.out.id && irStove.lit.v === 180 && irStove.lit.tag === "estimated" && /[Tt]ypical/.test(irStove.lit.line || "") && irStove.out.v < 40 && irStove.out.tag === "estimated",
    "IR thermometer on the stove (its body or its glass door, whichever the ray meets): 180 C (a typical value, labelled) when lit, the room air when out: " + JSON.stringify(irStove));
  // flashlight: its light is in the scene from the start (a light added later rebuilds every program: the first pick held the page for seconds)
  check(await ev(() => { const s = window.reteBuilding.scene.userData.flashSpot; return !!(s && s.isSpotLight && s.parent === window.reteBuilding.scene); }), "the flashlight's spot light is in the scene before it is first used");
  const fl = await ev(async () => {
    const T = window.reteBuilding.tools; T.select("flash"); const a0 = T.flashOn();
    T.use(); const a1 = T.flashOn(); await new Promise((r) => setTimeout(r, 500)); const i1 = T.spot().intensity; T.use(); await new Promise((r) => setTimeout(r, 400));
    return { a0, a1, i1, off: T.flashOn(), i2: T.spot().intensity };
  });
  check(!fl.a0 && fl.a1 && fl.i1 > 0 && !fl.off && fl.i2 === 0, "flashlight: a click toggles a real spot light: " + JSON.stringify(fl));

  // ---- the screen follows the value; the measurements are logged, listed and marked; the markers clear
  const scr = await ev(async () => {
    const a = window.reteBuilding, T = a.tools; T.select("laser"); T.laserMode("continuous"); a.walk.teleport(5, 5, { yaw: 0, pitch: 0 }); await new Promise((r) => setTimeout(r, 700));
    const s0 = T.screen(), r0 = T.redraws(); a.walk.teleport(5, 4.4, { yaw: 0, pitch: 0 }); await new Promise((r) => setTimeout(r, 900));
    const s1 = T.screen(), r1 = T.redraws();
    const n0 = T.measurements().length, m = T.use(), n1 = T.measurements().length;
    const log = a.logs.entries().filter((e) => e.source === "tool").slice(-1)[0];
    a.tools.panel(true);
    const rows = document.querySelectorAll("#toolPanel tbody tr").length;
    const marks = T.markers().length; T.clearMarkers(); const marks2 = T.markers().length; T.panel(false);
    return { s0: s0 && s0.text, s1: s1 && s1.text, redraws: [r0, r1], added: n1 - n0, m: m && { text: m.text, where: m.where, room: m.room }, log: log && log.message, rows, total: T.measurements().length, marks, marks2 };
  });
  check(scr.s0 && scr.s1 && scr.s0[1] !== scr.s1[1] && scr.redraws[1] > scr.redraws[0], "the screen texture is painted again when the value changes: " + JSON.stringify([scr.s0, scr.s1, scr.redraws]));
  check(scr.added === 1 && scr.m && scr.m.text && /m/.test(scr.m.text), "a click takes a measurement: " + JSON.stringify(scr.m));
  check(scr.log && /Laser/.test(scr.log) && scr.log.includes(scr.m.text), "the measurement is in the log: " + scr.log);
  check(scr.rows === scr.total && scr.total > 0, `the Measurements list shows every measurement (${scr.rows} of ${scr.total})`);
  check(scr.marks > 0 && scr.marks2 === 0, `markers are left in the world and clear (${scr.marks} -> ${scr.marks2})`);

  // ---- the pointers follow the aim: the laser beam and dot, the IR dot, the scanner disc end on the point under the crosshair (the cursor when the mouse is free)
  // at three poses, without any click; the beam leaves the lens (near the camera) and the distance shown is the length of the beam
  const follow = await ev(async () => {
    const a = window.reteBuilding, T = a.tools, S = T.samples, w = a.walk.state, V = a.camera.position.constructor, rr = a.renderer.domElement.getBoundingClientRect();
    const frames = async (n) => { const f = a.frameCount; for (let i = 0; i < 400 && a.frameCount < f + n; i++) { a.requestRender(); await new Promise((r) => setTimeout(r, 40)); } };
    const cen = w.free && w.ptr ? w.ptr : [rr.left + rr.width / 2, rr.top + rr.height / 2];
    const ndc = { x: ((cen[0] - rr.left) / rr.width) * 2 - 1, y: -(((cen[1] - rr.top) / rr.height) * 2 - 1) };
    const poses = [[5, 5, 0, 0], [3, 5.1, 0.8, -0.1], [4, 4.4, 3.0, 0.1]], out = [];
    for (const [tool, mode] of [["laser", "length"], ["laser", "continuous"], ["laser", "area"], ["laser", "height"], ["ir"], ["scan"], ["level"]]) {
      T.select(tool); if (mode) T.laserMode(mode);
      for (const [x, y, yaw, pitch] of poses) {
        a.walk.teleport(x, y, { yaw, pitch, storey: 0 }); await frames(3);
        const p = T.pointer(), c = a.camera; c.updateMatrixWorld(true);
        const r = S.ray({ ndc }), hit = S.cast(r.origin, r.dir, 80);
        const end = tool === "laser" ? (p.beam && p.beam[1]) : tool === "scan" ? p.ring : p.dot;
        const rec = { tool, mode, pose: [x, y, yaw], hasEnd: !!end, hit: !!hit };
        if (end && hit) {
          const e = new V(...end), sp = e.clone().project(c), px = [rr.left + (sp.x + 1) / 2 * rr.width, rr.top + (1 - sp.y) / 2 * rr.height];
          rec.errM = e.distanceTo(hit.point) - (tool === "scan" ? 0.01 : 0); rec.errPx = Math.hypot(px[0] - cen[0], px[1] - cen[1]);
          if (tool === "laser") { rec.lens = new V(...p.beam[0]).distanceTo(c.position); rec.len = e.distanceTo(c.position); rec.value = T.sample("laser", { ndc }).value; rec.dot = p.dot && new V(...p.dot).distanceTo(hit.point); }
        }
        out.push(rec);
      }
    }
    return out;
  });
  for (const f of follow) {
    check(f.hasEnd && f.hit && Math.abs(f.errM) <= 0.01 + (f.tool === "scan" ? 0.011 : 0), `${f.tool}${f.mode ? "/" + f.mode : ""} at ${JSON.stringify(f.pose)}: the pointer ends on the aim ray's hit within 1 cm: ${JSON.stringify(f)}`);
    check(f.errPx != null && f.errPx <= (f.tool === "scan" ? 6 : 2), `${f.tool}${f.mode ? "/" + f.mode : ""} at ${JSON.stringify(f.pose)}: its screen position is within 2 px of the crosshair (6 for the scanner disc, which floats 1 cm off the wall): ${f.errPx}`);
    if (f.tool === "laser") check(f.lens < 0.6 && f.lens > 0.1 && Math.abs(f.len - f.value) < 0.01 && (f.dot == null || f.dot < 0.01), `laser beam leaves the lens near the eye and its length is the displayed distance: ${JSON.stringify(f)}`);
  }
  const lz3 = follow.filter((f) => f.tool === "laser" && f.mode === "continuous").map((f) => f.value);
  check(new Set(lz3.map((v) => v && v.toFixed(2))).size >= 2, "the displayed distance changes with the pose: " + lz3.join(", "));
  await ev(() => { const a = window.reteBuilding; a.tools.select("hand"); a.walk.teleport(5, 5, { yaw: 0, pitch: 0, storey: 0 }); });

  // ---- instruments stuck on a surface keep measuring where they are
  const angleDeg = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180 / Math.PI;
  const pl = await ev(async () => {
    const a = window.reteBuilding, T = a.tools, S = T.samples, SV = a.statevars, V = a.camera.position.constructor, out = {};
    const wait = async (f, ms = 8000) => { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (f()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };
    const room = (re) => a.systems.rooms.find((r) => re.test(r.label)), mid = (r) => [r.polygon.reduce((s, q) => s + q[0], 0) / r.polygon.length, r.polygon.reduce((s, q) => s + q[1], 0) / r.polygon.length];
    const wallAt = (r, dir) => { const [cx, cy] = mid(r), h = S.cast(new V(cx, cy, 1.4), new V(...dir), 12); return h ? { point: h.point.toArray(), normal: h.normal.toArray(), guid: h.guid } : null; };
    T.clearPlaced(); S.resetSolid();
    const kit = room(/Kü/), wohn = room(/Wohn/), alarmEv = [];
    a.on("tool", (e) => { if (e && e.alarm) alarmEv.push(e); });
    const kw = wallAt(kit, [0, 1, 0]) || wallAt(kit, [1, 0, 0]), ww = wallAt(wohn, [0, -1, 0]) || wallAt(wohn, [-1, 0, 0]);
    out.kw = kw; out.ww = ww;
    const p1 = T.place("air", { point: kw.point, normal: kw.normal });
    out.p1 = p1; out.p1up = p1.up;
    const sv = (v, g) => SV.getValue(v, g), eye = new V(...p1.point).addScaledVector(new V(...p1.normal), 0.02);
    const hand = T.sample("air", { origin: eye.toArray() });
    out.eq = { placed: [p1.reading.temp, p1.reading.rh, p1.reading.co2], room: [sv("room-air-temperature", kit.guid), sv("room-relative-humidity", kit.guid), sv("room-co2", kit.guid)], hand: [hand.temp, hand.rh, hand.co2] };
    const h0 = T.placed()[0].history, s0 = T.placed()[0].screen.join("|"), r0 = T.placed()[0].redraws;
    SV.setValue("room-air-temperature", kit.guid, 24.5);
    out.upd = await wait(() => T.placed()[0].reading.temp > 24.4);
    const p1b = T.placed()[0];
    out.hist = [h0, p1b.history, T.placedHistory(p1.id).length]; out.screenChanged = s0 !== p1b.screen.join("|") && p1b.redraws > r0;
    SV.unpin && SV.unpin("room-air-temperature", kit.guid);
    const p2 = T.place("air", { point: ww.point, normal: ww.normal }); out.p2 = { room: p2.room, temp: p2.reading.temp, want: sv("room-air-temperature", wohn.guid), name: p2.name, name1: T.placed()[0].name };
    // outside: the west face of the house from the garden
    const ho = S.cast(new V(-4, 9.2, 1.4), new V(1, 0, 0), 20);   // a plain piece of the wall north of the Buero window (y 5.5 was the front door: open after the walk, the ray reached the hall) out.ho = ho && { point: ho.point.toArray(), normal: ho.normal.toArray() };
    if (ho) { const po = T.place("air", { point: ho.point.toArray(), normal: ho.normal.toArray() }); out.outside = { status: po.reading.status, temp: po.reading.temp, want: S.outdoor() && S.outdoor().T, co2: po.reading.co2, tag: po.reading.tag }; }
    // the multimeter only on electrical things; a socket reads 230 V and 0 V with its breaker tripped
    a.walk.teleport(3, 5, { yaw: 0, pitch: 0, storey: 0 }); await new Promise((r) => setTimeout(r, 300));
    const sock = a.svc.data.nodes.find((n) => n.id === "sock-flur-1");
    let multiBad = null; try { T.place("multi", { point: kw.point, normal: kw.normal }); } catch (e) { multiBad = String(e.message); }
    out.multiBad = multiBad;
    try {
      const pm = T.place("multi", { point: sock.p }); const br = a.svc.trace("sock-flur-1").path.map((x) => a.svc.things.get(x)).find((q) => q.d.type === "breaker" && !(q.d.props && q.d.props.main));
      out.multi = { v: pm.reading.value, id: pm.id }; a.svc.setState(br.id, "off"); await wait(() => T.placedReading(pm.id).reading.value === 0); const dead = T.placedReading(pm.id); out.multi.dead = dead.reading.value; out.multi.why = (dead.reading.why || "") + "|" + dead.screen.join(" "); a.svc.setState(br.id, "on");
    } catch (e) { out.multiErr = String(e.message); }
    try { T.place("scan", { point: kw.point, normal: kw.normal }); } catch (e) { out.scanBad = String(e.message); }
    // lux by a wall: more at noon than at dusk
    const pu = T.place("lux", { point: kw.point.map((v, i) => v + (i === 2 ? 0 : 0)), normal: kw.normal, up: [0, 0, 1] }).id;
    a.sun.set({ time: 12.25 }); await wait(() => T.placedReading(pu).reading.value > 0); const noon = T.placedReading(pu).reading.value;
    let dusk = null; for (let h = 14; h <= 18; h += 0.1) { a.sun.set({ time: h }); const e = a.sun.get().elevation; if (e > 1 && e < 4) { await new Promise((r) => setTimeout(r, 120)); dusk = T.placedReading(pu).reading.value; break; } }
    out.lux = { noon, dusk, tag: T.placedReading(pu).reading.tag }; a.sun.set({ time: 12.25 });
    // pickable and its menu
    out.pick = { registered: !![...a.pickables.values()].find((v) => v.id === p1.id), menu: a.contextMenu.itemsFor(p1.id).map((x) => x.id), search: null };
    // alarm: once per crossing
    const base = alarmEv.length; SV.setValue("room-co2", kit.guid, 1500); await wait(() => alarmEv.length > base); SV.setValue("room-co2", kit.guid, 1600); await new Promise((r) => setTimeout(r, 400));
    out.alarm = { n: alarmEv.length - base, text: T.placed()[0].alarm, screen: T.placed()[0].screen.join("|") }; SV.unpin && SV.unpin("room-co2", kit.guid); SV.setValue("room-co2", kit.guid, 500);
    await wait(() => !T.placed()[0].alarm); out.alarm.cleared = !T.placed()[0].alarm; SV.unpin && SV.unpin("room-co2", kit.guid);
    // a door: stuck on the leaf, it moves with it
    const dr = a.systems.openings.find((o) => /Innentuer/.test(o.label) && o.guid);
    a.setState(dr.guid, "closed"); a.settleStates && a.settleStates();
    let pd = null; try { pd = T.place("geiger", { element: dr.guid }); } catch (e) { out.doorErr = String(e.message); }
    if (pd) { const x0 = pd.point.slice(); a.setState(dr.guid, "open"); a.settleStates && a.settleStates(); await new Promise((r) => setTimeout(r, 300)); const q = T.placed().find((x) => x.id === pd.id); out.door = { moved: Math.hypot(...q.point.map((v, i) => v - x0[i])), leaf: q.parentLeaf }; a.setState(dr.guid, "closed"); a.settleStates && a.settleStates(); }
    // hiding the wall hides it
    const w1 = T.placed()[0], eg = w1.element;
    if (eg) { a.hideElement(eg); await new Promise((r) => setTimeout(r, 100)); out.hide = { hidden: T.placed()[0].visible }; a.showElement(eg); await new Promise((r) => setTimeout(r, 100)); out.hide.shown = T.placed()[0].visible; }
    // names: Air quality meter, Küche (numbered when several)
    out.names = T.placed().map((x) => x.name);
    return out;
  });
  const pl1 = pl.p1 || {};
  check(pl.kw && pl.ww, "the kitchen and the living room have walls to aim at: " + JSON.stringify([pl.kw, pl.ww]));
  check(pl.kw && angleDeg(pl1.normal, pl.kw.normal) < 2 && Math.abs(pl1.up[2]) > 0.99 && Math.hypot(...pl1.point.map((v, i) => v - pl.kw.point[i])) < 0.01, "the air meter sits on the kitchen wall at the hit point, its back on the wall (normal within 2 degrees), upright: " + JSON.stringify([pl1.normal, pl.kw && pl.kw.normal, pl1.up, pl1.point, pl.kw && pl.kw.point]));
  check(pl.eq && pl.eq.placed.every((v, i) => near(v, pl.eq.room[i], 1e-9)) && pl.eq.placed.every((v, i) => near(v, pl.eq.hand[i], 1e-9)), "the placed meter reads the room's state variables and the same as the hand at that spot: " + JSON.stringify(pl.eq));
  check(pl.upd && pl.screenChanged && pl.hist[1] > pl.hist[0], "changing the room temperature updates its screen text and adds a history point: " + JSON.stringify([pl.upd, pl.screenChanged, pl.hist]));
  check(pl.p2 && pl.p2.room !== pl1.room && near(pl.p2.temp, pl.p2.want, 1e-9), "a second one in another room reads that room: " + JSON.stringify(pl.p2));
  check(pl.outside && pl.outside.status === "Outside" && near(pl.outside.temp, pl.outside.want, 1e-9) && pl.outside.co2 === 420, "one placed outside reads the weather: " + JSON.stringify(pl.outside));
  check(pl.multi && pl.multi.v === 230 && pl.multi.dead === 0 && /./.test(pl.multi.why || "") && pl.multiBad && /electrical/.test(pl.multiBad), "a multimeter on a socket reads 230 V, 0 V with the breaker tripped and the reason; on a wall it is refused with an explanation: " + JSON.stringify([pl.multi, pl.multiBad, pl.multiErr]));
  check(pl.scanBad && /scanner/.test(pl.scanBad), "the wall scanner cannot be placed, and says why: " + pl.scanBad);
  check(pl.lux && pl.lux.dusk != null && pl.lux.noon > pl.lux.dusk && pl.lux.tag === "estimated", "a placed lux meter reads more at noon than at dusk, labelled estimated: " + JSON.stringify(pl.lux));
  check(pl.pick.registered && pl.pick.menu.includes("pickup"), "it is pickable and its context menu offers Pick up: " + JSON.stringify(pl.pick));
  check(pl.alarm && pl.alarm.n === 1 && /CO/.test(pl.alarm.text) && /CO₂ above/.test(pl.alarm.screen) && pl.alarm.cleared, "the CO2 alarm fires once on the crossing, shows on the screen and clears: " + JSON.stringify(pl.alarm));
  check(pl.door && pl.door.leaf && pl.door.moved > 0.05, "stuck on a door leaf it moves with the leaf when the door opens: " + JSON.stringify([pl.door, pl.doorErr]));
  check(pl.hide && pl.hide.hidden === false && pl.hide.shown === true, "hiding its wall hides it: " + JSON.stringify(pl.hide));
  check(pl.names[0] === "Air quality meter, Küche" || /^Air quality meter, K/.test(pl.names[0]), "the name is the instrument and the room: " + JSON.stringify(pl.names));
  // reload: restored with the same pose and name
  const before = await ev(() => { const T = window.reteBuilding.tools; T.renamePlaced(T.placed()[0].id, "Küche CO2"); return T.placed().map((x) => ({ name: x.name, point: x.point, normal: x.normal, tool: x.tool })); });
  await page.waitForFunction(() => { try { return JSON.parse(localStorage.getItem("reteBuilding.placed") || "[]").length > 0; } catch { return false; } }, null, { timeout: 5000 });
  await page.waitForTimeout(300);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  const after = await ev(async () => { const a = window.reteBuilding; await a.loadWalk(); await new Promise((r) => { const t0 = performance.now(); const f = () => (a.tools && a.tools.placed().length) || performance.now() - t0 > 8000 ? r() : setTimeout(f, 100); f(); }); return a.tools.placed().map((x) => ({ name: x.name, point: x.point, normal: x.normal, tool: x.tool })); });
  check(after.length === before.length && before.every((b) => after.some((x) => x.name === b.name && x.tool === b.tool && Math.hypot(...x.point.map((v, i) => v - b.point[i])) < 0.02 && angleDeg(x.normal, b.normal) < 1)), "a reload restores the placed instruments with the same pose and name: " + JSON.stringify([before.length, after.length, after.map((x) => x.name)]));
  // idle in orbit with placed meters: nothing renders
  const idleP = await ev(async () => {
    const a = window.reteBuilding; await a.walk.leave(); await new Promise((r) => setTimeout(r, 1500)); a.scenery && a.scenery.set({ animate: false });
    await new Promise((r) => setTimeout(r, 800)); const f0 = a.frameCount; await new Promise((r) => setTimeout(r, 2000)); return { n: a.tools.placed().length, frames: a.frameCount - f0 };
  });
  check(idleP.n >= 3 && idleP.frames <= 1, "idle in orbit with placed meters renders nothing: " + JSON.stringify(idleP));
  // pick up removes them and frees the storage; the cap
  const cap = await ev(async () => {
    const a = window.reteBuilding, T = a.tools, S = T.samples, V = a.camera.position.constructor; let msg = null, n0 = T.placed().length;
    const ids = T.placed().map((x) => x.id); for (const id of ids) T.pickUp(id);
    await new Promise((r) => setTimeout(r, 3000)); const left = T.placed().length;   // the shrink of a picked-up instrument needs two frames: slow under software GL
    let made = 0; const kit = a.systems.rooms.find((r) => /Schlaf/.test(r.label)), xs = kit.polygon.map((q) => q[0]), ys = kit.polygon.map((q) => q[1]);
    for (let i = 0; made < 25 && i < 400; i++) { const x = Math.min(...xs) + 0.3 + (i % 8) * 0.3, y = Math.min(...ys) + 0.3 + Math.floor(i / 8) * 0.3; const h = S.cast(new V(x, y, 1.0), new V(0, 0, -1), 3); if (!h) continue; try { T.place("air", { point: h.point.toArray(), normal: [0, 0, 1] }); made++; } catch (e) { msg = String(e.message); if (/Too many/.test(msg)) break; } }
    const full = T.placed().length; T.clearPlaced(); await new Promise((r) => setTimeout(r, 300));
    return { n0, left, full, msg, after: T.placed().length, cap: T.placedCap() };
  });
  check(cap.left === 0 && cap.full === cap.cap && cap.msg && /Too many/.test(cap.msg), "pick up removes them; the 25th is refused with a clear message: " + JSON.stringify(cap));
  await page.waitForFunction(() => !localStorage.getItem("reteBuilding.placed"), null, { timeout: 5000 }).catch(() => {});
  check(await ev(() => !localStorage.getItem("reteBuilding.placed")), "picking up frees the storage");

  await ev(async () => { const a = window.reteBuilding; await a.walk.enter({ lock: false }); await a.loadWalk(); a.walk.captureMouse(); a.walk.teleport(5, 5, { yaw: 0, pitch: 0, storey: 0 }); a.scenery && a.scenery.set({ animate: false }); await new Promise((r) => setTimeout(r, 500)); });

  // ---- Tab flips the page of the hotbar with REAL key presses: pointer captured, mouse free, zoomed; focus never moves; Shift+Tab goes back; key 2 follows the page;
  // slot 1 is the hand on both pages; Tab inside the terminal input keeps its meaning
  const pageOf = () => ev(() => { const t = window.reteBuilding.tools; return { page: t.page(), ids: [...document.querySelectorAll("#toolbar .tb-slot")].filter((b) => !b.disabled).map((b) => b.title.split(" · ")[1] || "").map((s) => s.split(" — ")[0]), active: document.activeElement && (document.activeElement.id || document.activeElement.className || document.activeElement.tagName), pager: (document.querySelector("#toolbar .tb-pn") || {}).textContent, tabHint: (document.querySelector("#toolbar .tb-tab") || {}).textContent }; });
  for (const state of ["captured", "free", "zoomed"]) {
    await ev((s) => { const a = window.reteBuilding; a.tools.select("hand"); a.tools.zoom(false); if (s === "free") a.walk.freeMouse(); else a.walk.captureMouse(); if (s === "zoomed") { a.tools.select("ir"); a.tools.zoom(true); } }, state);
    if (state === "free") await ev(() => { const b = document.querySelector("#toolbar .tb-slot"); b && b.focus(); });
    await page.waitForTimeout(300);
    const p0 = await pageOf(), act0 = p0.active;
    await page.keyboard.press("Tab");
    await page.waitForFunction(() => window.reteBuilding.tools.page() === 2, null, { timeout: 5000 }).catch(() => {});
    const p1 = await pageOf();
    check(p0.page === 1 && p1.page === 2 && p1.ids.length >= 7 && /Anem|anem/.test(p1.ids[1] || "") && p1.ids.includes("Thermal camera"), `${state}: a real Tab shows the second set: ${JSON.stringify([p0.page, p1.ids])}`);
    check(p1.active === act0, `${state}: Tab did not move the focus: ${act0} -> ${p1.active}`);
    check(/2\/2/.test(p1.pager || "") && /Tab/.test(p1.tabHint || ""), `${state}: the hotbar shows the page indicator and the Tab label: ${p1.pager} ${p1.tabHint}`);
    if (state !== "zoomed") { await page.keyboard.press("2"); check(await ev(() => window.reteBuilding.tools.selected()) === "anemo", `${state}: key 2 selects the second page's first instrument`); }
    await page.keyboard.press("Shift+Tab");
    await page.waitForFunction(() => window.reteBuilding.tools.page() === 1, null, { timeout: 5000 }).catch(() => {});
    check((await pageOf()).page === 1, `${state}: Shift+Tab goes back`);
    await page.keyboard.press("Tab"); await page.waitForFunction(() => window.reteBuilding.tools.page() === 2, null, { timeout: 5000 }).catch(() => {});
    await page.keyboard.press("Tab"); await page.waitForFunction(() => window.reteBuilding.tools.page() === 1, null, { timeout: 5000 }).catch(() => {});
    check((await pageOf()).page === 1, `${state}: a second Tab comes back to the first page`);
  }
  const tm = await ev(() => { const a = window.reteBuilding; a.tools.zoom(false); a.tools.select("hand"); a.walk.freeMouse(); const i = document.querySelector(".tm input, #tmIn, .tm-in input"); if (!i) return null; i.focus(); i.value = "hel"; return { page: a.tools.page(), tag: document.activeElement === i }; });
  if (tm && tm.tag) { await page.keyboard.press("Tab"); await page.waitForTimeout(300); const after = await ev(() => ({ page: window.reteBuilding.tools.page(), inInput: document.activeElement && document.activeElement.tagName === "INPUT" })); check(after.page === tm.page && after.inInput, "Tab inside the terminal input does not flip the page: " + JSON.stringify(after)); }
  await ev(() => { document.activeElement && document.activeElement.blur && document.activeElement.blur(); window.reteBuilding.walk.captureMouse(); });

  // ---- idle: the tools ask for no frames of their own (first person already draws every frame; see walk.js's ticker)
  await ev(() => { const a = window.reteBuilding; a.tools.select("ir"); a.tools.zoom(false); });
  await page.waitForTimeout(1500);
  const idle = await ev(async () => {
    const a = window.reteBuilding, T = a.tools, s = T.state(); const f0 = a.frameCount; await new Promise((r) => setTimeout(r, 1500)); const hold = a.frameCount - f0;
    T.select("hand"); await new Promise((r) => setTimeout(r, 1200)); const g0 = a.frameCount; await new Promise((r) => setTimeout(r, 1500)); const hand = a.frameCount - g0;
    return { ticking: s.ticking, zoomK: s.zoomK, hold, hand };
  });
  check(!idle.ticking && idle.zoomK === 0 && idle.hold <= idle.hand * 1.15 + 3, "standing still with a tool the tools ask for no frames of their own: " + JSON.stringify(idle));

  // ---- flying: a double tap of Space
  await ev(async () => { const a = window.reteBuilding; if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); a.walk.state.ptr = null; a.walk.captureMouse(); a.tools.select("hand"); a.walk.teleport(5, 5, { yaw: 0, pitch: 0, storey: 0 }); await new Promise((r) => setTimeout(r, 300)); });
  const z0 = await ev(() => window.reteBuilding.walk.info().z);
  await kb.press("Space");
  await page.waitForFunction(() => window.reteBuilding.walk.info().z > 1.7, null, { timeout: 5000 }).catch(() => {});
  const jump = await ev(() => window.reteBuilding.walk.info().z);
  await page.waitForFunction(() => window.reteBuilding.walk.info().z < 1.66, null, { timeout: 6000 }).catch(() => {});
  const landed = await ev(() => ({ z: window.reteBuilding.walk.info().z, fly: window.reteBuilding.walk.isFlying() }));
  check(jump > z0 + 0.03 && landed.z <= 1.66 && !landed.fly, `a single Space still jumps and comes back down: ${z0} -> ${jump} -> ${landed.z}`);
  await page.waitForTimeout(450);
  await kb.tap2();
  await page.waitForTimeout(250);
  check(await ev(() => window.reteBuilding.walk.isFlying() && window.reteBuilding.walk.info().flying), "a double Space starts flying");
  check(await ev(() => document.querySelector("#walkUi .wk-flying") && getComputedStyle(document.querySelector("#walkUi .wk-flying")).display !== "none"), "the Flying pill is shown");
  // held until the eye has risen (the climb goes with the frames: in software GL beside other runs 700 ms held about one frame), at most 30 s
  await kb.down("Space"); await page.waitForFunction(() => window.reteBuilding.walk.info().z > 1.95, null, { timeout: 30000 }).catch(() => {}); await kb.up("Space");
  const up1 = await ev(() => window.reteBuilding.walk.info().z); await page.waitForTimeout(500); const up2 = await ev(() => window.reteBuilding.walk.info().z);
  check(up1 > 1.9 && near(up1, up2, 0.005), `holding Space raises the eye and it stays up with no key held: ${up1} -> ${up2}`);
  // held until the eye stops rising (it climbs with the frames; at least 4.5 s, at most 30 s)
  await kb.down("Space"); await page.waitForTimeout(4500);
  await page.waitForFunction(() => { const z = window.reteBuilding.walk.info().z; if (window.__upZ !== undefined && Math.abs(window.__upZ - z) < 0.002) window.__upN++; else window.__upN = 0; window.__upZ = z; return window.__upN >= 8; }, null, { polling: 250, timeout: 30000 }).catch(() => {});
  await kb.up("Space");
  const top = await ev(() => ({ z: window.reteBuilding.walk.info().z, ceiling: Math.max(...window.reteBuilding.systems.rooms.filter((r) => r.label === "Flur").map((r) => r.z1)) }));
  check(top.z < top.ceiling && top.z > 2.0, `indoors the eye stops under the ceiling slab: ${top.z} < ${top.ceiling}`);
  await kb.down("Shift"); await page.waitForFunction((z) => window.reteBuilding.walk.info().z < z - 0.4, top.z, { timeout: 20000 }).catch(() => {}); await kb.up("Shift");
  const dn = await ev(() => window.reteBuilding.walk.info().z);
  check(dn < top.z - 0.4, `Shift lowers the eye: ${top.z} -> ${dn}`);
  // outdoors the eye rises above the roof
  await ev(() => { const a = window.reteBuilding; a.walk.teleport(-2.2, 5, { yaw: 0, pitch: 0, storey: 0 }); a.walk.setFlying(true); });
  await kb.down("Space");
  await page.waitForFunction(() => window.reteBuilding.walk.info().z > window.reteBuilding.houseBox.max.z + 0.5, null, { timeout: 60000 }).catch(() => {});
  await kb.up("Space");
  const sky = await ev(() => ({ z: window.reteBuilding.walk.info().z, roof: window.reteBuilding.houseBox.max.z }));
  check(sky.z > sky.roof + 0.4, `outdoors the eye rises above the roof: ${sky.z} > ${sky.roof}`);
  // flying with WASD along the heading, not the pitch: the height does not change
  const zh = await ev(() => window.reteBuilding.walk.info().z);
  await kb.down("w"); await page.waitForTimeout(500); await kb.up("w");
  check(near(await ev(() => window.reteBuilding.walk.info().z), zh, 0.01), "W moves along the heading while flying (the height stays)");
  // over the roof a landing is a landing on the roof (walk.js: the roof is a walking surface since the roof walk), unless the chimney or a mast stands there; a tap away and down lands on the ground
  // (three of the points are on the ridge, where the two roof slabs meet: a single ray down passed between them and landed on the floor under the roof; the roof planes are fitted once and the ridge belongs to both)
  const roofLand = await ev(async () => { const a = window.reteBuilding, c = a.houseBox.getCenter(new (a.camera.position.constructor)()); let onRoof = 0, refused = 0, wrong = 0, tried = 0; for (const [dx, dy] of [[0, 0], [2, 0], [-2, 0], [0, 1.5], [0, -1.5], [3, 1], [-3, -1]]) { a.walk.setFlying(true); a.walk.state.x = c.x + dx; a.walk.state.y = c.y + dy; await new Promise((r) => setTimeout(r, 120)); tried++; a.walk.setFlying(false); if (a.walk.isFlying()) refused++; else if (a.walk.info().on === "roof") onRoof++; else wrong++; }; a.walk.setFlying(true); return { tried, onRoof, refused, wrong }; });
  check(roofLand.wrong === 0 && roofLand.onRoof >= 5 && roofLand.onRoof + roofLand.refused === roofLand.tried, "over the roof a landing lands on the roof (info().on is roof), never in the house under it; only a chimney or a mast refuses: " + JSON.stringify(roofLand));
  await ev(() => { const a = window.reteBuilding; a.walk.state.x = -2.2; a.walk.state.y = 5; });
  await kb.down("Shift");
  await page.waitForFunction(() => !window.reteBuilding.walk.isFlying(), null, { timeout: 60000 }).catch(() => {});
  await kb.up("Shift");
  await page.waitForFunction(() => window.reteBuilding.walk.info().z < 1.66, null, { timeout: 8000 }).catch(() => {});
  // the walking height outdoors is the eye height (1.65 m) over the walking surface there (step-walk.js surfaceZ: the terrain, or a porch, the deck, the paving), not over the house floor
  const land = await ev(() => ({ fly: window.reteBuilding.walk.isFlying(), z: window.reteBuilding.walk.info().z, storey: window.reteBuilding.walk.info().storey, ground: window.reteBuilding.walk.surfaceZ(-2.2, 5) }));
  check(!land.fly && near(land.z, land.ground + 1.65, 0.03) && land.storey === 0, "touching the floor while descending lands on the ground at the walking height (1.65 m over the walking surface): " + JSON.stringify(land));
  // the upper storey: a double Space in the air lands on the floor of the storey below the eye
  const up = await ev(async () => {
    const a = window.reteBuilding, rm = a.systems.rooms.find((r) => r.storey === 1);
    if (!rm) return null;
    const cx = rm.polygon.reduce((s, q) => s + q[0], 0) / rm.polygon.length, cy = rm.polygon.reduce((s, q) => s + q[1], 0) / rm.polygon.length, p = a.walk.findFree(cx, cy, 1);
    a.walk.teleport(p[0], p[1], { yaw: 0, pitch: 0, storey: 1 }); await new Promise((r) => setTimeout(r, 300));
    const z1 = a.walk.info().z; a.walk.setFlying(true); await new Promise((r) => setTimeout(r, 200));
    return { z1 };
  });
  if (up) {
    await kb.down("Space"); await page.waitForFunction((z) => window.reteBuilding.walk.info().z > z + 0.5, up.z1, { timeout: 30000 }).catch(() => {}); await kb.up("Space");   // up into the air on the upper storey, then a double tap lands
    await kb.tap2();
    await page.waitForFunction(() => !window.reteBuilding.walk.isFlying(), null, { timeout: 8000 }).catch(() => {});
    // the fall to the floor goes with the frames (1.8 s held too few of them in software GL beside other runs): until it stands, at most 30 s
    await page.waitForFunction((z) => { const i = window.reteBuilding.walk.info(); return Math.abs(i.z - z) < 0.05 || window.reteBuilding.walk.isFlying(); }, up.z1, { timeout: 30000 }).catch(() => {});
    const ls = await ev(() => ({ dbg: [window.reteBuilding.walk.active, window.reteBuilding.mode, window.reteBuilding.walk.state.free, document.activeElement && document.activeElement.tagName], fly: window.reteBuilding.walk.isFlying(), z: window.reteBuilding.walk.info().z, storey: window.reteBuilding.walk.info().storey }));
    check(!ls.fly && ls.storey === 1 && near(ls.z, up.z1, 0.05), `a double Space lands on the upper floor at the walking height: ${JSON.stringify(ls)} (start ${up.z1})`);
  } else check(false, "no room on the upper storey to test the landing");
  await ev(() => window.reteBuilding.walk.teleport(5, 5, { yaw: 0, pitch: 0, storey: 0 }));

  // ---- the layout of the hotbar at 1400, 820 and 390 px (with the walk help, the minimap, the clock and the status bar)
  const rects = () => ev(() => {
    const g = (sel) => { const e = document.querySelector(sel); if (!e) return null; const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden" || e.hidden) return null; const b = e.getBoundingClientRect(); return b.width ? [b.left, b.top, b.right, b.bottom] : null; };
    return { bar: g("#toolbar"), help: g("#walkUi .wk-help"), pill: g("#walkUi .wk-capture"), free: g("#walkUi .wk-free"), minimap: g("#minimap"), clock: g("#clock"), status: g("#statusbar"), stage: g("#stage"), stick: g("#walkUi .wk-stick"), exit: g("#walkUi .wk-exit"), room: g("#walkUi .wk-room") };
  });
  const lay = {};
  for (const [w, h] of [[1400, 820], [820, 700], [390, 780]]) {
    await page.setViewportSize({ width: w, height: h }); await page.waitForTimeout(900);
    await ev(() => { const a = window.reteBuilding; a.tools.select("ir"); a.walk.freeMouse(); });
    await page.waitForTimeout(500);
    for (const free of [false, true]) {
      if (!free) await ev(() => window.reteBuilding.walk.captureMouse()); else await ev(() => window.reteBuilding.walk.freeMouse());
      await page.waitForTimeout(400);
      const r = await rects();
      const bad = ["help", "pill", "free", "minimap", "clock", "stick", "exit", "room"].filter((k) => rectsOverlap(r.bar, r[k]));
      lay[`${w}${free ? "f" : "c"}`] = { bar: r.bar && r.bar.map(Math.round), bad };
      check(r.bar && r.stage && r.bar[0] >= r.stage[0] - 0.5 && r.bar[2] <= r.stage[2] + 0.5 && r.bar[3] <= r.stage[3] + 0.5, `${w} px: the hotbar is inside the 3D view: ${JSON.stringify([r.bar, r.stage])}`);
      check(bad.length === 0, `${w} px (${free ? "mouse free" : "captured"}): the hotbar overlaps nothing: ${bad.join()} ${JSON.stringify(r)}`);
    }
  }
  await page.setViewportSize({ width: 1400, height: 820 });
  await ev(() => window.reteBuilding.walk.leave());
  await page.waitForTimeout(600);
  check(!(await ev(() => { const e = document.getElementById("toolbar"); return !!(e && !e.hidden && getComputedStyle(e).display !== "none"); })), "leaving first person hides the hotbar");
  check(await ev(() => window.reteBuilding.camera.fov) !== 28, "the field of view is back after leaving");
  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  // the English page is done: close it before the Spanish one opens (two whole viewers at once, about 1 GB more at the end of a 4 GB container)
  await page.context().close();

  // ---- Spanish: the names and the screens are in the page language; nothing of the tools is missing
  const es =await openPage(browser, "?lang=es", { width: 1400, height: 820 });
  const esr = await es.ev(async () => {
    const a = window.reteBuilding, I = await import("/building/i18n.js");
    const src = (await Promise.all(["tools.js", "tool-samples.js", "tool-models.js", "placed-tools.js"].map((f) => fetch("/building/" + f).then((r) => r.text())))).join("\n");
    await a.walk.enter({ lock: false }); await a.loadWalk(); a.walk.captureMouse(); await a.tools.samples.ensureThermal();
    const out = {};
    a.walk.teleport(2, 5, { yaw: 0, pitch: -0.2 });
    for (const id of ["ir", "air", "laser", "lux", "multi", "scan", "geiger", "anemo", "level", "clamp", "water", "moisture"]) { const s = a.tools.screenFor(id, id === "multi" ? { point: [3, 5.73, 0.3], origin: [3, 5, 1] } : undefined); out[id] = s && s.text; }
    const kit = a.systems.rooms.find((r) => /Kü/.test(r.label)), S = a.tools.samples, V = a.camera.position.constructor, cx = kit.polygon.reduce((q, p) => q + p[0], 0) / kit.polygon.length, cy = kit.polygon.reduce((q, p) => q + p[1], 0) / kit.polygon.length, hw = S.cast(new V(cx, cy, 1.4), new V(0, 1, 0), 12) || S.cast(new V(cx, cy, 1.4), new V(1, 0, 0), 12);
    const pe = a.tools.place("air", { point: hw.point.toArray(), normal: hw.normal.toArray() }); out.placedName = pe.name; out.placedScreen = pe.screen;
    for (const [tool, pose] of [["scan", { point: hw.point.toArray(), normal: hw.normal.toArray() }], ["multi", { point: hw.point.toArray(), normal: hw.normal.toArray() }]]) { try { a.tools.place(tool, pose); } catch (e) { out["err_" + tool] = String(e.message); } }
    a.tools.clearPlaced();
    a.tools.select("air"); await new Promise((r) => setTimeout(r, 600));
    const sel = a.tools.screen();
    const names = a.tools.list().map((x) => x.name), help = document.querySelector("#walkUi .wk-help").textContent;
    return { out, sel: sel && sel.text, names, help, missing: [...I.missing].filter((k) => src.includes(k) || /Space ×2|Flying/.test(k)), hint: document.querySelector("#toolbar .tb-slot[data-i='3']").title };
  });
  check(esr.names[1] === "Termómetro infrarrojo" && esr.names[2] === "Medidor de calidad del aire", "Spanish: the tools have Spanish names: " + esr.names.slice(0, 4).join(" | "));
  check(esr.sel && esr.sel[0] === "Medidor de calidad del aire" && esr.sel.some((s) => /^Temperatura/.test(s)) && esr.sel.some((s) => /^Humedad/.test(s)), "Spanish: the air meter's screen is in Spanish: " + JSON.stringify(esr.sel));
  check(esr.out.geiger && esr.out.geiger.some((s) => /SIMULADO/.test(s)), "Spanish: the Geiger screen says SIMULADO: " + JSON.stringify(esr.out.geiger));
  check(/Espacio ×2 volar/.test(esr.help) && /1–9 herramientas/.test(esr.help), "Spanish: the walk help mentions flying and the hotbar: " + esr.help);
  check(/^Medidor de calidad del aire, /.test(esr.out.placedName || ""), "Spanish: a placed instrument is named in Spanish with its room: " + esr.out.placedName);
  check(esr.out.placedScreen && esr.out.placedScreen[0] === "Medidor de calidad del aire" && /^[^a-z]*$|Temperatura/.test(esr.out.placedScreen.join(" ")) && /no se puede|solo se pega|necesita/.test((esr.out.err_scan || "") + (esr.out.err_multi || "")), "Spanish: the placed screen and the refusals are in Spanish: " + JSON.stringify([esr.out.placedScreen, esr.out.err_scan, esr.out.err_multi]));
  check(esr.missing.length === 0, "Spanish: no text of the tools is missing: " + esr.missing.join(" | "));
  check(es.errs.length === 0, "no page errors (Spanish): " + es.errs.join(" | "));

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails, layout: lay, laser: laser.r, ir: ir.got, air: air.r, lux: { night: lux.night, dusk: lux.dusk && lux.dusk.v, noon: lux.noon, lampOff: lux.lampOff, lampOn: lux.lampOn }, geiger: { out: gg.out, indoors: gg.ind }, fly: { top: top.z, sky: sky.z } }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "crashed: " + String(e && e.stack || e).slice(0, 500)] }, null, 2)); process.exit(1); });
