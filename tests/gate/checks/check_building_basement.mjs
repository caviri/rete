// The designed cellar of the FZK-Haus (docs/building/basement.js, fixtures-basement.js; data 2026-12-05 `basement`).
//   Drawn from the data: every element of `basement.elements` lies inside the mesh of its kind and the mesh is not larger than the elements, the stair's treads are where
//   the data puts them, every thing of storey -1 is drawn at its point, the ground slab of the house model has a real hole at `basement.opening.rect` (a ray down through
//   it meets no slab, a ray beside it does). Closed and seen from above the cellar costs no draw call; the default view stays inside the draw-call budget.
//   The rooms: two, storey -1, with the data's area, in the search list, in the inspector (designed, not modelled), on the minimap (storey -1).
//   First person with real key presses: E on the hatch opens it, W walks down the 14 risers (the eye falls monotonically, the storey becomes -1, the eye ends at the
//   cellar floor), the walls hold, the closed door holds and the open one lets through into the store, the switch lights the room, W walks back up to the ground floor.
//   With the hatch closed the walker crosses it on the ground floor. Spanish: the names of the rooms and the hatch's verb.
// Needs FZK_SYSTEMS_DIR (and FZK_LAND_DIR) as the other check_building*.mjs. Usage: FZK_SYSTEMS_DIR=... node check_building_basement.mjs
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, FZK_ARGS, DRAW_CALL_BUDGET } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const t0 = Date.now();
const J = (o) => JSON.stringify(o);

