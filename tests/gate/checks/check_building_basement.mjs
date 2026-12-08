// The designed cellar of the FZK-Haus (docs/building/basement.js, terrain-hole.js, fixtures-basement.js; data 2026-12-07 `basement`).
//   ONE room under the whole footprint, reached from OUTSIDE by an open stairwell against the east facade (south end) and an exterior door; no hatch, no hole in the ground slab.
//   Drawn from the data: every element of `basement.elements` is where the data says (outside parts: one concrete mesh with the 14 treads, one steel mesh with the guard and the
//   handrails; the door frame is the static body of the door's thing; the interior: one concrete mesh), the guard posts, rails and handrail tubes are drawn, every thing of storey -1.
//   THE VISIBILITY RULE: the outside parts are part of the scene at all times and nothing of them is created, shown or hidden when the door or anything else changes state (the
//   same meshes with the same boxes before and after; only the door leaf moves); the interior is drawn only when it can be seen (door open, x-ray, section, result/selection, the
//   walker below, a camera below the ground) and not otherwise.
//   NO OPAQUE BLOCK: from above down the stairwell, from inside through the open door and from the garden through the open door, at quality low, medium and high, rays meet
//   the stair, the walls, the door and the cellar, never the terrain, the ground plane, the contact shadow, a foundation or a room volume (the terrain and the ground are cut
//   by terrain-hole.js); screenshots under .cache/shots/ and a pixel test (no terrain green, no sky on the treads).
//   The land: the stones the data lists are not drawn, no tuft in the stairwell; the living room floor is whole (a ray down meets the IFC slab both faces, the walker crosses where
//   the hatch was, at the eye height of the ground floor).
//   First person with real key presses: from the garden W walks down the 14 risers (the eye falls monotonically, the storey becomes -1), the closed door holds, E opens it, W
//   walks in, across the whole room to its far corners (columns, beams, the plant and the tank are obstacles), back out, up the stair to the garden.
//   The room: one, storey -1, with the data's area, in the search list, in the inspector, on the minimap (storey -1 shows the full footprint, the columns and beams as a hint).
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
  const aim = (x, y, z) => { const w = W(), ez = a.walk.info().z, dx = x - w.x, dy = y - w.y; a.walk.teleport(w.x, w.y, { yaw: Math.atan2(-dx, dy), pitch: Math.atan2(z - ez, Math.hypot(dx, dy)) }); };   // the view the way the mouse turns it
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
  // walk with W held towards a point, steering every frame, until it is within `tol` or the time is up
  const goto = async (x, y, tol = 0.3, ms = 12000) => { const s = await drive("w", () => { const w = W(); face(x - w.x, y - w.y); }, (w) => Math.hypot(w.x - x, w.y - y) < tol, ms); const e = s[s.length - 1], d = +Math.hypot(e[1] - x, e[2] - y).toFixed(3); const near = d > tol ? a.walkObstacles.filter((o) => !o.circle && o.x0 - 0.5 < e[1] && o.x1 + 0.5 > e[1] && o.y0 - 0.5 < e[2] && o.y1 + 0.5 > e[2]).map((o) => [o.what, o.x0, o.y0, o.x1, o.y1, o.z0, o.z1]).concat(a.walkObstacles.filter((o) => o.circle && Math.hypot(e[1] - o.cx, e[2] - o.cy) < o.r + 0.8).map((o) => ["circle", o.what, o.cx, o.cy, o.r, o.z0, o.z1])) : null; return { end: e, dist: d, frames: s.length, near }; };
  const V3 = a.camera.position.constructor, Box3 = a.houseBox.constructor;
  const boxOf = (o) => { const b = new Box3().setFromObject(o); return [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z].map((v) => +v.toFixed(3)); };
  const calls = () => { a.renderNow(); return a.renderer.info.render.calls; };
  window.__b = { a, sleep, key, W, aim, face, drive, goto, boxOf, calls, V3, Box3 };
}

const main = async () => {
  const data = await readSystemsJson(), B = data.basement;
  const E = B && B.exteriorStair, DR = B && B.door;
  check(B && B.elements.length === 31 && B.rooms.length === 1 && E && DR && !B.opening && !B.stair && E.treads.length === 14 && E.guard.posts.length > 0 && E.guard.rails.length > 0 && E.handrails.length === 2, "the data has the cellar of 2026-12-07 (one room, 31 elements, the outside stair with 14 treads, guard, two handrails, door; no opening, no inner stair)");
  check(!data.nodes.some((n) => n.type === "floor-hatch" || n.id === "cellar-hatch" || n.id === "sw-cellar"), "no hatch and no switch in the living room in the data");
  const browser = await launchBrowser({ args: FZK_ARGS });
  const open = async (lang) => {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    const page = await ctx.newPage(), errs = [];
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
    page.on("console", (m) => { if ((m.type() === "error" || m.type() === "warning") && !/Failed to load resource|GPU stall|WebGL|swiftshader|toNonIndexed|Canvas2D/i.test(m.text())) errs.push(m.type() + ": " + m.text().slice(0, 300)); });
    await routeFzkData(page);
    await page.goto(`http://localhost:${PORT}/building.html${lang ? "?lang=" + lang : ""}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.basement, null, { timeout: 290000 });
    await page.evaluate(() => window.reteBuilding.scenery && window.reteBuilding.scenery.set({ animate: false }));
    await page.evaluate(helpers);
    return { page, errs, ctx };
  };
  const { page, errs } = await open("");
  const ev = (f, arg) => page.evaluate(f, arg);
  const shot = async (name, cam, tgt, q) => {
    await ev(({ cam, tgt, q }) => { const a = window.reteBuilding; if (q) a.setQuality(q); a.camera.position.set(...cam); a.controls.target.set(...tgt); a.controls.update(); a.renderNow(); }, { cam, tgt, q });
    await page.waitForTimeout(500); await page.screenshot({ path: `.cache/shots/cellar-${name}.png` });
  };

  // ---- the default view: the stairwell is in it, the interior is not drawn, the budget holds
  const DV = await ev(() => { const { a, calls } = window.__b; return { calls: calls(), visible: a.basement.visible(), why: a.basement.why(), door: a.getState("cellar-door"), outside: a.basement.outside(), terrain: a.basement.terrain() }; });
  notes.defaultView = DV;
  check(DV.visible === false && DV.why === null && DV.door === "closed", "closed and seen from above the interior is not drawn: " + J(DV));
  check(DV.calls <= DRAW_CALL_BUDGET, `draw calls of the default view within the budget ${DRAW_CALL_BUDGET}: ${DV.calls}`);
  check(DV.outside.treads === 14 && DV.outside.posts === E.guard.posts.length && DV.outside.rails === E.guard.rails.length && DV.outside.handrails === 2 && DV.outside.frame.length === 4, "the outside parts are the data's: " + J(DV.outside));

  // ---- the living room floor is whole: the IFC ground slab has no hole where the hatch was, and the walker crosses it at the eye height of the ground floor
  const FL = await ev(async () => {
    const { a, V3, sleep, W, face, drive } = window.__b, slabs = [...a.nodeByGuid.values()].filter((n) => n.c === "IfcSlab" && n.l === "Bodenplatte").map((n) => a.meshByGuid.get(n.n)).filter(Boolean);
    const side = (p, q, x, y) => (q.x - p.x) * (y - p.y) - (q.y - p.y) * (x - p.x);
    const hits = (x, y) => { let k = 0; for (const slab of slabs) { slab.updateWorldMatrix(true, false); const g = slab.geometry, P = g.attributes.position, I = g.index, n = I ? I.count : P.count, m = slab.matrixWorld, va = new V3(), vb = new V3(), vc = new V3(); for (let i = 0; i + 2 < n; i += 3) { va.fromBufferAttribute(P, I ? I.getX(i) : i).applyMatrix4(m); vb.fromBufferAttribute(P, I ? I.getX(i + 1) : i + 1).applyMatrix4(m); vc.fromBufferAttribute(P, I ? I.getX(i + 2) : i + 2).applyMatrix4(m); const s1 = side(va, vb, x, y), s2 = side(vb, vc, x, y), s3 = side(vc, va, x, y); if ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) k++; } } return k; };
    const pts = [[7.2, 1.05], [7.0, 0.7], [7.5, 1.4], [6.4, 1.05], [8.2, 1.0], [9.0, 2.0], [3, 5]], out = { slabs: slabs.length, rays: pts.map(([x, y]) => hits(x, y)) };
    await a.loadWalk(); a.walk.enter({ x: 6.2, y: 1.05, storey: 0, yaw: 0, lock: false }); await sleep(300);
    face(1, 0); const c0 = await drive("w", () => face(1, 0), (w) => w.x > 8.7, 6000);
    out.cross = { end: c0[c0.length - 1], minZ: Math.min(...c0.map((s) => s[3])), maxZ: Math.max(...c0.map((s) => s[3])), storeys: [...new Set(c0.map((s) => s[4]))] };
    out.floors = a.scene.children.length; a.walk.leave && a.walk.leave(); await sleep(200);
    return out;
  });
  notes.floor = FL;
  check(FL.slabs >= 1 && FL.rays.every((k) => k >= 2), "a ray down through the ground slab where the hatch was meets both faces of the slab (no hole): " + J(FL));
  check(FL.cross.end[1] > 8.6 && FL.cross.minZ > 1.65 - 0.02 && FL.cross.maxZ < 1.65 + 0.12 && J(FL.cross.storeys) === "[0]", "the walker crosses the living room floor where the hatch was, at the eye height of the ground floor: " + J(FL.cross));

  // ---- every element is drawn where the data says
  const EL = await ev(() => {
    const { a, boxOf, V3, Box3 } = window.__b, out = { meshes: {}, things: [], miss: [] };
    const bb = a.basement, E = bb.data.exteriorStair;
    const P = (m) => m.geometry.attributes.position;
    const has = (m, x, y, z) => { const p = P(m); for (let i = 0; i < p.count; i++) if (Math.abs(p.getX(i) - x) < 2e-3 && Math.abs(p.getY(i) - y) < 2e-3 && Math.abs(p.getZ(i) - z) < 2e-3) return true; return false; };
    const corners = (b) => [[b[0], b[1], b[2]], [b[3], b[1], b[2]], [b[0], b[4], b[2]], [b[3], b[4], b[2]], [b[0], b[1], b[5]], [b[3], b[1], b[5]], [b[0], b[4], b[5]], [b[3], b[4], b[5]]];
    for (const [k, m] of Object.entries(bb.objects)) out.meshes[k] = { name: m.name, box: boxOf(m), tris: (m.geometry.index ? m.geometry.index.count : P(m).count) / 3, inScene: !!m.parent, group: m.parent && m.parent.name };
    const door = a.svc.thingFor("cellar-door");
    const doorBoxes = door.meshes.filter((o) => !o.userData.dynamic);   // the bodies of the door's thing (the lining); the leaf and the handle are dynamic parts
    for (const e of bb.data.elements) {
      const w = bb.elements().find((q) => q.id === e.id).where, m = w === "outside" ? bb.objects.outside : w === "interior" ? bb.objects.interior : null;
      let found = 0;
      if (m) found = corners(e.box).filter(([x, y, z]) => has(m, x, y, z)).length;
      else { const dm = doorBoxes.map((o) => { o.updateWorldMatrix(true, false); const g = o.geometry.clone().applyMatrix4(o.matrixWorld); return { geometry: g }; }); found = corners(e.box).filter(([x, y, z]) => dm.some((o) => has({ geometry: o.geometry }, x, y, z))).length; }
      if (found !== 8) out.miss.push(e.id + ":" + found + ":" + w);
    }
    out.treads = E.treads.filter((t) => corners(t.box).every(([x, y, z]) => has(bb.objects.outside, x, y, z))).length;
    out.posts = E.guard.posts.filter((p) => corners(p.box).every(([x, y, z]) => has(bb.objects.guard, x, y, z))).length; out.rails = E.guard.rails.filter((p) => corners(p.box).every(([x, y, z]) => has(bb.objects.guard, x, y, z))).length;
    // a handrail tube: a ring of vertices round each end of every segment lies at the segment's end point (within the radius)
    out.handrail = E.handrails.map((h) => h.segments.every((s) => [s.p0, s.p1].every((p) => { const q = P(bb.objects.guard); for (let i = 0; i < q.count; i++) if (Math.hypot(q.getX(i) - p[0], q.getY(i) - p[1], q.getZ(i) - p[2]) < h.diameterM / 2 + 2e-3) return true; return false; })));
    for (const n of a.systems.nodes.filter((q) => q.storey === -1)) {
      const th = a.svc.thingFor(n.id), o = th && (th.obj || th.group || th.mesh);
      if (!o) { out.things.push({ id: n.id, drawn: false }); continue; }
      const b = new Box3().setFromObject(o), c = b.getCenter(new V3()), tol = Math.max(...(n.size || n.typicalSize)) / 2 + 0.12;
      out.things.push({ id: n.id, drawn: true, ok: Math.abs(c.x - n.p[0]) < tol && Math.abs(c.y - n.p[1]) < tol && Math.abs(c.z - n.p[2]) < tol });
    }
    return out;
  });
  notes.elements = { meshes: Object.keys(EL.meshes), things: EL.things.length, treads: EL.treads, posts: EL.posts, rails: EL.rails };
  check(Object.values(EL.meshes).every((m) => m.inScene) && EL.miss.length === 0, "every element of the data is in its mesh (outside, interior) or in the door's frame, corner for corner: missing " + J(EL.miss));
  check(EL.treads === 14 && EL.posts === E.guard.posts.length && EL.rails === E.guard.rails.length && EL.handrail.every(Boolean), `the 14 treads, the guard posts (${EL.posts}), the rails (${EL.rails}) and the handrail tubes are drawn as the data says: ${J([EL.treads, EL.posts, EL.rails, EL.handrail])}`);
  check(EL.meshes.outside.group === "basement-outside" && EL.meshes.guard.group === "basement-outside" && EL.meshes.interior.group === "basement-interior", "the outside parts are in the outside group, the interior in the interior group: " + J(EL.meshes));
  check(EL.things.length >= 40 && EL.things.every((t) => t.drawn && t.ok), "every thing of storey -1 is drawn at its point (the stair's foot drain and light too): " + J(EL.things.filter((t) => !t.drawn || !t.ok)));

  // ---- the rooms
  const RM = await ev(async () => {
    const { a, sleep } = window.__b, rooms = a.basement.rooms();
    const q = document.getElementById("q") || document.querySelector("#search, input[type=search]"); let listed = null;
    if (q) { q.value = "cellar"; q.dispatchEvent(new Event("input", { bubbles: true })); await sleep(400); listed = [...document.querySelectorAll("#list li")].map((li) => li.textContent).filter((s) => /cellar/i.test(s)); q.value = ""; q.dispatchEvent(new Event("input", { bubbles: true })); }
    a.select(rooms[0].id, { focus: false }); await sleep(400);
    const insp = (document.querySelector(".basement-info") || {}).textContent || "", whySel = a.basement.why(), visSel = a.basement.visible();
    a.clearSelection && a.clearSelection(); await sleep(300);
    const visAfter = a.basement.visible();
    a.minimap.setStorey(-1); await sleep(400);
    const mm = a.minimap.info(), plan = a.minimap.plan(-1), btn = document.querySelector('#minimap [data-s="-1"]');
    // pixels of the minimap: the middle of the room is filled, a point far outside is not
    const cv = a.minimap.canvas, ctx = cv.getContext("2d"), px = (x, y) => { const q = a.minimap.toPoint(x, y), r = cv.getBoundingClientRect(), sx = cv.width / r.width, sy = cv.height / r.height; const d = ctx.getImageData(Math.round(q.x * sx), Math.round(q.y * sy), 1, 1).data; return [...d]; };
    const inside = [px(1.0, 5.0), px(11.0, 9.0), px(6.0, 2.5)], outside = px(-6, 5);
    a.minimap.setStorey(0); await sleep(100);
    return { rooms, listed, insp, whySel, visSel, visAfter, mmStorey: mm.storey, btn: btn ? { hidden: btn.hidden, text: btn.textContent } : null, notModelled: a.basement.notModelled(), plan, inside, outside };
  });
  notes.rooms = { rooms: RM.rooms.map((x) => [x.id, x.storey, x.area]), listed: RM.listed, minimap: RM.mmStorey, plan: { rooms: RM.plan && RM.plan.rooms.length, walls: RM.plan && RM.plan.walls, columns: RM.plan && RM.plan.columns, beams: RM.plan && RM.plan.beams } };
  check(RM.rooms.length === 1 && RM.rooms[0].storey === -1 && RM.rooms[0].designed && RM.rooms[0].area === B.rooms[0].area && RM.rooms[0].area === 107.16 && RM.rooms[0].modelled.thermal === false && RM.rooms[0].modelled.air === false && RM.rooms[0].modelled.acoustics === false, "one room of storey -1 with the data's area, not in the models: " + J(RM.rooms.map((r) => [r.id, r.area])));
  check(RM.listed && RM.listed.length >= 1, "the search list finds the cellar room: " + J(RM.listed));
  check(/not part of the KIT house model/.test(RM.insp) && /not modelled/.test(RM.insp) && /-1/.test(RM.insp) && RM.insp.includes(String(B.rooms[0].area)), "the inspector shows the room as designed, storey -1, with its area, and says what is not modelled: " + J(RM.insp.slice(0, 300)));
  check(RM.visSel === true && RM.whySel === "result-or-selection" && RM.visAfter === false, "the selected room draws the interior, and it is gone again with the selection: " + J([RM.visSel, RM.whySel, RM.visAfter]));
  check(RM.mmStorey === -1 && RM.btn && RM.btn.hidden === false, "the minimap has the storey -1: " + J([RM.mmStorey, RM.btn]));
  const poly = RM.plan && RM.plan.rooms[0] && RM.plan.rooms[0].poly;
  check(RM.plan && RM.plan.rooms.length === 1 && poly && J(poly) === J(B.rooms[0].polygon) && RM.plan.walls >= 7 && RM.plan.columns === 7 && RM.plan.beams === 5 && RM.plan.stair && RM.plan.door, "the minimap's storey -1 is the full footprint room (0.3..11.7 x 0.3..9.7) with its walls, 7 columns and 5 beams, the outside stair and the door: " + J(RM.plan));
  check(RM.inside.every((p) => p[3] > 0) && RM.inside.some((p, i) => J(p) !== J(RM.outside)), "the minimap paints the room's floor plan (far corners and the middle are drawn): " + J([RM.inside, RM.outside]));
  check(/thermal/i.test(RM.notModelled), "the cellar says what is not modelled: " + RM.notModelled);

  // ---- the visibility rule: before and after every state change the outside parts are the same meshes with the same boxes; only the door leaf moves
  const VR = await ev(async () => {
    const { a, sleep, boxOf, calls } = window.__b, out = { steps: [] };
    const snap = () => {
      const meshes = [], door = a.svc.thingFor("cellar-door"), drain = a.svc.thingFor("stair-foot-drain");
      for (const g of [a.basement.outsideGroup]) g.traverse((o) => { if (o.isMesh) meshes.push([o.name, o.uuid, o.geometry.uuid, o.visible, boxOf(o).join(",")]); });
      for (const th of [door, drain]) th.obj.traverse((o) => { if (o.isMesh && !o.userData.dynamic) meshes.push([th.id + ":" + o.name, o.uuid, o.geometry.uuid, o.visible, boxOf(o).join(",")]); });
      let all = 0; a.scene.traverse((o) => { if (o.isMesh || o.isLine) all++; });
      return { meshes, all, chain: [a.basement.outsideGroup, door.obj, drain.obj].map((o) => { let v = true; for (let p = o; p; p = p.parent) if (p.visible === false) v = false; return v; }) };
    };
    const leaf = () => { const th = a.svc.thingFor("cellar-door"), l = th.dyn && th.dyn.leaf; return l ? { rotZ: +l.rotation.z.toFixed(3), box: boxOf(l) } : null; };
    const base = snap(); out.base = { meshes: base.meshes.length, all: base.all, chain: base.chain, leaf: leaf(), calls: calls(), shadows: a.renderer.shadowMap.enabled };
    const stateRun = async (name, f, undo) => {
      f(); await sleep(1500); a.renderNow();
      const s = snap(), same = JSON.stringify(s.meshes) === JSON.stringify(base.meshes);
      out.steps.push({ name, same, nmeshes: [s.meshes.length, base.meshes.length], diff: same ? null : s.meshes.filter((m, i) => JSON.stringify(m) !== JSON.stringify(base.meshes[i])).slice(0, 3), all: s.all, chain: s.chain, interior: a.basement.visible(), why: a.basement.why(), leaf: leaf(), calls: calls() });
      undo(); await sleep(1500); a.renderNow();
    };
    await stateRun("door open", () => a.setState("cellar-door", "open"), () => a.setState("cellar-door", "closed"));
    out.afterClose = { interior: a.basement.visible(), leaf: leaf(), same: JSON.stringify(snap().meshes) === JSON.stringify(base.meshes) };
    await stateRun("x-ray", () => a.svc.setXray(true), () => a.svc.setXray(false));
    await stateRun("light on", () => { a.setState("sw-cellar-door", "on"); a.setState("sw-cellar-1", "on"); }, () => { a.setState("sw-cellar-door", "off"); a.setState("sw-cellar-1", "off"); });
    await stateRun("section", () => a.section.set("z", { enabled: true, position: 1.0 }), () => a.section.set("z", { enabled: false }));
    await stateRun("forced interior", () => a.basement.show(true), () => a.basement.show(null));
    out.end = { interior: a.basement.visible(), why: a.basement.why() };
    return out;
  });
  notes.visibility = { base: VR.base, steps: VR.steps.map((s) => [s.name, s.same, s.interior, s.why, s.calls]) };
  check(VR.base.chain.every(Boolean) && VR.base.meshes >= 3, "the outside parts and the door's thing are visible in the default view: " + J(VR.base));
  check(VR.steps.every((s) => s.same && s.chain.every(Boolean) && s.all === VR.base.all), "the outside parts are the same meshes with the same boxes, visible, and the scene has the same number of meshes in every state (door open, x-ray, light, section, forced interior): " + J(VR.steps.map((s) => [s.name, s.same, s.all, s.diff])));
  check(VR.base.leaf && VR.steps[0].leaf.rotZ > 1.5 && VR.steps[0].leaf.box.join() !== VR.base.leaf.box.join() && VR.afterClose.leaf.rotZ === 0, "only the door leaf moves: " + J([VR.base.leaf, VR.steps[0].leaf, VR.afterClose.leaf]));
  check(VR.steps.find((s) => s.name === "door open").interior === true && VR.steps.find((s) => s.name === "door open").why === "door" && VR.steps.find((s) => s.name === "x-ray").interior === true && VR.steps.find((s) => s.name === "section").interior === true && VR.afterClose.interior === false && VR.afterClose.same === true && VR.end.interior === false, "the interior is drawn with the door open, in x-ray and in a section, and not when the door is closed again: " + J([VR.steps.map((s) => [s.name, s.interior, s.why]), VR.afterClose, VR.end]));
  const lightStep = VR.steps.find((s) => s.name === "light on");
  check(lightStep && lightStep.interior === false, "switching the cellar lights alone draws nothing of the interior (it cannot be seen): " + J(lightStep && [lightStep.interior, lightStep.why]));

  // ---- the opening in the ground: patched surfaces, the stones, the tufts
  const TR = await ev(async () => {
    const { a } = window.__b, th = a.basement.terrain(), path = a.facade.path(), rect = th.rect, inRect = (x, y, m = 0) => x > rect[0] - m && x < rect[2] + m && y > rect[1] - m && y < rect[3] + m;
    const dataStones = ((a.land && a.land.data && a.land.data.garden && a.land.data.garden.items) || []).filter((q) => q.kind === "stone").length, drawnInside = path.stones.filter((s) => s.verts.some((v) => inRect(v[0], v[1], 0.5)));
    const tufts = a.scenery.instances("tuft") || [], flowers = a.scenery.instances("flower") || [];
    return { th, dataStones, drawnInside: drawnInside.map((s) => s.id), nStones: path.stones.length, tufts: tufts.length, tuftsInside: tufts.filter((q) => inRect(q.x, q.y)).length, flowersInside: flowers.filter((q) => inRect(q.x, q.y)).length };
  });
  notes.terrain = { patched: TR.th.patched, dataStones: TR.dataStones, nStones: TR.nStones, drawnInside: TR.drawnInside, tuftsInside: TR.tuftsInside };
  check(J(TR.th.rect) === J(E.terrainOpening.rect) && ["ground", "contact", "sceneryGround"].every((n) => TR.th.patched.includes(n)), "the terrain, the ground plane and the contact shadow are cut at the data's rectangle: " + J(TR.th));
  check(TR.dataStones > 0 && TR.nStones === TR.dataStones && TR.drawnInside.length === 0, "every stone of the land data is drawn and none lies within 0.5 m of the stairwell: " + J([TR.dataStones, TR.nStones, TR.drawnInside]));
  check(TR.tuftsInside === 0 && TR.flowersInside === 0, "no tuft and no flower in the stairwell: " + J([TR.tuftsInside, TR.flowersInside]));

  // ---- NO OPAQUE BLOCK: rays and pixels, door closed and open, at the three qualities
  const probe = async (q, openDoor, scenOff) => ev(async ({ q, openDoor, scenOff, E, DR }) => {
    const { a, sleep, V3 } = window.__b, T = await import("three");
    a.scenery.set({ on: !scenOff }); a.setQuality(q); a.setState("cellar-door", openDoor ? "open" : "closed"); await sleep(1600); a.renderNow();
    const rc = new T.Raycaster(), th = a.basement.terrain(), rect = th.rect, out = { q, openDoor, above: [], below: [], garden: [] };
    const chain = (o) => { for (let p = o; p; p = p.parent) if (p.visible === false) return false; return true; };
    const under = (o, g) => { for (let p = o; p; p = p.parent) if (p === g) return true; return false; };
    const tid = (o) => { for (let p = o; p; p = p.parent) if (p.userData && p.userData.thingId) return p.userData.thingId; return null; };
    const solid = (h) => { const m = h.object.material, mm = Array.isArray(m) ? m[0] : m; return chain(h.object) && mm && mm.visible !== false && !(mm.transparent && mm.opacity < 0.95) && !(mm.userData && mm.userData.holePatched && h.point.x > rect[0] && h.point.x < rect[2] && h.point.y > rect[1] && h.point.y < rect[3]); };   // a fragment of a patched ground material inside the opening is discarded by the shader
    const group = (o) => { const names = []; for (let p = o; p; p = p.parent) names.push(p.name || p.type); return names.join("<"); };
    // every mesh is tested with the base Mesh raycast: the terrain and some others have their own raycast turned off for picking, which would hide exactly what this test looks for
    const meshes = []; a.scene.traverse((o) => { if (o.isMesh && !o.isSprite) meshes.push(o); });
    const first = (org, dir) => { rc.set(org, dir.clone().normalize()); rc.far = 80; const all = []; for (const o of meshes) { if (!chain(o)) continue; const hs = []; (o.isInstancedMesh ? o.raycast : T.Mesh.prototype.raycast).call(o, rc, hs); for (const h of hs) if (solid(h)) all.push(h); } all.sort((p, q) => p.distance - q.distance); return all[0] || null; };
    const STRICT = new Set(["cellar-door", "stair-foot-drain", "light-stairwell"]);
    const nodeAt = (pt) => { const n = a.systems.nodes.find((q) => q.box && pt.x > q.box[0] - 0.04 && pt.x < q.box[3] + 0.04 && pt.y > q.box[1] - 0.04 && pt.y < q.box[4] + 0.04 && pt.z > q.box[2] - 0.04 && pt.z < q.box[5] + 0.04); return n ? n.id : null; };   // the services things are batched: the thing is found by its box
    const allowed = (h, strict) => { if (!h) return "sky"; const o = h.object, id = tid(o) || (/batch-svc/.test(group(o)) ? nodeAt(h.point) : null); if (under(o, a.basement.outsideGroup)) return "ok"; if (id && (!strict || STRICT.has(id))) return "ok"; if (!strict && under(o, a.basement.interiorGroup)) return "ok"; return "BLOCK:" + group(o).slice(0, 80); };
    // from above: a grid over the clear width of the stairwell, straight down, from 2 m up (the eaves of the roof, 4 m up, and the shutters of the window, out to x 12.13, are the house)
    for (let x = E.landing.x0 + 0.27; x <= E.head.x - 0.05; x += 0.35) for (const y of [E.y0 + 0.1, E.axisY, E.y1 - 0.1]) { const h = first(new V3(x, y, 2.0), new V3(0, 0, -1)); out.above.push({ x: +x.toFixed(2), y, z: h ? +h.point.z.toFixed(3) : null, what: allowed(h, true), g: h ? group(h.object).slice(0, 60) : null }); }
    // from inside, through the open door: level and rising rays from a point in front of it
    const org = new V3(DR.opening.rect[0] - 2.5, (DR.opening.rect[1] + DR.opening.rect[3]) / 2, -2.2);
    for (const dy of [-0.3, 0, 0.3]) for (const dz of [-0.2, 0, 0.2, 0.5, 0.9, 1.4]) { const tgt = new V3(DR.opening.rect[2] + 0.4, org.y + dy * 1.3, org.z + dz * 2.6), h = first(org, tgt.clone().sub(org)); out.below.push({ dy, dz, x: h ? +h.point.x.toFixed(2) : null, z: h ? +h.point.z.toFixed(2) : null, what: allowed(h) }); }
    // from the garden, through the open door: from a point east of the head, 1.7 m up, at the door's opening and along the stairwell
    const eye = new V3(E.head.x + 0.6, E.axisY, 1.7);   // at the mouth of the stairwell: from further out the rim of the ground hides the foot of the door
    for (const ty of [0.95, 1.3, 1.65]) for (const tz of [-2.9, -2.0, -1.2]) { const tgt = new V3(DR.opening.rect[2] - 0.05, ty, tz), h = first(eye, tgt.clone().sub(eye)); out.garden.push({ ty, tz, x: h ? +h.point.x.toFixed(2) : null, z: h ? +h.point.z.toFixed(2) : null, what: allowed(h), g: h ? group(h.object).slice(0, 60) : null }); }
    // pixels: the treads seen from above are concrete, never terrain green or sky (render, read the buffer in the same task)
    a.camera.position.set(E.head.x - 1.2, E.axisY, 7); a.controls.target.set(E.head.x - 1.2, E.axisY, -1); a.controls.update(); a.camera.updateMatrixWorld(true); a.renderNow();
    const gl = a.renderer.getContext(), W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, buf = new Uint8Array(4);
    const px = (x, y, z) => { const p = new V3(x, y, z).project(a.camera), sx = Math.round((p.x * 0.5 + 0.5) * W), sy = Math.round((p.y * 0.5 + 0.5) * H); a.renderNow(); gl.readPixels(Math.min(W - 1, Math.max(0, sx)), Math.min(H - 1, Math.max(0, sy)), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf); return [buf[0], buf[1], buf[2], sx, sy]; };
    const sample = E.treads.filter((t, i) => i % 2 === 0).map((t) => px((t.x0 + t.x1) / 2, E.axisY, t.z)).concat([px(E.landing.x0 + 0.5, E.axisY - 0.2, E.landing.zTop)]);
    out.pixels = sample.map((p) => p.slice(0, 3).join(","));
    out.pixelBad = sample.filter((p) => (p[1] > p[0] + 14 && p[1] > p[2] + 14) || (p[2] > p[0] + 22 && p[2] > p[1] + 8)).length;   // terrain green, or sky blue
    out.calls = a.renderer.info.render.calls; out.quality = a.getQuality();
    return out;
  }, { q, openDoor, scenOff, E, DR });
  const PR = [];
  for (const q of ["low", "medium", "high"]) for (const openDoor of [false, true]) {
    const r = await probe(q, openDoor); PR.push(r);
    const tag = `${q}-${openDoor ? "open" : "closed"}`;
    await shot(`above-${tag}`, [E.head.x - 1.0, E.axisY + 0.01, 7.5], [E.head.x - 1.0, E.axisY, -1.5], q);
    await shot(`oblique-${tag}`, [E.head.x + 4.5, -2.5, 4.5], [E.head.x - 2, E.axisY, -1.2], q);
    if (openDoor) {
      await shot(`garden-through-door-${q}`, [E.head.x + 3.5, E.axisY, 1.7], [DR.opening.rect[2], E.axisY, -2.0], q);
      await ev(() => { const a = window.reteBuilding; a.basement.show(true); });
      await shot(`inside-to-door-${q}`, [DR.opening.rect[0] - 3.0, E.axisY, -1.4], [DR.opening.rect[2] + 1.0, E.axisY, -2.3], q);
      await ev(() => { window.reteBuilding.basement.show(null); });
    }
  }
  { const r = await probe("medium", false, true); PR.push(r); await shot("above-scenery-off-medium", [E.head.x - 1.0, E.axisY + 0.01, 7.5], [E.head.x - 1.0, E.axisY, -1.5], "medium"); await ev(() => window.reteBuilding.scenery.set({ on: true })); }   // the scenery off: the plain ground plane and the lawn plate of the model are what covers the ground
  notes.opaque = PR.map((r) => ({ q: r.q, open: r.openDoor, calls: r.calls, above: r.above.filter((x) => x.what !== "ok").length, below: r.below.filter((x) => x.what !== "ok").length, garden: r.garden.filter((x) => x.what !== "ok").length, pixelBad: r.pixelBad }));
  for (const r of PR) {
    const tag = `quality ${r.q}, door ${r.openDoor ? "open" : "closed"}${r.scenOff ? ", scenery off" : ""}`;
    check(r.above.length >= 30 && r.above.every((x) => x.what === "ok" && x.z != null), `from above down the stairwell the first solid thing is the stair, the walls or the door, never an opaque block (${tag}): ` + J(r.above.filter((x) => x.what !== "ok" || x.z == null).slice(0, 4)));
    // the surface met is the stair's: at a tread the z is the tread's top, at the landing the landing's top
    const stairZ = (x) => { if (x < E.landing.x1) return E.landing.zTop; const t = E.treads.find((q) => x >= q.x0 - 1e-6 && x < q.x1 + 1e-6); return t ? t.z : null; };
    const bad = r.above.filter((p) => { const z = stairZ(p.x); return z == null || (p.y !== E.axisY ? false : Math.abs(p.z - z) > 0.012); });
    check(bad.length === 0, `a ray down the axis of the stairwell meets the treads and the landing at their tops (${tag}): ` + J(bad.slice(0, 4)));
    check(r.below.every((x) => x.what === "ok" || x.what === "sky") && r.below.every((x) => x.what !== "sky" || r.openDoor), `rays from inside towards the door meet the cellar, the door or the stairwell, never the terrain or the ground (${tag}): ` + J(r.below.filter((x) => x.what.startsWith("BLOCK")).slice(0, 4)));
    check(r.garden.every((x) => !x.what.startsWith("BLOCK")), `rays from the garden to the door meet the stair, the walls, the door or the cellar, never the terrain or the ground (${tag}): ` + J(r.garden.filter((x) => x.what.startsWith("BLOCK")).slice(0, 4)));
    check(r.pixelBad === 0, `seen from above the treads are concrete: no terrain green and no sky in the pixels (${tag}): ` + J([r.pixelBad, r.pixels]));
    check(r.calls <= DRAW_CALL_BUDGET + 60, `draw calls looking down the stairwell (${tag}): ${r.calls}`);
  }
  await ev(() => { const a = window.reteBuilding; a.setState("cellar-door", "closed"); a.setQuality("high"); });

  // ---- first person: from the garden down the outside stair, E on the door, in, across the whole room, back out, up
  const WK = await ev(async ({ E, DR, B }) => {
    const { a, sleep, W, face, drive, aim, key, goto, calls } = window.__b, out = {};
    await a.loadWalk(); await sleep(200);
    out.goDown = await a.basement.goDown(); await sleep(300); a.walk.leave && a.walk.leave(); await sleep(300);   // the inspector's button: first person at the head of the stair
    a.walk.enter({ x: E.head.x + 1.2, y: E.axisY, storey: 0, yaw: Math.PI / 2, lock: false }); await sleep(400);
    out.stairs = a.walk.stairs().map((s) => s.id); out.start = { ...a.walk.info() };
    // the guard holds: from the south, at the middle of the flight, towards the stairwell
    const gx = (E.landing.x0 + E.landing.x1) / 2 + 0.1;   // over the landing: the flight's own keep-out zone does not reach there, only the guard holds
    a.walk.teleport(gx, -0.8, { storey: 0 }); await sleep(150);
    const gs = await drive("w", () => face(0, 1), null, 2500); out.guardS = gs[gs.length - 1];
    a.walk.teleport(gx, 2.9, { storey: 0 }); await sleep(150);
    const gn = await drive("w", () => face(0, -1), null, 2500); out.guardN = gn[gn.length - 1];
    // down: W held, along the flight, from the garden
    a.walk.teleport(E.head.x + 1.2, E.axisY, { storey: 0, yaw: Math.PI / 2 }); await sleep(150);
    const d = await drive("w", () => face(-1, 0), (w, o) => w.storey === -1 && o.length > 20 && Math.abs(o[o.length - 1][3] - o[o.length - 20][3]) < 1e-4 && w.x < E.landing.x1 + 0.6, 40000);
    out.down = { frames: d.length, ms: d[d.length - 1][0], start: d[0], end: d[d.length - 1], storeys: d.map((s) => s[4]).filter((s, i, arr) => i === 0 || s !== arr[i - 1]), maxRise: Math.max(0, ...d.slice(1).map((s, i) => s[3] - d[i][3])), maxDrop: Math.max(0, ...d.slice(1).map((s, i) => d[i][3] - s[3])), levels: new Set(d.map((s) => s[3].toFixed(2))).size };
    const i1 = a.walk.info(); out.below = { storey: i1.storey, z: i1.z, visible: a.basement.visible(), why: a.basement.why(), door: a.getState("cellar-door") };
    // the landing: the stair walls hold, the closed door holds
    const w1 = await drive("w", () => face(0, 1), null, 2000); out.wallN = w1[w1.length - 1];
    a.walk.teleport(E.landing.x0 + 0.6, E.axisY, { storey: -1 }); await sleep(100);
    const w2 = await drive("w", () => face(0, -1), null, 2000); out.wallS = w2[w2.length - 1];
    a.walk.teleport(E.landing.x0 + 0.7, E.axisY, { storey: -1 }); await sleep(100);
    const dc = await drive("w", () => face(-1, 0), null, 2500); out.doorClosed = { end: dc[dc.length - 1], state: a.getState("cellar-door") };
    // E on the door opens it; the leaf swings; then W through it
    a.walk.teleport(E.landing.x0 + 0.7, E.axisY, { storey: -1 }); await sleep(100);
    aim(DR.opening.rect[2], E.axisY, -2.0); await sleep(150); out.aimed = a.walk.target(700, 430);
    key("e"); key("e", false); for (let i = 0; i < 30 && a.basement.door().angle < 89.9; i++) await sleep(100);
    out.door = { state: a.getState("cellar-door"), angle: a.basement.door().angle, visible: a.basement.visible(), why: a.basement.why() };
    const into = await goto(DR.opening.rect[0] - 1.2, E.axisY, 0.3, 8000); out.into = into;
    const i2 = a.walk.info(); out.inRoom = { roomId: i2.roomId, storey: i2.storey, mm: a.minimap.info() };
    out.calls = calls();
    // the whole room, to its far corners; the way is chosen round the columns, the beams are above the head
    const R = B.rooms[0].polygon, x0 = R[0][0] + 0.55, y0 = R[0][1] + 0.55, x1 = R[1][0] - 0.55, y1 = R[2][1] - 0.55;
    out.legs = [];
    for (const [name, x, y] of [["east, middle", 10.4, 2.6], ["north-east corner", x1, y1], ["north-west corner", x0, y1], ["south-west corner", x0, y0], ["west, middle", 1.2, 3.0], ["south-east of the plant", 10.4, 2.0], ["the door", DR.opening.rect[0] - 0.9, E.axisY]]) { const g = await goto(x, y, 0.35, 30000); out.legs.push({ name, want: [x, y], ...g }); }
    { const g = await goto(DR.opening.rect[0] - 0.5, E.axisY, 0.08, 8000); out.legs.push({ name: "in line with the door", want: [DR.opening.rect[0] - 0.5, E.axisY], ...g }); }   // the opening is 0.80 m clear between the jambs: the body is steered onto its axis
    // the open door lets through, out again and up the stair
    const u = await drive("w", () => { const w = W(); face(1, Math.max(-0.5, Math.min(0.5, (E.axisY - w.y) * 3))); }, (w, o) => w.storey === 0 && w.x > E.head.x + 0.3, 40000);
    out.up = { frames: u.length, end: u[u.length - 1], storeys: u.map((q) => q[4]).filter((q, i, arr) => i === 0 || q !== arr[i - 1]), maxDrop: Math.max(0, ...u.slice(1).map((q, i) => u[i][3] - q[3])), maxRise: Math.max(0, ...u.slice(1).map((q, i) => q[3] - u[i][3])) };
    const i3 = a.walk.info(); out.top = { storey: i3.storey, z: i3.z, x: i3.x };
    a.setState("cellar-door", "closed"); await sleep(1700);
    out.closedAgain = { visible: a.basement.visible(), stairs: a.walk.stairs().map((s) => s.id) };
    a.walk.leave && a.walk.leave(); await sleep(300);
    return out;
  }, { E, DR, B });
  notes.walk = { stairs: WK.stairs, down: WK.down && { frames: WK.down.frames, storeys: WK.down.storeys, levels: WK.down.levels, end: WK.down.end }, legs: WK.legs.map((l) => [l.name, l.dist]), up: WK.up && { storeys: WK.up.storeys, end: WK.up.end }, top: WK.top };
  const EYE = 1.65, FZ = B.storey.floorZ, GZ = E.toZ;
  check(WK.goDown && WK.goDown.active && WK.goDown.storey === 0 && Math.abs(WK.goDown.x - (E.head.x + 0.8)) < 0.3 && Math.abs(WK.goDown.y - E.axisY) < 0.3, "\"Go to the cellar stair\" puts the walker in the garden at the head of the outside stair: " + J(WK.goDown));
  check(WK.stairs.includes("cellar"), "the outside flight is registered for first person (it is outside: always there): " + J(WK.stairs));
  check(WK.guardS[2] < E.guard.posts[0].box[1] - 0.05 && WK.guardN[2] > E.guard.posts[E.guard.posts.length - 1].box[4] + 0.05, "the guard holds the walker at both sides of the stairwell: " + J([WK.guardS, WK.guardN]));
  check(WK.down.end[4] === -1 && Math.abs(WK.down.end[3] - (FZ + EYE)) < 0.04 && WK.down.end[1] < E.landing.x1 + 0.7 && J(WK.down.storeys) === "[0,-1]", "W walks from the garden down the 14 risers to the cellar floor, the storey changes once: " + J(WK.down));
  check(WK.down.maxRise < 0.003 && WK.down.maxDrop <= E.riseM + 0.04 && WK.down.levels >= 12, "going down the eye falls monotonically, never by more than a riser a frame, tread by tread: " + J(WK.down));
  check(WK.below.storey === -1 && WK.below.visible === true && (WK.below.why === "walker" || WK.below.why === "camera-below-ground") && WK.below.door === "closed", "below, with the door still closed, the walker is on storey -1 and the interior is drawn for them: " + J(WK.below));
  check(WK.wallN[2] < E.y1 + 0.001 && WK.wallN[2] > E.axisY && WK.wallS[2] > E.y0 - 0.001, "the retaining walls hold the walker on the landing: " + J([WK.wallN, WK.wallS]));
  check(WK.doorClosed.state === "closed" && WK.doorClosed.end[1] > DR.opening.rect[2] + 0.1, "the closed cellar door holds: " + J(WK.doorClosed));
  check(WK.door.state === "open" && WK.door.angle > 89 && WK.door.visible === true && WK.door.why !== null, "E on the door opens it, the leaf turns 90 degrees, the interior is drawn: " + J([WK.aimed, WK.door]));
  check(WK.into.dist < 0.4 && WK.inRoom.roomId === B.rooms[0].id && WK.inRoom.storey === -1 && WK.inRoom.mm.roomId === B.rooms[0].id, "W walks through the open door into the cellar room, on the minimap too: " + J([WK.into, WK.inRoom]));
  check(WK.legs.every((l) => l.dist < (l.name === "in line with the door" ? 0.1 : 0.45)), "the walker reaches the far corners of the room and the way back to the door: " + J(WK.legs.map((l) => [l.name, l.dist, l.end, l.near])));
  check(WK.up.end[4] === 0 && J(WK.up.storeys) === "[-1,0]" && WK.up.maxDrop < 0.003 && WK.up.end[1] > E.head.x + 0.3, "W walks back out and up the stair to the garden, the eye rises monotonically: " + J(WK.up));
  check(Math.abs(WK.top.z - (GZ + EYE)) < 0.15, "at the head of the stair the eye is at the garden's ground level plus the eye height: " + J([WK.top, GZ + EYE]));
  check(WK.closedAgain.visible === false && WK.closedAgain.stairs.includes("cellar"), "with the door closed again the interior is not drawn and the flight stays registered: " + J(WK.closedAgain));
  check(WK.calls <= DRAW_CALL_BUDGET + 80, "draw calls inside the cellar, in first person: " + WK.calls);
  check(errs.length === 0, "no page errors: " + J(errs.slice(0, 4)));

  // ---- the lights per switch group, and a query result that names the room and the door
  const HL = await ev(async () => {
    const { a, sleep, calls } = window.__b, out = {};
    const floor = (id) => a.scene.getObjectByName("basement-room-" + id);
    out.lights0 = a.basement.lights(); a.setState("sw-cellar-2", "on"); await sleep(400); a.basement.show(true); await sleep(200); out.lights1 = a.basement.lights(); a.basement.show(null); a.setState("sw-cellar-2", "off"); await sleep(300);
    out.before = { visible: a.basement.visible(), calls: calls() };
    const q = await import("/building/queries.js");
    const run = async (text) => { const j = await q.runSparql(text); a.showResult(Object.assign(q.toResult("t", j), { query: text, source: "custom" }), { open: false }); await sleep(500); a.renderNow(); return j; };
    const j = await run("PREFIX bot: <https://w3id.org/bot#> PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> SELECT ?r ?l WHERE { ?r a bot:Space ; rdfs:label ?l . FILTER(LANG(?l) = \"en\") }");
    const info = a.lastQueryInfo(), res = a.results.get();
    out.rooms = { rows: j.rows.length, matched: info.matched, picks: a.resultPicks.slice(), kinds: res.kinds, text: q.kindsText(res), visible: a.basement.visible(), why: a.basement.why(),
      floors: a.basement.rooms().map((r) => { const m = floor(r.id).material; return [r.id, +m.opacity.toFixed(2), m.color.getHexString()]; }) };
    const tr = [...document.querySelectorAll("#results tbody tr")].find((x) => /Cellar/.test(x.textContent));
    if (tr) { (tr.querySelector("td.ref") || tr).click(); await sleep(500); }
    const si = a.selectedInfo(); out.click = { sel: si && si.id, floor: floor("cellar").material.opacity, color: floor("cellar").material.color.getHexString() };
    a.clearSelection(); a.clearResult(); await sleep(400); a.renderNow();
    out.after = { visible: a.basement.visible(), opac: a.basement.rooms().map((r) => floor(r.id).material.opacity) };
    const j2 = await run("PREFIX cad: <https://w3id.org/rete/cad#> SELECT ?e WHERE { ?e cad:ifcClass \"IfcDoor\" }");
    out.door = { rows: j2.rows.length, matched: a.lastQueryInfo().matched, picks: a.resultPicks.slice(), visible: a.basement.visible(), why: a.basement.why() };
    a.clearResult(); await sleep(300);
    return out;
  });
  notes.highlight = HL;
  const ids = B.rooms.map((x) => x.id);
  check(HL.lights0.length === 3 && HL.lights0.every((l) => l.intensity === 0) && HL.lights1.find((l) => l.switch === "sw-cellar-2").intensity > 1 && HL.lights1.filter((l) => l.switch !== "sw-cellar-2").every((l) => l.intensity === 0), "three point lights, one per switch group: off at rest, the group of sw-cellar-2 lights when it is on and the others stay off: " + J([HL.lights0.map((l) => l.intensity), HL.lights1.map((l) => [l.switch, l.intensity])]));
  check(HL.before.visible === false && HL.rooms.visible === true && HL.after.visible === false, "the interior is drawn while a result names the room and is gone again when the result is cleared: " + J([HL.before.visible, HL.rooms.visible, HL.after.visible]));
  check(HL.rooms.rows === HL.rooms.matched + HL.rooms.picks.length && HL.rooms.matched === 7 && J(HL.rooms.picks.slice().sort()) === J(ids.slice().sort()) && HL.rooms.kinds.rooms === 8 && /8/.test(HL.rooms.text), "every row of the rooms query is highlighted, the 7 rooms of the house and the cellar (rows == matched + picks): " + J(HL.rooms));
  check(HL.rooms.floors.every((f) => f[1] > 0.3 && f[2] === "33d6ff") && HL.after.opac.every((o) => o === 0), "the cellar room's floor takes the result colour and loses it when the result is cleared: " + J([HL.rooms.floors, HL.after.opac]));
  check(HL.click.sel === "cellar" && HL.click.color === "ffd54a" && HL.click.floor > 0.3, "a click on the cellar row in Results selects the cellar room and lights it as selected: " + J(HL.click));
  check(HL.door.rows === 6 && HL.door.matched === 5 && J(HL.door.picks) === J(["cellar-door"]) && HL.door.visible === true, "the doors query highlights the cellar door as well as the 5 doors of the house, and draws the interior: " + J(HL.door));

  // ---- the WebMCP tool get_basement tells the new truth
  const MC = await ev(async () => { const a = window.reteBuilding, t = window.reteBuildingTools; try { const v = await t.call("get_basement", {}); return { v, why: a.basement.why() }; } catch (e) { return { err: String(e.message || e) }; } });
  notes.mcp = MC.v ? { keys: Object.keys(MC.v), rooms: MC.v.rooms && MC.v.rooms.length } : MC;
  check(MC.v && MC.v.designed === true && MC.v.rooms.length === 1 && MC.v.rooms[0].area === 107.16 && MC.v.outside && MC.v.outside.treads === 14 && MC.v.stair && MC.v.stair.risers === E.risers && MC.v.door && MC.v.door.id === "cellar-door" && MC.v.interiorDrawn === false && MC.v.terrain && J(MC.v.terrain.rect) === J(E.terrainOpening.rect) && MC.v.lights.length === 3 && !("hatch" in MC.v) && !("opening" in MC.v), "WebMCP get_basement: one room, the outside stair, the door, the terrain opening, the lights, no hatch and no opening in the ground slab: " + J(MC.err || Object.keys(MC.v || {})));

  // ---- Spanish
  const es = await open("es");
  const ES = await es.page.evaluate(async () => {
    const { a, sleep } = window.__b, rooms = a.basement.rooms();
    a.select(rooms[0].id, { focus: false }); await sleep(400); const insp = (document.querySelector(".basement-info") || {}).textContent || "";
    a.select("basement-outside", { focus: false }); await sleep(400); const outside = (document.querySelector(".basement-info") || {}).textContent || "";
    const acts = a.thingActions ? a.thingActions("cellar-door").map((x) => x.label) : null;
    return { names: rooms.map((r) => r.name), insp, outside, acts, door: a.svc.names.thing("cellar-door"), nm: a.basement.notModelled() };
  });
  notes.es = { names: ES.names, acts: ES.acts };
  check(/sótano/i.test(ES.names.join(" ")) && /puerta/i.test(ES.door), "Spanish: the names of the room and of the door: " + J([ES.names, ES.door]));
  check(/Diseñado/.test(ES.insp) && /Planta:/.test(ES.insp) && /no modelados/.test(ES.insp), "Spanish: the room's card: " + J(ES.insp.slice(0, 240)));
  check(/Contrahuellas:/.test(ES.outside) && /Barandilla:/.test(ES.outside) && /Pasamanos:/.test(ES.outside), "Spanish: the card of the outside stair: " + J(ES.outside.slice(0, 300)));
  check(ES.acts == null || ES.acts.some((s) => /puerta del sótano/i.test(s)), "Spanish: the door's verb: " + J(ES.acts));
  check(es.errs.length === 0, "Spanish: no page errors: " + J(es.errs.slice(0, 4)));

  const secs = (Date.now() - t0) / 1000;
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", seconds: +secs.toFixed(1), fails, notes }, null, 1));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