function helpers() {
  const a = window.reteBuilding, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const key = (k, down = true) => window.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", { key: k, bubbles: true }));
  const W = () => a.walk.state;
  const aim = (x, y, z) => { const w = W(), ez = a.walk.info().z, dx = x - w.x, dy = y - w.y; a.walk.teleport(w.x, w.y, { yaw: Math.atan2(-dx, dy), pitch: Math.atan2(z - ez, Math.hypot(dx, dy)) }); };   // the view the way the mouse turns it (teleport on the spot places the camera)
  const face = (dx, dy) => { const w = W(); w.yaw = Math.atan2(-dx, dy); w.pitch = 0; };
  // hold a key until `until()` or the time is up; one sample per frame: [ms, x, y, eye z, storey]
  const drive = (k, steer, until, ms = 20000) => new Promise((res) => {
    const out = [], t0 = performance.now(); key(k);
    const f = () => {
      const t = performance.now() - t0; if (steer) steer();
      const w = W(); out.push([Math.round(t), +w.x.toFixed(3), +w.y.toFixed(3), +a.walk.info().z.toFixed(4), w.storey]);
      if ((until && until(w, out)) || t > ms) { key(k, false); res(out); } else requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  });
  const V3 = a.camera.position.constructor, Box3 = a.houseBox.constructor;
  const boxOf = (o) => { const b = new Box3().setFromObject(o); return [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map((v) => +v.toFixed(3)); };
  const calls = () => { a.renderNow(); return a.renderer.info.render.calls; };
  window.__b = { a, sleep, key, W, aim, face, drive, boxOf, calls, V3, Box3 };
}

const main = async () => {
  const data = await readSystemsJson(), B = data.basement;
  check(B && B.elements.length >= 15 && B.rooms.length === 2 && B.stair && B.opening, "the data has the cellar");
  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    const page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/Failed to load resource|GPU stall|WebGL|swiftshader|toNonIndexed/i.test(m.text())) errs.push(m.type() + ": " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.basement, null, { timeout: 290000 });
    await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
    await page.evaluate(helpers);
    return { page, errs, ctx };
  };
  const { page, errs } = await open("");
  const ev = (f, arg) => page.evaluate(f, arg);

  // ---- the default view: nothing of the cellar is drawn, the budget holds
  const DV = await ev(() => { const { a, calls } = window.__b; return { calls: calls(), visible: a.basement.visible(), hatch: a.getState("cellar-hatch"), cut: a.basement.cut() }; });
  notes.defaultView = DV;
  check(DV.visible === false && DV.hatch === "closed", "closed and seen from above the cellar is not drawn: " + J(DV));
  check(DV.calls <= DRAW_CALL_BUDGET, `draw calls of the default view within the budget ${DRAW_CALL_BUDGET}: ${DV.calls}`);
  const r = B.opening.rect;
  check(DV.cut.hole === true && DV.cut.element === B.opening.cutsElement && J(DV.cut.rect) === J(r), "the ground slab is cut at the data's rectangle: " + J(DV.cut));
  check(B.opening.interruptsLayers.length >= 3 && B.opening.interruptsLayers.every((id) => DV.cut.layers.includes(id)), "the layers of the floor build-up the opening interrupts have the hole too: " + J([B.opening.interruptsLayers, DV.cut.layers]));

  // ---- the hole is real: rays down through the slab mesh
  const RAY = await ev(({ r, guid }) => {
    const { a, V3 } = window.__b, slab = a.meshByGuid.get(guid);
    // the slab may be drawn in a batch: its own geometry is tested directly, in its own matrix
    // a vertical ray at (x, y): the triangles whose plan contains the point (the slab's faces are horizontal or vertical)
    const side = (p, q, x, y) => (q.x - p.x) * (y - p.y) - (q.y - p.y) * (x - p.x);
    const hit = (x, y) => { const g = slab.geometry, P = g.attributes.position, I = g.index, n = I ? I.count : P.count, m = slab.matrixWorld, va = new V3(), vb = new V3(), vc = new V3(); let k = 0; for (let i = 0; i + 2 < n; i += 3) { va.fromBufferAttribute(P, I ? I.getX(i) : i).applyMatrix4(m); vb.fromBufferAttribute(P, I ? I.getX(i + 1) : i + 1).applyMatrix4(m); vc.fromBufferAttribute(P, I ? I.getX(i + 2) : i + 2).applyMatrix4(m); if (Math.abs(side(va, vb, vc.x, vc.y)) < 1e-9) continue; const s1 = side(va, vb, x, y), s2 = side(vb, vc, x, y), s3 = side(vc, va, x, y); if ((s1 > 0 && s2 > 0 && s3 > 0) || (s1 < 0 && s2 < 0 && s3 < 0)) k++; } return k; };
    const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
    return { inside: [hit(cx, cy), hit(r[0] + 0.05, r[1] + 0.05), hit(r[2] - 0.05, r[3] - 0.05)], beside: [hit(r[0] - 0.1, cy), hit(r[2] + 0.1, cy), hit(cx, r[1] - 0.1), hit(cx, r[3] + 0.1), hit(3, 5)] };
  }, { r, guid: B.opening.cutsElement });
  notes.rays = RAY;
  check(RAY.inside.every((k) => k === 0) && RAY.beside.every((k) => k === 2), "a ray down meets no slab inside the opening and both faces of the slab beside it: " + J(RAY));

  // ---- every element is drawn where the data says
  const EL = await ev(() => {
    const { a, boxOf, V3, Box3 } = window.__b, out = { kinds: {}, things: [], stair: null, treads: 0 };
    for (const [k, m] of Object.entries(a.basement.objects)) out.kinds[k] = { box: boxOf(m), tris: (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3, inScene: !!m.parent };
    // every element's eight corners are vertices of its kind's mesh
    const miss = [];
    for (const e of a.basement.data.elements) {
      const m = a.basement.objects[e.kind], P = m.geometry.attributes.position, b = e.box; let found = 0;
      for (const [x, y, z] of [[b[0], b[1], b[2]], [b[3], b[1], b[2]], [b[0], b[4], b[2]], [b[3], b[4], b[2]], [b[0], b[1], b[5]], [b[3], b[1], b[5]], [b[0], b[4], b[5]], [b[3], b[4], b[5]]]) { for (let i = 0; i < P.count; i++) if (Math.abs(P.getX(i) - x) < 1e-3 && Math.abs(P.getY(i) - y) < 1e-3 && Math.abs(P.getZ(i) - z) < 1e-3) { found++; break; } }
      if (found !== 8) miss.push(e.id + ":" + found);
    }
    out.miss = miss;
    const S = a.basement.data.stair, P = a.basement.objects.stair.geometry.attributes.position, tops = new Set(); for (let i = 0; i < P.count; i++) tops.add(P.getZ(i).toFixed(3));
    out.treadsFound = S.treads.filter((t) => tops.has(t.z.toFixed(3))).length; out.treads = S.treads.length;
    for (const n of a.systems.nodes.filter((q) => q.storey === -1 || q.id === "cellar-hatch")) {
      const th = a.svc.thingFor(n.id), o = th && (th.obj || th.group || th.mesh);
      if (!o) { out.things.push({ id: n.id, drawn: false }); continue; }
      const b = new Box3().setFromObject(o), c = b.getCenter(new V3()), tol = Math.max(...(n.size || n.typicalSize)) / 2 + 0.12;   // a node with a typical size (smoke detector, data outlet, the store socket: 2026-12-05, second batch) keeps it in typicalSize
      out.things.push({ id: n.id, drawn: true, d: +Math.hypot(c.x - n.p[0], c.y - n.p[1], c.z - n.p[2]).toFixed(3), ok: Math.abs(c.x - n.p[0]) < tol && Math.abs(c.y - n.p[1]) < tol && Math.abs(c.z - n.p[2]) < tol });
    }
    return out;
  });
  notes.elements = { kinds: Object.keys(EL.kinds), things: EL.things.length, treads: EL.treadsFound };
  const kinds = [...new Set(B.elements.map((e) => e.kind))];
  check(kinds.every((k) => EL.kinds[k] && EL.kinds[k].inScene) && EL.miss.length === 0, "every element of the data is in the mesh of its kind, corner for corner: missing " + J(EL.miss) + " kinds " + J(Object.keys(EL.kinds)));
  for (const k of kinds) { const els = B.elements.filter((e) => e.kind === k), u = [0, 1, 2].map((i) => Math.min(...els.map((e) => e.box[i]))).concat([3, 4, 5].map((i) => Math.max(...els.map((e) => e.box[i])))); check(EL.kinds[k] && u.every((v, i) => Math.abs(v - EL.kinds[k].box[i]) < 2e-3), `the ${k} mesh is exactly as large as its elements: ${J(EL.kinds[k] && EL.kinds[k].box)} against ${J(u)}`); }
  check(EL.treads === B.stair.risers - 1 || EL.treads === B.stair.risers, "the stair has its treads in the data: " + EL.treads);
  check(EL.treadsFound === EL.treads, `every tread is drawn at its height: ${EL.treadsFound} of ${EL.treads}`);
  check(EL.things.length >= 12 && EL.things.every((t) => t.drawn && t.ok), "every thing of the cellar is drawn at its point: " + J(EL.things.filter((t) => !t.drawn || !t.ok)));

  // ---- the rooms
  const RM = await ev(async () => {
    const { a, sleep } = window.__b, rooms = a.basement.rooms();
    const q = document.getElementById("q") || document.querySelector("#search, input[type=search]"); let listed = null;
    if (q) { q.value = "cellar"; q.dispatchEvent(new Event("input", { bubbles: true })); await sleep(400); listed = [...document.querySelectorAll("#list li")].map((li) => li.textContent).filter((s) => /cellar/i.test(s)); q.value = ""; q.dispatchEvent(new Event("input", { bubbles: true })); }
    a.select(rooms[0].id, { focus: false }); await sleep(400);
    const insp = (document.querySelector(".basement-info") || {}).textContent || "";
    a.clearSelection && a.clearSelection();
    a.minimap.setStorey(-1); await sleep(300); const mm = a.minimap.info(); const btn = document.querySelector('#minimap [data-s="-1"]');
    a.minimap.setStorey(0); await sleep(100);
    return { rooms, listed, insp, mmStorey: mm.storey, btn: btn ? { hidden: btn.hidden, text: btn.textContent } : null, notModelled: a.basement.notModelled() };
  });
  notes.rooms = { rooms: RM.rooms.map((x) => [x.id, x.storey, x.area]), listed: RM.listed, minimap: RM.mmStorey };
  check(RM.rooms.length === 2 && RM.rooms.every((x, i) => x.storey === -1 && x.designed && x.area === B.rooms[i].area && x.modelled.thermal === false && x.modelled.air === false && x.modelled.acoustics === false), "two rooms of storey -1 with the data's areas, not in the models: " + J(RM.rooms));
  check(RM.listed && RM.listed.length >= 2, "the search list finds the cellar rooms: " + J(RM.listed));
  check(/not part of the KIT house model/.test(RM.insp) && /not modelled/.test(RM.insp) && /-1/.test(RM.insp) && RM.insp.includes(String(B.rooms[0].area)), "the inspector shows the room as designed, storey -1, with its area, and says what is not modelled: " + J(RM.insp.slice(0, 300)));
  check(RM.mmStorey === -1 && RM.btn && RM.btn.hidden === false, "the minimap has the storey -1: " + J([RM.mmStorey, RM.btn]));
  check(/thermal/i.test(RM.notModelled), "the cellar says what is not modelled: " + RM.notModelled);

  // ---- first person: the closed hatch is floor
  const WK = await ev(async () => {
    const { a, sleep, W, face, drive, aim, key, calls } = window.__b, out = {};
    await a.loadWalk(); a.walk.enter({ x: 6.2, y: 1.05, storey: 0, yaw: 0, lock: false }); await sleep(300);
    out.stairsClosed = a.walk.stairs().map((s) => s.id);
    face(1, 0); const c0 = await drive("w", () => face(1, 0), (w) => w.x > 8.7, 6000);
    out.cross = { end: c0[c0.length - 1], minZ: Math.min(...c0.map((s) => s[3])), storeys: [...new Set(c0.map((s) => s[4]))] };
    // back to the head of the stair, look down at the hatch, E opens it
    a.walk.teleport(6.2, 1.05, { storey: 0 }); await sleep(100);
    aim(7.2, 1.05, 0); await sleep(120); out.aimed = a.walk.target(700, 430);
    key("e"); key("e", false); for (let i = 0; i < 40 && a.basement.hatch().angle < 89.9; i++) await sleep(100);
    out.hatch = a.getState("cellar-hatch"); out.hatchAngle = a.basement.hatch().angle; out.visible = a.basement.visible(); out.stairsOpen = a.walk.stairs().map((s) => s.id);
    out.callsOpen = calls();
    // down: W held, looking along the flight
    const d = await drive("w", () => face(1, 0), (w, o) => w.storey === -1 && o.length > 20 && Math.abs(o[o.length - 1][3] - o[o.length - 20][3]) < 1e-4 && w.x > 8.6, 25000);
    out.down = { frames: d.length, ms: d[d.length - 1][0], end: d[d.length - 1], storeys: d.map((s) => s[4]).filter((s, i, arr) => i === 0 || s !== arr[i - 1]), maxRise: Math.max(0, ...d.slice(1).map((s, i) => s[3] - d[i][3])), maxDrop: Math.max(0, ...d.slice(1).map((s, i) => d[i][3] - s[3])), levels: new Set(d.map((s) => s[3].toFixed(2))).size };
    const i1 = a.walk.info(); out.below = { room: i1.room, roomId: i1.roomId, storey: i1.storey, z: i1.z, mm: a.minimap.info() };
    // the walls hold: east along the room, then south
    const e = await drive("w", () => face(1, 0), null, 3500); out.east = e[e.length - 1];
    a.walk.teleport(9.3, 1.5, { storey: -1 }); await sleep(100);
    const s = await drive("w", () => face(0, -1), null, 2500); out.south = s[s.length - 1];
    // the door: closed it holds, E opens it, then through into the store
    a.walk.teleport(9.3, 1.5, { storey: -1 }); await sleep(100);
    const n0 = await drive("w", () => face(0, 1), null, 2500); out.doorClosed = { end: n0[n0.length - 1], state: a.getState("cellar-door") };
    aim(9.3, 2.39, -1.9); await sleep(120); key("e"); key("e", false); await sleep(1000); out.doorState = a.getState("cellar-door");
    const n1 = await drive("w", () => face(0, 1), (w) => w.y > 3.0, 5000); const i2 = a.walk.info(); out.store = { end: n1[n1.length - 1], roomId: i2.roomId, room: i2.room };
    // the light: the store's switch
    const sw = a.systems.nodes.find((q) => q.type === "switch" && q.room === "cellar-store") || a.systems.nodes.find((q) => q.id === "sw-cellar-store");
    out.lightBefore = a.basement.lights(); a.setState(sw.id, "on"); await sleep(400); out.lightAfter = a.basement.lights(); out.sw = sw.id;
    // back up
    a.walk.teleport(9.1, 1.05, { storey: -1 }); await sleep(100);
    const u = await drive("w", () => face(-1, 0), (w, o) => w.storey === 0 && w.x < 6.3, 25000);
    out.up = { frames: u.length, end: u[u.length - 1], storeys: u.map((q) => q[4]).filter((q, i, arr) => i === 0 || q !== arr[i - 1]), maxDrop: Math.max(0, ...u.slice(1).map((q, i) => u[i][3] - q[3])), maxRise: Math.max(0, ...u.slice(1).map((q, i) => q[3] - u[i][3])) };
    // close the hatch from above: E again
    aim(7.2, 1.05, 0); await sleep(120); key("e"); key("e", false); await sleep(1200); out.hatchClosed = a.getState("cellar-hatch"); out.stairsAfter = a.walk.stairs().map((q) => q.id);
    a.walk.leave && a.walk.leave(); await sleep(300);
    return out;
  });
  notes.walk = WK;
  const EYE = 1.65, FZ = B.storey.floorZ;
  check(!WK.stairsClosed.includes("cellar"), "with the hatch closed the flight is not registered: " + J(WK.stairsClosed));
  check(WK.cross.end[1] > 8.6 && WK.cross.minZ > EYE - 0.02 && J(WK.cross.storeys) === "[0]", "with the hatch closed the walker crosses it on the ground floor: " + J(WK.cross));
  check(WK.hatch === "open" && WK.hatchAngle > 89 && WK.visible === true && WK.stairsOpen.includes("cellar"), "E on the hatch opens it, the cellar is drawn and the flight is registered: " + J([WK.hatch, WK.hatchAngle, WK.visible, WK.stairsOpen]));
  check(WK.down.end[4] === -1 && Math.abs(WK.down.end[3] - (FZ + EYE)) < 0.03 && WK.down.end[1] > 8.6 && J(WK.down.storeys) === "[0,-1]", "W walks down the stair to the cellar floor, the storey changes once: " + J(WK.down));
  check(WK.down.maxRise < 0.003 && WK.down.maxDrop <= B.stair.riseM + 0.03 && WK.down.levels >= 10, "going down the eye falls monotonically, never by more than a riser a frame, tread by tread: " + J(WK.down));
  check(WK.below.storey === -1 && WK.below.roomId === "cellar-plant" && WK.below.mm.storey === -1 && WK.below.mm.roomId === "cellar-plant", "below, the walker is in the plant room, storey -1, on the minimap too: " + J(WK.below));
  check(WK.east[1] < 11.35 - 0.2 && WK.east[1] > 9.5 && WK.south[2] > 0.65 + 0.2 && WK.south[2] < 1.2, "the cellar walls hold the walker: " + J([WK.east, WK.south]));
  check(WK.doorClosed.state === "closed" && WK.doorClosed.end[2] < 2.33 - 0.2, "the closed cellar door holds: " + J(WK.doorClosed));
  check(WK.doorState === "open" && WK.store.end[2] > 3.0 && WK.store.roomId === "cellar-store", "E opens the door and W walks into the store: " + J([WK.doorState, WK.store]));
  check(WK.lightBefore.find((l) => l.room === "cellar-store").intensity === 0 && WK.lightAfter.find((l) => l.room === "cellar-store").intensity > 1, "the store's switch lights the store: " + J([WK.sw, WK.lightBefore, WK.lightAfter]));
  check(WK.up.end[4] === 0 && Math.abs(WK.up.end[3] - (0.001 + EYE)) < 0.03 && J(WK.up.storeys) === "[-1,0]" && WK.up.maxDrop < 0.003, "W walks back up to the ground floor, the eye rises monotonically: " + J(WK.up));
  check(WK.hatchClosed === "closed" && !WK.stairsAfter.includes("cellar"), "E closes the hatch again and the flight is gone: " + J([WK.hatchClosed, WK.stairsAfter]));
  check(WK.callsOpen <= DRAW_CALL_BUDGET + 60, "draw calls with the hatch open, in first person: " + WK.callsOpen);
  check(errs.length === 0, "no page errors: " + J(errs.slice(0, 4)));

  // ---- a query result and a click in Results that name the cellar: the rooms and the door are things of the graph like the rooms of the house
  const HL = await ev(async () => {
    const { a, sleep, calls } = window.__b, out = {};
    const floor = (id) => a.scene.getObjectByName("basement-room-" + id);
    a.setState && a.setState("cellar-hatch", "closed"); await sleep(300);
    out.before = { visible: a.basement.visible(), calls: calls() };
    const q = await import("/building/queries.js");
    const run = async (text) => { const j = await q.runSparql(text); a.showResult(Object.assign(q.toResult("t", j), { query: text, source: "custom" }), { open: false }); await sleep(500); a.renderNow(); return j; };
    const j = await run("PREFIX bot: <https://w3id.org/bot#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?r ?l WHERE { ?r a bot:Space ; rdfs:label ?l . FILTER(LANG(?l) = \"en\") }");
    const info = a.lastQueryInfo(), res = a.results.get();
    out.rooms = { rows: j.rows.length, matched: info.matched, picks: a.resultPicks.slice(), kinds: res.kinds, text: q.kindsText(res), visible: a.basement.visible(),
      floors: a.basement.rooms().map((r) => { const m = floor(r.id).material; return [r.id, +m.opacity.toFixed(2), m.color.getHexString()]; }), cellarRow: res.rows.filter((r) => r.__ref && r.__ref.r && r.__ref.r.p).length };
    const tr = [...document.querySelectorAll("#results tbody tr")].find((x) => /Cellar store/.test(x.textContent));
    if (tr) { (tr.querySelector("td.ref") || tr).click(); await sleep(500); }
    const si = a.selectedInfo(); out.click = { sel: si && si.id, floor: floor("cellar-store").material.opacity, color: floor("cellar-store").material.color.getHexString(), cam: [a.camera.position.x, a.camera.position.y, a.camera.position.z].map((v) => +v.toFixed(1)), target: a.controls.target.toArray().map((v) => +v.toFixed(1)) };
    a.clearSelection(); a.clearResult(); await sleep(400); a.renderNow();
    out.after = { visible: a.basement.visible(), opac: a.basement.rooms().map((r) => floor(r.id).material.opacity) };
    const j2 = await run("PREFIX cad: <https://w3id.org/rete/cad#> SELECT ?e WHERE { ?e cad:ifcClass \"IfcDoor\" }");
    out.door = { rows: j2.rows.length, matched: a.lastQueryInfo().matched, picks: a.resultPicks.slice(), visible: a.basement.visible() };
    a.clearResult(); await sleep(300);
    return out;
  });
  notes.highlight = HL;
  const ids = B.rooms.map((x) => x.id);
  check(HL.before.visible === false && HL.rooms.visible === true && HL.after.visible === false, "the cellar is drawn while a result names its rooms and is gone again when the result is cleared: " + J([HL.before.visible, HL.rooms.visible, HL.after.visible]));
  check(HL.rooms.rows === HL.rooms.matched + HL.rooms.picks.length && HL.rooms.matched === 7 && J(HL.rooms.picks.slice().sort()) === J(ids.slice().sort()) && HL.rooms.kinds.rooms === 9 && /9/.test(HL.rooms.text), "every row of the rooms query is highlighted, the 7 rooms of the house and the 2 of the cellar (rows == matched + picks): " + J(HL.rooms));
  check(HL.rooms.floors.every((f) => f[1] > 0.3 && f[2] === "33d6ff") && HL.after.opac.every((o) => o === 0), "the cellar rooms' floors take the result colour and lose it when the result is cleared: " + J([HL.rooms.floors, HL.after.opac]));
  check(HL.click.sel === "cellar-store" && HL.click.color === "ffd54a" && HL.click.floor > 0.3, "a click on a cellar row in Results selects that cellar room and lights it as selected: " + J(HL.click));
  check(HL.door.rows === 6 && HL.door.matched === 5 && J(HL.door.picks) === J(["cellar-door"]) && HL.door.visible === true, "the doors query highlights the cellar door as well as the 5 doors of the house: " + J(HL.door));

  // ---- Spanish
  const es = await open("es");
  const ES = await es.page.evaluate(async () => {
    const { a, sleep } = window.__b, rooms = a.basement.rooms();
    a.select(rooms[0].id, { focus: false }); await sleep(400); const insp = (document.querySelector(".basement-info") || {}).textContent || "";
    const acts = a.thingActions ? a.thingActions("cellar-hatch").map((x) => x.label) : null;
    return { names: rooms.map((r) => r.name), insp, acts, hatch: a.svc.names.thing("cellar-hatch"), nm: a.basement.notModelled() };
  });
  notes.es = { names: ES.names, acts: ES.acts };
  check(/sótano/i.test(ES.names.join(" ")) && /Trampilla/.test(ES.hatch), "Spanish: the names of the rooms and of the hatch: " + J([ES.names, ES.hatch]));
  check(/Diseñado/.test(ES.insp) && /Planta:/.test(ES.insp) && /no modelados/.test(ES.insp), "Spanish: the room's card: " + J(ES.insp.slice(0, 240)));
  check(ES.acts == null || ES.acts.some((s) => /trampilla/i.test(s)), "Spanish: the hatch's verb: " + J(ES.acts));
  check(es.errs.length === 0, "Spanish: no page errors: " + J(es.errs.slice(0, 4)));

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
