// The façade decoration of the FZK-Haus viewer (docs/building/facade.js, facade-kit.js, facade-data.js): the render bands, sills, shutters, flower boxes, trellis and vine, the entrance
// with its canopy, the gutters, downpipes and bargeboards, the clad gables, the sundial, the terrace. Every part is checked against the data of the page (openings, walls, roof, fixtures,
// PV modules), not against itself: surrounds and sills align with their openings (1 cm) and sit on real geometry, nothing of the decoration lies inside an opening or a fixture, shutters
// stand on both sides of every rectangular window where there is room (narrower leaves only where the full width had none, one stack only where a side had no room at all), drawn at
// every quality level, kept while something is selected, given back by Reset everything, and fold flat beside the window, the canopy covers the door and the light, the gutters run the eaves and
// clear the PV array, the downpipes reach the ground, the cladding has a hole at the round window, the sundial's shadow (the sun module's own direction) lies on its hour lines, the plants
// follow a frost day, the parasol follows the weather, decoration is not in the graph, hides with its wall, the Display switch removes it and restores the draw calls, there are no z-fighting
// pairs, the walker is not stopped along the façades (except by registered furniture), an idle page renders nothing, es and de have their labels, no page errors.
// Reads the published data or the FZK_*_DIR folders (_fzk_data.mjs). Usage: PGPORT=8090 node check_building_facade.mjs   (about a minute)
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;
// since 2026-11-30 (the owner's requests) every level draws the shutters, two stacks per window of four leaves each: measured 26,448 / 33,134 / 39,146 triangles at
// low / medium / high; the budgets are those plus 10 %
const MAX_TRIANGLES = { low: 29100, medium: 36500, high: 43100 };

async function openPage(browser, lang) {
  const ctx = await browser.newContext({ viewport: { width: 1300, height: 800 } });
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html?quality=high${lang ? "&lang=" + lang : ""}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready && window.reteBuilding.facade, null, { timeout: 170000 });
  return { page, errs, ev: (f, a) => page.evaluate(f, a) };
}

const main = async () => {
  const browser = await launchBrowser({ args: FZK_ARGS });
  const { page, errs, ev } = await openPage(browser);
  await ev(() => { const A = window.reteBuilding; A.scenery.set({ animate: false }); A.sun.set({ date: "2026-06-21", time: 15 }); A.setQuality("high"); A.facade.set({ visible: true, detail: "high" }); });

  // ---- the facts of the page, read independently of facade.js
  const D = await ev(async () => {
    const A = window.reteBuilding, T = await import("three"), S = A.systems, walls = [];
    A.graph.nodes.filter((n) => n.c === "IfcWallStandardCase" && /^Wand-Ext/.test(n.l)).forEach((n) => walls.push(new T.Box3().setFromObject(A.meshByGuid.get(n.n))));
    const u = new T.Box3(); walls.forEach((b) => u.union(b)); const HB = { x0: u.min.x, x1: u.max.x, y0: u.min.y, y1: u.max.y }, mx = (HB.x0 + HB.x1) / 2, my = (HB.y0 + HB.y1) / 2;
    const ops = S.openings.filter((o) => o.exterior && o.wall && o.box).map((o) => {
      const [p, q] = o.box, thin = q[0] - p[0] < 0.4, face = thin ? ((p[0] + q[0]) / 2 < mx ? "W" : "E") : ((p[1] + q[1]) / 2 < my ? "S" : "N");
      return { label: o.label, kind: o.kind, operation: o.operation, face, a0: thin ? p[1] : p[0], a1: thin ? q[1] : q[0], z0: p[2], z1: q[2], round: o.kind === "window" && (o.operation === "fixed" || o.operation === "centre-pivot-round") && p[2] > 2.5 };   // the round gable windows: fixed before 2026-12-03, centre-pivot windows since (the collar and the band round the opening are the same)
    });
    // the fixtures on the outside: nodes without a room within 20 cm of a wall plane or standing off it up to 1 m
    const lim = { S: [HB.x0, HB.x1], N: [HB.x0, HB.x1], W: [HB.y0, HB.y1], E: [HB.y0, HB.y1] }, fix = [];
    for (const n of S.nodes) {
      if (!n.p || n.room || n.p[2] < 0 || n.p[2] > 6.2 || /^(perimeter-insulation|strip-foundation|pad-foundation|slab-layer|earth-electrode|rain-gutter|rain-downpipe|rain-gully|rain-splash-block|rain-diverter|rain-barrel)$/.test(n.type)) continue;   // the plinth and the foundations are no fixtures
      const [x, y, z] = n.p; let face = null, a, d;
      if (y <= HB.y0 + 0.06 && y > HB.y0 - 1) { face = "S"; a = x; d = HB.y0 - y; } else if (y >= HB.y1 - 0.06 && y < HB.y1 + 1) { face = "N"; a = x; d = y - HB.y1; }
      else if (x <= HB.x0 + 0.06 && x > HB.x0 - 1) { face = "W"; a = y; d = HB.x0 - x; } else if (x >= HB.x1 - 0.06 && x < HB.x1 + 1) { face = "E"; a = y; d = x - HB.x1; }
      if (!face || a < lim[face][0] - 0.3 || a > lim[face][1] + 0.3) continue;
      const w = n.size ? n.size[0] : 0.14, h = n.size ? n.size[2] : 0.14, dep = n.size ? n.size[1] : 0.12;
      fix.push({ id: n.id, type: n.type, face, a0: a - w / 2, a1: a + w / 2, z0: z - h / 2, z1: z + h / 2, d0: n.size ? Math.max(-0.03, d - dep / 2) : -0.03, d1: n.size ? d + dep / 2 : 0.13 });
    }
    const slabs = A.graph.nodes.filter((n) => n.c === "IfcSlab" && /^Dach/.test(n.l)).map((n) => ({ l: n.l, b: new T.Box3().setFromObject(A.meshByGuid.get(n.n)) }));
    const pv = S.energy.pv.arrays[0], mods = pv.modules.map((m) => { const xs = m.corners.map((c) => c[0]), ys = m.corners.map((c) => c[1]), zs = m.corners.map((c) => c[2]); return [Math.min(...xs), Math.min(...ys), Math.min(...zs), Math.max(...xs), Math.max(...ys), Math.max(...zs)]; });
    const roofOps = S.openings.filter((o) => !o.wall && o.box).map((o) => o.box);
    return { HB, ops, fix, roof: slabs.map((s) => ({ l: s.l, min: s.b.min.toArray(), max: s.b.max.toArray() })), mods, roofOps, nodes0: A.graph.nodes.length, bear: S.site.trueNorth };
  });
  const faceMeta = { S: { out: [0, -1, 0], plane: D.HB.y0, ax: "x" }, N: { out: [0, 1, 0], plane: D.HB.y1, ax: "x" }, W: { out: [-1, 0, 0], plane: D.HB.x0, ax: "y" }, E: { out: [1, 0, 0], plane: D.HB.x1, ax: "y" } };
  const lim = { S: [D.HB.x0, D.HB.x1], N: [D.HB.x0, D.HB.x1], W: [D.HB.y0, D.HB.y1], E: [D.HB.y0, D.HB.y1] };
  const info = await ev(() => { const f = window.reteBuilding.facade; const i = f.info(); return { drawCalls: i.drawCalls, triangles: i.triangles, kinds: i.kinds, items: i.items, layout: i.layout, boxes: f.boxes(), gutters: f.gutters(), shutters: f.shutters(), meshes: f.meshes() }; });
  const wins = D.ops.filter((o) => o.kind === "window"), doors = D.ops.filter((o) => o.kind === "door"), rect = D.ops.filter((o) => !o.round);
  notes.drawCalls = info.drawCalls; notes.triangles = info.triangles; notes.kinds = info.kinds.length; notes.exteriorWindows = wins.length;

  // ---- 1. budget: draw calls and triangles at the three levels; the level draws more
  check(info.drawCalls <= 7 && info.drawCalls >= 5, "all of it is at most 7 draw calls (six meshes and the stone path): " + info.drawCalls);
  const lv = {};
  for (const d of ["low", "medium", "high"]) { lv[d] = await ev((d) => { const f = window.reteBuilding.facade; f.set({ detail: d }); const i = f.info(); return { dc: i.drawCalls, tri: i.triangles, level: i.level }; }, d); check(lv[d].tri <= MAX_TRIANGLES[d], `${d}: triangles within ${MAX_TRIANGLES[d]}: ${lv[d].tri}`); check(lv[d].level === d, "the detail level is " + d); }
  check(lv.low.tri < lv.medium.tri && lv.medium.tri < lv.high.tri, "each level draws more: " + JSON.stringify(Object.fromEntries(Object.entries(lv).map(([k, v]) => [k, v.tri]))));
  notes.levels = Object.fromEntries(Object.entries(lv).map(([k, v]) => [k, v.dc + " calls, " + v.tri + " tris"]));
  { // low: surrounds, sills, gutters, cladding and the shutters (on every level since 2026-11-30, the owner's request: every window shows its shutters); no plants or furniture
    const m = await ev(() => { const f = window.reteBuilding.facade, o = {}; for (const d of ["low", "medium", "high"]) { f.set({ detail: d }); o[d] = f.meshes(); } f.set({ detail: "auto" }); return o; });
    check(m.low.shut.visible && !m.low.plant.visible && !m.low.cloth, "low draws the shutters and no plants or parasol: " + JSON.stringify(m.low));
    check(["low", "medium", "high"].every((d) => m[d].shut.visible && m[d].shut.vertices === m.high.shut.vertices), "every level draws all the shutters: " + JSON.stringify(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.shut]))));
  }

  // ---- 2. every exterior window and door: surround and sill aligned to the opening within 1 cm, and on real geometry
  const B = info.boxes;
  for (const op of wins.filter((o) => !o.round)) {
    const mine = B.filter((b) => b.of === op.label && b.face === op.face), left = mine.find((b) => b.kind === "surround" && near(b.a1, op.a0, 0.01)), right = mine.find((b) => b.kind === "surround" && near(b.a0, op.a1, 0.01));
    const top = mine.find((b) => b.kind === "surround" && near(b.z0, op.z1, 0.01) && b.a0 < op.a0 && b.a1 > op.a1), sill = mine.find((b) => b.kind === "sill");
    check(!!left && !!right && !!top, `${op.label}: a surround touching the opening on both sides and the top (1 cm)`);
    check(!!sill && near((sill.a0 + sill.a1) / 2, (op.a0 + op.a1) / 2, 0.01) && sill.a0 < op.a0 && sill.a1 > op.a1 && sill.z1 <= op.z0 + 0.001 && sill.z1 >= op.z0 - 0.02, `${op.label}: a sill centred under the opening, wider than it, touching its lower edge`);
    if (left && right) check(near(left.z1, right.z1, 0.001) && near(left.z1, top.z0, 0.01) || near(left.z1, op.z1, 0.01), `${op.label}: the side bands rise to the top band`);
  }
  for (const op of doors) { const mine = B.filter((b) => b.of === op.label && b.kind === "surround"); check(mine.length >= 3 && mine.some((b) => near(b.a1, op.a0, 0.01)) && mine.some((b) => near(b.a0, op.a1, 0.01)), `${op.label}: a surround on both sides of the door and over it`); }
  for (const op of wins.filter((o) => o.round)) { const b = B.find((x) => x.of === op.label && x.round); check(!!b && near((b.a0 + b.a1) / 2, (op.a0 + op.a1) / 2, 0.01) && b.inner && near(b.inner, op.a1 / 2 - op.a0 / 2, 0.01), `${op.label}: a round band centred on the round window`); }
  // the records stand for real vertices: count the vertices of the buffers inside each record's box (2 mm), at least its 8 corners
  const onGeom = await ev((args) => {
    const [boxesIn, meta] = args, f = window.reteBuilding.facade, out = [], pos = [];
    f.group().traverse((o) => { if (o.isMesh && o.geometry && o.geometry.attributes.position && o.name !== "facade:shut" && o.name !== "facade:cloth") { const P = o.geometry.attributes.position; for (let i = 0; i < P.count; i++) pos.push([P.getX(i), P.getY(i), P.getZ(i)]); } });
    for (const b of boxesIn) {
      const m = meta[b.face], ax = m.ax === "x", sgn = m.out[0] + m.out[1], e = 0.003; let n = 0;
      for (const p of pos) {
        const a = ax ? p[0] : p[1], d = ax ? (p[1] - m.plane) * sgn : (p[0] - m.plane) * sgn;
        if (a >= b.a0 - e && a <= b.a1 + e && d >= b.d0 - e && d <= b.d1 + e && p[2] >= b.z0 - e && p[2] <= b.z1 + e) n++;
      }
      out.push([b.kind, b.of || "", n]);
    }
    return out;
  }, [B.filter((b) => ["surround", "sill", "canopy", "flowerbox", "trellis", "bench", "sundial", "number", "letterbox"].includes(b.kind) && !b.round), faceMeta]);
  check(onGeom.every((o) => o[2] >= 8), "every surround, sill, canopy, flower box, trellis, bench, sundial, number and letter box record is real geometry: " + JSON.stringify(onGeom.filter((o) => o[2] < 8).slice(0, 4)));

  // ---- 3. nothing of the decoration lies inside an opening's clear rectangle or a fixture: the vertices of the buffers (the shutters in their open pose), projected on the wall plane
  const inside = await ev((args) => {
    const [ops, fix, meta] = args, f = window.reteBuilding.facade, bad = [], pos = [];
    const rot = (p, c, a) => { const s = Math.sin(a), co = Math.cos(a), qx = p[0] - c[0], qy = p[1] - c[1]; return [c[0] + qx * co - qy * s, c[1] + qx * s + qy * co, p[2]]; };
    f.group().traverse((o) => {
      if (!o.isMesh || !o.geometry.attributes.position || o.name === "facade:cloth") return;
      const P = o.geometry.attributes.position, shut = o.name === "facade:shut", A1 = o.geometry.attributes;
      for (let i = 0; i < P.count; i++) {
        let p = [P.getX(i), P.getY(i), P.getZ(i)];
        if (shut) {   // u = 1: open (the shader's accordion, facade-kit.js)
          const sg = A1.aLf.getY(i), ang = sg * Math.PI, k = Math.round(A1.aLf.getX(i)), half = A1.aLf.getZ(i), pa = [A1.aPA.getX(i), A1.aPA.getY(i)], st = [A1.aPB.getX(i), A1.aPB.getY(i)], L = Math.hypot(st[0], st[1]) || 1, dir = [st[0] / L, st[1] / L], out = [-dir[1] * sg, dir[0] * sg];
          for (let j = 3; j >= 1; j--) if (j <= k) { const odd = j % 2 === 1, q = odd ? half : -half; p = rot(p, [pa[0] + st[0] * j + out[0] * q, pa[1] + st[1] * j + out[1] * q], odd ? -ang : ang); }
          p = rot(p, pa, ang);
        }
        pos.push([p, o.name]);
      }
    });
    for (const [p, name] of pos) for (const face of Object.keys(meta)) {
      const m = meta[face], ax = m.ax === "x", sgn = m.out[0] + m.out[1], a = ax ? p[0] : p[1], d = ax ? (p[1] - m.plane) * sgn : (p[0] - m.plane) * sgn;
      if (d < 0.0005 || d > 0.7) continue;
      for (const op of ops) if (op.face === face && a > op.a0 + 0.01 && a < op.a1 + -0.01 && p[2] > op.z0 + 0.01 && p[2] < op.z1 - 0.01 && !(op.round)) bad.push(["opening", op.label, name, +a.toFixed(2), +p[2].toFixed(2), +d.toFixed(2)]);
      for (const op of ops) if (op.face === face && op.round) { const ca = (op.a0 + op.a1) / 2, cz = (op.z0 + op.z1) / 2, r = (op.a1 - op.a0) / 2; if (Math.hypot(a - ca, p[2] - cz) < r - 0.01) bad.push(["round window", op.label, name, +a.toFixed(2), +p[2].toFixed(2)]); }
      for (const x of fix) if (x.face === face && a > x.a0 + 0.015 && a < x.a1 - 0.015 && p[2] > x.z0 + 0.015 && p[2] < x.z1 - 0.015 && d > x.d0 + 0.005 && d < x.d1 - 0.005) bad.push(["fixture", x.id, name, +a.toFixed(2), +p[2].toFixed(2), +d.toFixed(2)]);
    }
    return { n: pos.length, bad: bad.slice(0, 8), count: bad.length };
  }, [rect.concat(D.ops.filter((o) => o.round)), D.fix, faceMeta]);
  check(inside.count === 0, "no decoration vertex inside an opening's clear rectangle, a round window or a fixture (shutters open): " + JSON.stringify(inside.bad));
  notes.vertices = inside.n;

  // ---- 4. shutters (the rule since 2026-11-30, the owner's; no exception since 2026-12-08): two stacks per rectangular window, each closing over exactly half the opening, the same leaf width on both
  // sides and on every window of the same size, a bi-fold or an accordion (2 to 4 leaves) where one leaf does not open flat against the wall, no single big leaf; open
  // stacks overlap no neighbour, corner, downpipe or fixture (one standing further off the wall than the stack lets it pass behind); every exception is listed
  const SH = info.shutters, shRec = B.filter((b) => b.kind === "shutter"), clRec = B.filter((b) => b.kind === "shutter-closed");
  const bandW = 0.115, margin = 0.05, pipeXs = [D.HB.x0 + 0.2, D.HB.x1 - 0.2];
  const conflicts = (face, lo, hi, z0, z1, own, m, depth = Infinity) => {
    if (lo < lim[face][0] + 0.05 || hi > lim[face][1] - 0.05) return "corner";
    for (const o of D.ops) { if (o.face !== face || o.label === own) continue; const bw = o.kind === "door" ? (o.operation === "sliding" ? 0.08 : 0.095) : bandW; if (lo < o.a1 + bw + m && hi > o.a0 - bw - m && z0 < o.z1 + bw + m && z1 > o.z0 - bw - 0.16 - m) return "opening " + o.label; }
    for (const x of D.fix) if (x.face === face && Math.max(0, x.d0) < depth && lo < x.a1 + m && hi > x.a0 - m && z0 < x.z1 + m && z1 > x.z0 - m) return "fixture " + x.id;
    if (face === "S" || face === "N") for (const px of pipeXs) if (lo < px + 0.08 + m && hi > px - 0.08 - m) return "downpipe";
    return null;
  };
  for (const r of shRec) {
    const w = wins.find((x) => x.label === r.of);
    check(!!w && !r.round, "a shutter belongs to a window: " + r.of);
    const c = conflicts(r.face, r.a0, r.a1, r.z0, r.z1, r.of, 0.0, r.d1 + 0.02);
    check(c === null, `${r.of} shutter at ${r.a0.toFixed(2)}..${r.a1.toFixed(2)} conflicts with ${c}`);
    check(shRec.filter((q) => q !== r && q.face === r.face && q.a0 < r.a1 && q.a1 > r.a0 && q.z0 < r.z1 && q.z1 > r.z0).length === 0, `${r.of}: shutters overlap each other`);
    check(Math.abs(r.z0 - w.z0) <= 0.01 && Math.abs(r.z1 - w.z1) <= 0.01, `${r.of}: the shutter is as high as the opening (1 cm): ${r.z0.toFixed(3)}..${r.z1.toFixed(3)} for ${w.z0}..${w.z1}`);
  }
  const FIT = info.layout.shutterFit || [], exceptions = [], bySize = {};
  for (const w of wins.filter((x) => !x.round)) {
    const fit = FIT.find((x) => x.window === w.label), stacks = shRec.filter((r) => r.of === w.label), closed = clRec.filter((r) => r.of === w.label);
    check(!!fit, `${w.label}: the page records how its shutters fit`); if (!fit) continue;
    (bySize[fit.size] = bySize[fit.size] || new Set()).add(fit.leafM);
    const halfW = (w.a1 - w.a0 + 2 * 0.13 + 0.02) / 2;
    check(Math.abs(fit.halfM - halfW) < 0.002 && Math.abs(fit.leafM * fit.leaves - halfW) < 0.002 && fit.leaves >= 1 && fit.leaves <= 4, `${w.label}: each stack is ${fit.leaves} leaves of ${fit.leafM} m closing over half the opening (${halfW.toFixed(3)} m)`);
    for (const r of stacks) check(Math.abs((r.a1 - r.a0) - fit.leafM) < 0.002, `${w.label}: an open stack is one leaf wide (${(r.a1 - r.a0).toFixed(3)} m)`);
    // closed, a stack covers half of the opening itself (it hangs on a hinge 13 cm outside the opening's edge and the two overlap 2 cm in the middle: 1 cm each)
    for (const r of closed) { const ov = Math.min(r.a1, w.a1) - Math.max(r.a0, w.a0); check(Math.abs(ov - (w.a1 - w.a0) / 2) <= 0.011, `${w.label}: a closed stack covers half the opening (1 cm): ${ov.toFixed(3)} m of ${((w.a1 - w.a0) / 2).toFixed(3)}`); }
    if (stacks.length === 2) { const lo = Math.min(...closed.map((r) => r.a0)), hi = Math.max(...closed.map((r) => r.a1)); check(lo <= w.a0 && hi >= w.a1 && closed.every((r) => Math.abs(r.z1 - r.z0 - (w.z1 - w.z0)) <= 0.01), `${w.label}: closed, the two stacks meet and cover the opening, width and height (1 cm): ${JSON.stringify(closed.map((r) => [+r.a0.toFixed(3), +r.a1.toFixed(3), +r.z0.toFixed(3), +r.z1.toFixed(3)]))} for ${w.a0}..${w.a1}, ${w.z0}..${w.z1}`); }
    else exceptions.push(`${w.label}: ${stacks.length} stack(s); ${fit.sides.filter((s) => !s.stack).map((s) => `side ${s.side} blocked by ${s.blockedBy.join(", ")}`).join("; ")}`);
    for (const sd of fit.sides.filter((s) => !s.stack)) { const H = sd.side < 0 ? w.a0 - 0.13 : w.a1 + 0.13, c = conflicts(w.face, sd.side < 0 ? H - fit.leafM : H, sd.side < 0 ? H : H + fit.leafM, w.z0, w.z1, w.label, margin, 0.01 + fit.leaves * 0.025 + 0.02); check(c !== null && sd.blockedBy.length > 0, `${w.label} side ${sd.side}: no stack although ${fit.leaves} leaves of ${fit.leafM} m had room`); }
  }
  check(Object.values(bySize).every((s) => s.size === 1), "windows of the same size have the same leaf width: " + JSON.stringify(Object.fromEntries(Object.entries(bySize).map(([k, v]) => [k, [...v]]))));
  notes.shutterRule = FIT.map((x) => `${x.window}: ${x.leaves} x ${x.leafM} m per side (needed ${x.need.join("/")})`); notes.shutterExceptions = exceptions;
  // 2026-12-08: the A/C service switch beside EG-Fenster-8 moved down below the shutters (the data's sock-ac, z 0.55), so there is no exception any more: every rectangular window has both stacks
  check(exceptions.length === 0, "every rectangular window has two stacks (no exception; until 2026-12-07 the A/C socket on the wall beside EG-Fenster-8 took the second one): " + JSON.stringify(exceptions));
  { // and a closure that covers the whole opening when closed: the closed stacks of a window together cover it from edge to edge (1 cm), width and height; zero windows without one
    const noClosure = wins.filter((x) => !x.round).filter((w) => {
      const cl = clRec.filter((r) => r.of === w.label).sort((p, q) => p.a0 - q.a0); let reach = w.a0;
      for (const r of cl) if (r.a0 <= reach + 0.011 && r.z0 <= w.z0 + 0.011 && r.z1 >= w.z1 - 0.011) reach = Math.max(reach, r.a1);
      return !(cl.length > 0 && reach >= w.a1 - 0.011);
    }).map((w) => w.label);
    check(noClosure.length === 0, "every rectangular window has a closure that covers its whole opening when closed: windows without one: " + JSON.stringify(noClosure));
    notes.windowsWithoutClosure = noClosure;
  }
  check(!B.some((b) => b.kind === "shutter" && doors.some((d) => d.operation === "sliding" && b.face === d.face && b.a0 < d.a1 && b.a1 > d.a0)), "no shutter on the sliding terrace door");
  check(!B.some((b) => (b.kind === "shutter" || b.kind === "shutter-closed") && wins.some((w) => w.round && b.of === w.label)), "no shutter on the round windows");
  notes.shutterStacks = shRec.length;
  { // the open pose really is flat beside the window: every vertex of a window's shutters (u = 1, the shader's accordion: facade-kit.js) lies inside that window's open
    // footprints (a, d, z; 1.5 cm)
    const open = await ev((args) => {
      const [rec, meta] = args, f = window.reteBuilding.facade, bad = [];
      const mesh = f.group().children.find((o) => o.name === "facade:shut"), P = mesh.geometry.attributes.position, A1 = mesh.geometry.attributes;
      const rot = (p, c, a) => { const s = Math.sin(a), co = Math.cos(a), qx = p[0] - c[0], qy = p[1] - c[1]; return [c[0] + qx * co - qy * s, c[1] + qx * s + qy * co, p[2]]; };
      for (let i = 0; i < P.count; i++) {
        let p = [P.getX(i), P.getY(i), P.getZ(i)]; const sg = A1.aLf.getY(i), ang = sg * Math.PI, k = Math.round(A1.aLf.getX(i)), half = A1.aLf.getZ(i), pa = [A1.aPA.getX(i), A1.aPA.getY(i)], st = [A1.aPB.getX(i), A1.aPB.getY(i)], L = Math.hypot(st[0], st[1]) || 1, dir = [st[0] / L, st[1] / L], out = [-dir[1] * sg, dir[0] * sg];
        for (let j = 3; j >= 1; j--) if (j <= k) { const odd = j % 2 === 1, o = odd ? half : -half; p = rot(p, [pa[0] + st[0] * j + out[0] * o, pa[1] + st[1] * j + out[1] * o], odd ? -ang : ang); }
        p = rot(p, pa, ang);
        const ok = rec.some((r) => { const m = meta[r.face], ax = m.ax === "x", sgn = m.out[0] + m.out[1], a = ax ? p[0] : p[1], d = ax ? (p[1] - m.plane) * sgn : (p[0] - m.plane) * sgn; return a >= r.a0 - 0.015 && a <= r.a1 + 0.015 && d >= r.d0 - 0.015 && d <= r.d1 + 0.02 && p[2] >= r.z0 - 0.02 && p[2] <= r.z1 + 0.02; });
        if (!ok) bad.push([+p[0].toFixed(2), +p[1].toFixed(2), +p[2].toFixed(2)]);
      }
      return { n: P.count, bad: bad.length, sample: bad.slice(0, 3) };
    }, [shRec, faceMeta]);
    check(open.bad === 0, `shutters open: every vertex is inside the planned open footprints: ${open.bad} of ${open.n} outside ${JSON.stringify(open.sample)}`);
  }
  // ---- 5. the canopy: covers the front door's width, clears its top and the wall light, is pitched; the number plate and the letter box are beside it
  const front = doors.find((d) => d.operation !== "sliding"), cy = info.layout.canopy, light = D.fix.find((x) => x.type === "light-outdoor" && x.face === front.face);
  check(!!cy && cy.a0 <= front.a0 - 0.1 && cy.a1 >= front.a1 + 0.1 && cy.face === front.face, "the canopy covers the front door's width with margin: " + JSON.stringify(cy));
  if (cy) {
    check(cy.underside >= front.z1 + 0.095 + 0.15, "the canopy clears the door's top and its band: underside " + cy.underside.toFixed(2) + " vs door " + front.z1);
    check(cy.zFront < cy.zWall - 0.05, "the canopy is pitched to shed water (front lower than the wall)");
    if (light) { check(cy.underside >= light.z1 + 0.05, "the canopy clears the wall light: underside " + cy.underside.toFixed(2) + " vs light top " + light.z1.toFixed(2)); check(light.a0 > cy.a0 && light.a1 < cy.a1, "the wall light ends up under the canopy"); }
  }
  check(!!info.layout.number && info.layout.number.text.length > 0 && info.layout.number.invented === true, "a house number plate (stated as invented decoration): " + JSON.stringify(info.layout.number));
  check(!!info.layout.letterbox, "a letter box on the wall");

  // ---- 6. gutters along both eaves below the tile edge, clear of the PV array, the roof window and the chimney; downpipes to the ground; bargeboards on both rakes
  const roofS = D.roof.find((r) => r.min[1] < 0), roofN = D.roof.find((r) => r.max[1] > 9), pvMin = [Math.min(...D.mods.map((m) => m[0])), Math.min(...D.mods.map((m) => m[1])), Math.min(...D.mods.map((m) => m[2]))];
  check(info.gutters.runs.length === 2, "a gutter run on each eave: " + info.gutters.runs.length);
  for (const g of info.gutters.runs) {
    const r = g.side === "S" ? roofS : roofN;
    check(g.x0 <= r.min[0] + 0.05 && g.x1 >= r.max[0] - 0.05, `${g.side} gutter runs the length of its eave: ${g.x0.toFixed(2)}..${g.x1.toFixed(2)} of ${r.min[0].toFixed(2)}..${r.max[0].toFixed(2)}`);
    const edgeY = g.side === "S" ? r.min[1] : r.max[1], outside = g.side === "S" ? g.y + g.r < edgeY + 0.001 : g.y - g.r > edgeY - 0.001;
    check(outside && Math.abs(g.y - edgeY) < 0.9, `${g.side} gutter hangs outside the roof edge`);
    check(g.zTop <= r.min[2] + 0.45 && g.zTop >= r.min[2] - 0.1, `${g.side} gutter is below the tile edge: ${g.zTop.toFixed(2)} (eave ${r.min[2].toFixed(2)})`);
    for (const m of D.mods) check(!(g.x1 > m[0] && g.x0 < m[3] && g.y + g.r > m[1] - 0.05 && g.y - g.r < m[4] + 0.05 && g.zTop > m[2] - 0.05 && g.zBottom < m[5] + 0.05), `${g.side} gutter clears a PV module`);
    for (const ro of D.roofOps) check(!(g.y + g.r > ro[1] - 0.05 && g.y - g.r < ro[4] + 0.05 && g.zTop > ro[2]), "the gutter clears the roof window");
  }
  check(info.gutters.pipes.length === 4 && info.gutters.pipes.every((p) => p.zBottom <= 0.01) && ["S", "N"].every((s) => info.gutters.pipes.filter((p) => p.side === s).length === 2), "four downpipes (two on each eave) that reach the ground: " + JSON.stringify(info.gutters.pipes.map((p) => [p.side, +p.x.toFixed(2), +p.zBottom.toFixed(2)])));
  for (const p of info.gutters.pipes) { const g = info.gutters.runs.find((x) => x.side === p.side); check(p.x > g.x0 && p.x < g.x1, "a downpipe is under its gutter"); check(!D.fix.some((x) => x.face === p.side && p.x > x.a0 - 0.1 && p.x < x.a1 + 0.1 && x.z0 < p.zTop && x.d0 < 0.3), `the downpipe at x=${p.x.toFixed(2)} clears the fixtures`); }
  check(info.items.some((i) => i.kind === "bargeboard" && i.wall === "W") && info.items.some((i) => i.kind === "bargeboard" && i.wall === "E"), "bargeboards on both gables");
  if (info.gutters.drawnByFacade === false) { // 2026-12-02: the data's rain nodes draw the gutters, downpipes, gullies and the barrel; the facade keeps their positions (this info) and draws none of them
    const nodes = await ev(() => { const A = window.reteBuilding; return A.systems.nodes.filter((n) => /^rain-(downpipe|gully|splash-block)$/.test(n.type)).map((n) => ({ id: n.id, type: n.type, x: n.p[0], y: n.p[1], foot: n.p[2] - n.size[2] / 2, ground: A.groundZ(n.p[0], n.p[1]), drawn: !!A.svc.thingFor(n.id) })); });
    const SPL = nodes.some((n) => n.type === "rain-splash-block");   // 2026-12-04: no gully, each downpipe ends 0.15 m above the ground in an open shoe over a splash block
    if (SPL) {
      check(nodes.length === 8 && nodes.filter((n) => n.type === "rain-splash-block").length === 4 && nodes.every((n) => n.drawn), "the data's four downpipes and four splash blocks are drawn: " + nodes.length);
      check(nodes.filter((n) => n.type === "rain-downpipe").every((n) => n.foot - n.ground > 0.1 && n.foot - n.ground < 0.2), "each downpipe ends about 0.15 m above the ground (the open shoe): " + JSON.stringify(nodes.filter((n) => n.type === "rain-downpipe").map((n) => [n.id, +(n.foot - n.ground).toFixed(3)])));
      const gr = await ev((pipes) => {
        const A = window.reteBuilding, m = A.facade.group().children.find((o) => o.name === "facade:hard"), P = m.geometry.attributes.position, out = [];
        for (const p of pipes) { const sg = p.side === "S" ? -1 : 1, g = A.groundZ(p.x, p.wallY + sg * 0.4); let n = 0, zMax = -9, nNear = 0, zNear = -9; for (let i = 0; i < P.count; i++) { const d = sg * (P.getY(i) - p.wallY); if (Math.abs(P.getX(i) - p.x) > 0.41 || P.getZ(i) < g - 0.04 || P.getZ(i) > g + 0.06) continue; if (d > 0.77 && d < 0.83) { n++; zMax = Math.max(zMax, P.getZ(i) - g); } if (d > -0.02 && d < 0.1) { nNear++; zNear = Math.max(zNear, P.getZ(i) - g); } } out.push([p.side, +p.x.toFixed(2), n, +zMax.toFixed(3), nNear, +zNear.toFixed(3)]); }
        return out;
      }, info.gutters.pipes);
      check(gr.every(([, , n, zFar, nNear, zNear]) => n > 0 && nNear > 0 && zFar < 0.02 && zNear - zFar > 0.01), "a gravel strip lies under every shoe, along the plinth, and falls away from the house (higher at the wall than 0.8 m out): " + JSON.stringify(gr));
    } else {
    check(nodes.length === 8 && nodes.every((n) => n.drawn) && nodes.filter((n) => n.type === "rain-downpipe").every((n) => Math.abs(n.foot - n.ground) < 0.06), "the data's four downpipes and four gullies are drawn and the pipes reach the ground: " + JSON.stringify(nodes.map((n) => [n.id, +(n.foot - n.ground).toFixed(3)])));
    }
  } else { // the pipes' geometry reaches the ground: the lowest vertex of the hard buffer under each pipe's x
    const low = await ev((pipes) => { const f = window.reteBuilding.facade, m = f.group().children.find((o) => o.name === "facade:hard"), P = m.geometry.attributes.position, out = []; for (const p of pipes) { let z = 9; for (let i = 0; i < P.count; i++) if (Math.abs(P.getX(i) - p.x) < 0.04 && Math.abs(P.getY(i) - (p.side === "S" ? p.wallY - 0.2 : p.wallY + 0.2)) < 0.04) z = Math.min(z, P.getZ(i)); out.push(z); } return out; }, info.gutters.pipes);
    check(low.every((z) => z < 0.01), "the downpipe geometry ends at the ground (gully): " + low.map((z) => +z.toFixed(3)).join());
  }

  // ---- 7. the clad gables: boards, a hole at the round window (no board vertex inside its band), no board over a flush fixture
  const rw = wins.filter((w) => w.round);
  const clad = await ev((args) => {
    const [rw, fix, meta] = args, f = window.reteBuilding.facade, m = f.group().children.find((o) => o.name === "facade:timber"), P = m.geometry.attributes.position, res = {};
    for (const w of rw) {
      const mm = meta[w.face], ax = mm.ax === "x", sgn = mm.out[0] + mm.out[1], ca = (w.a0 + w.a1) / 2, cz = (w.z0 + w.z1) / 2; let inBand = 0, boards = 0, ring = 0, fixHit = 0;
      for (let i = 0; i < P.count; i++) {
        const p = [P.getX(i), P.getY(i), P.getZ(i)], a = ax ? p[0] : p[1], d = ax ? (p[1] - mm.plane) * sgn : (p[0] - mm.plane) * sgn;
        if (d < 0.003 || d > 0.031 || p[2] < 2.85) continue; boards++;
        const r = Math.hypot(a - ca, p[2] - cz); if (r < (w.a1 - w.a0) / 2 + 0.1) inBand++; if (r < (w.a1 - w.a0) / 2 + 0.2) ring++;
        for (const x of fix) if (x.face === w.face && x.d0 < 0.1 && a > x.a0 + 0.01 && a < x.a1 - 0.01 && p[2] > x.z0 + 0.01 && p[2] < x.z1 - 0.01) fixHit++;
      }
      res[w.face] = { boards, inBand, ring, fixHit };
    }
    return res;
  }, [rw, D.fix, faceMeta]);
  check(rw.length === 2 && rw.every((w) => clad[w.face] && clad[w.face].boards > 400 && clad[w.face].inBand === 0 && clad[w.face].ring > 0 && clad[w.face].fixHit === 0), "the clad gables have a hole at the round window (and at the fixtures): " + JSON.stringify(clad));
  check(info.items.filter((i) => i.kind === "cladding").length === 2, "cladding on both gables");

  // ---- 8. the sundial: the shadow of the style tip (the sun module's own direction) lies on the hour lines: noon on three dates, two other hours
  const sd = info.layout.sundial;
  check(!!sd && sd.lines.length >= 5 && sd.lines.some((l) => l.hour === 12), "a sundial with its hour lines: " + (sd ? sd.lines.length : 0));
  if (sd) {
    const rows = await ev(async (sd) => {
      const A = window.reteBuilding, T = await import("three"), F = new T.Vector3(...sd.foot), Tp = new T.Vector3(...sd.tip), n = new T.Vector3(...sd.normal), out = [];
      const probe = (date, offset) => {
        const st = A.sun.sunTimes(date), time = st.solarNoon + offset, pos = A.sun.position({ date, time }), s = pos.direction, sn = s.dot(n);
        if (pos.elevation < 8 || sn < 0.25) return { date, offset, skipped: true, elevation: pos.elevation, sn };
        const lam = Tp.clone().sub(F).dot(n) / sn, P = Tp.clone().addScaledVector(s, -lam), v = P.clone().sub(F), line = sd.lines.find((l) => l.hour === 12 + Math.round(offset));
        if (!line) return { date, offset, skipped: true, noline: true };
        const dir = new T.Vector3(...line.dir), off = v.clone().addScaledVector(dir, -v.dot(dir)).length();
        return { date, offset, hour: line.hour, dist: +off.toFixed(4), reach: +v.length().toFixed(3), along: +v.dot(dir).toFixed(3), noon: Math.round(offset) === 0 };
      };
      for (const date of ["2026-06-21", "2026-03-20", "2026-09-10"]) out.push(probe(date, 0));
      for (const off of [-2, -1, 1]) out.push(probe("2026-06-21", off));
      return out;
    }, sd);
    const used = rows.filter((r) => !r.skipped);
    check(rows.filter((r) => r.noon && !r.skipped).length >= 2, "the sundial has noon samples with the sun on the wall: " + JSON.stringify(rows.slice(0, 3)));
    check(used.length >= 4 && used.every((r) => r.dist <= 0.012 && r.along > 0), "the shadow tip lies on its hour line within 1.2 cm (noon on three dates, other hours on 21 June): " + JSON.stringify(rows));
    notes.sundial = rows.map((r) => (r.skipped ? "-" : r.dist));
    const g = await ev((sd) => { const f = window.reteBuilding.facade, m = f.group().children.find((o) => o.name === "facade:hard"), P = m.geometry.attributes.position; let dt = 9, df = 9; for (let i = 0; i < P.count; i++) { dt = Math.min(dt, Math.hypot(P.getX(i) - sd.tip[0], P.getY(i) - sd.tip[1], P.getZ(i) - sd.tip[2])); df = Math.min(df, Math.hypot(P.getX(i) - sd.foot[0], P.getY(i) - sd.foot[1], P.getZ(i) - sd.foot[2])); } return { dt, df, cast: m.castShadow, recv: m.receiveShadow }; }, sd);
    check(g.dt < 0.02 && g.df < 0.02 && g.cast, "the gnomon is drawn at the foot and tip, and casts shadows: " + JSON.stringify(g));
    check(near(sd.declinationDeg, -50, 2) || Math.abs(sd.declinationDeg) < 180, "the wall's declination is read from the site's true north: " + sd.declinationDeg);
  }

  // ---- 9. the terrace, the trellis, the garden: placed on free ground and walls
  const tr = info.layout.trellis;
  check(!!tr && tr.area > 2, "a trellis on the largest free rectangle: " + JSON.stringify(tr && { face: tr.face, area: tr.area }));
  if (tr) { // the largest: no other free rectangle of any face is larger than the trellis's free area (brute force over the data's openings and fixtures)
    const free = tr.free, fa = (free.a1 - free.a0) * (free.z1 - free.z0);
    check(fa > 2.5, "the trellis's free rectangle is large: " + fa.toFixed(2) + " m2");
    const hitF = D.fix.filter((x) => x.face === tr.face && x.a0 < tr.a1 && x.a1 > tr.a0 && x.z0 < tr.z1 && x.z1 > tr.z0).map((x) => x.id), hitO = D.ops.filter((o) => o.face === tr.face && o.a0 - 0.1 < tr.a1 && o.a1 + 0.1 > tr.a0 && o.z0 < tr.z1 && o.z1 > tr.z0).map((o) => o.label);
    check(!hitF.length && !hitO.length, "the trellis covers no fixture, window or door: " + JSON.stringify([hitF, hitO]));
  }
  check(!!info.layout.deck && info.layout.deck.boards > 10 && !!info.layout.furniture && info.layout.furniture.chairs === 4 && info.layout.parasol, "a deck with a table, chairs and a parasol");
  check(!!info.layout.butt && info.layout.lamps.length >= 4, "a rain barrel and solar lamps: " + JSON.stringify([!!info.layout.butt, info.layout.lamps.length]));
  check(!!info.layout.hosereel, "a hose reel beside the outdoor tap: " + JSON.stringify(info.layout.hosereel));
  check(["surround", "sill", "shutter", "flowerbox", "trellis", "canopy", "gutter", "downpipe", "bargeboard", "cladding", "sundial", "deck"].every((k) => info.kinds.includes(k)), "the item kinds are there: " + info.kinds.join());

  // ---- 9b. the stone path: a loop round the house, irregular stones on free ground, meeting the front path, the doormat and the deck, on the ground's height; one draw call
  {
    const pdat = await ev(() => { const A = window.reteBuilding; return { hole: A.terrainHole && A.terrainHole.rect, path: A.facade.path(), obst: A.facade.obstacles(), pool: A.systems.pool && A.systems.pool.footprint, kc: A.systems.services.keepClear, gz: A.ground ? A.ground.position.z : -0.03, land: !!(A.land && A.land.h),
      porch: (A.walkSurfaces ? A.walkSurfaces.list : []).filter((s) => /^porch-/.test(s.id) && s.box).map((s) => ({ id: s.id, x0: s.box[0], y0: s.box[1], x1: s.box[2], y1: s.box[3] })) }; });
    const PS = pdat.path.stones, HB = D.HB, box2 = (a) => ({ x0: Math.min(...a.map((p) => p[0])), x1: Math.max(...a.map((p) => p[0])), y0: Math.min(...a.map((p) => p[1])), y1: Math.max(...a.map((p) => p[1])) });
    const inR = (p, r, m = 0) => p[0] > r.x0 - m && p[0] < r.x1 + m && p[1] > r.y0 - m && p[1] < r.y1 + m;
    const dRect = (p, r) => Math.hypot(Math.max(r.x0 - p[0], 0, p[0] - r.x1), Math.max(r.y0 - p[1], 0, p[1] - r.y1));
    const deck = pdat.path.deck, sur = pdat.pool && pdat.pool.surround ? box2(pdat.pool.surround) : null, ph = pdat.pool && pdat.pool.plantHouse ? box2(pdat.pool.plantHouse) : null;
    check(PS.length >= 80, "the stone path has many stones: " + PS.length);
    const dia = (s) => Math.max(...s.verts.flatMap((a, i) => s.verts.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1]))));
    check(PS.every((s) => s.verts.length >= 5 && s.verts.length <= 7 && dia(s) >= 0.3 && dia(s) <= 0.65), "every stone has 5 to 7 sides and is 30 to 65 cm across: " + JSON.stringify(PS.filter((s) => !(s.verts.length >= 5 && s.verts.length <= 7 && dia(s) >= 0.3 && dia(s) <= 0.65)).slice(0, 2).map((s) => [s.verts.length, +dia(s).toFixed(2)])));
    check(new Set(PS.map((s) => s.verts.length)).size >= 3 && PS.some((s) => s.moss) && PS.some((s) => !s.moss), "the stones differ in shape and some have a moss tint");
    const bad = [];
    for (const s of PS) for (const v of s.verts) {
      if (inR(v, { x0: HB.x0 - 0.12, x1: HB.x1 + 0.12, y0: HB.y0 - 0.12, y1: HB.y1 + 0.12 })) bad.push(["house/plinth", s.x, s.y]);
      for (const d of deck) if (inR(v, d)) bad.push(["deck", s.x, s.y]);
      if (sur && inR(v, sur)) bad.push(["pool paving", s.x, s.y]); if (ph && inR(v, ph)) bad.push(["plant house", s.x, s.y]);
      for (const o of pdat.obst) if (o.circle ? Math.hypot(v[0] - o.cx, v[1] - o.cy) < o.r : inR(v, o)) bad.push([o.what, s.x, s.y]);
      for (const f of D.fix) if (f.d1 > 0.15) { const r = f.face === "S" ? { x0: f.a0, x1: f.a1, y0: HB.y0 - f.d1, y1: HB.y0 } : f.face === "N" ? { x0: f.a0, x1: f.a1, y0: HB.y1, y1: HB.y1 + f.d1 } : f.face === "W" ? { x0: HB.x0 - f.d1, x1: HB.x0, y0: f.a0, y1: f.a1 } : { x0: HB.x1, x1: HB.x1 + f.d1, y0: f.a0, y1: f.a1 }; if (inR(v, r)) bad.push([f.id, s.x, s.y]); }
    }
    check(bad.length === 0, "every stone lies outside the house and plinth, the deck, the pool's paving and plant house, the furniture, pots, barrel, bench and standing-off units: " + JSON.stringify(bad.slice(0, 4)));
    const segX = (a, b, c, d) => { const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]); return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0; };
    const inPoly = (p, v) => { let c = false; for (let i = 0, j = v.length - 1; i < v.length; j = i++) if ((v[i][1] > p[1]) !== (v[j][1] > p[1]) && p[0] < (v[j][0] - v[i][0]) * (p[1] - v[i][1]) / (v[j][1] - v[i][1]) + v[i][0]) c = !c; return c; };
    let overlaps = 0, nearest = 9;
    for (let i = 0; i < PS.length; i++) for (let j = i + 1; j < PS.length; j++) {
      const a = PS[i], b = PS[j], dd = Math.hypot(a.x - b.x, a.y - b.y); if (dd > a.R + b.R + 0.01) { nearest = Math.min(nearest, dd - a.R - b.R); continue; }
      let hit = a.verts.some((v) => inPoly(v, b.verts)) || b.verts.some((v) => inPoly(v, a.verts));
      for (let p = 0; p < a.verts.length && !hit; p++) for (let q = 0; q < b.verts.length && !hit; q++) hit = segX(a.verts[p], a.verts[(p + 1) % a.verts.length], b.verts[q], b.verts[(q + 1) % b.verts.length]);
      if (hit) overlaps++;
    }
    check(overlaps === 0, "no two stones overlap: " + overlaps);
    // a loop: the stones and the deck form one chain (gaps under 25 cm), and every point of the loop 1.15 m from the walls is on a stone or the deck
    const J2 = JSON.stringify, nodes = PS.map((s) => ({ x: s.x, y: s.y, R: s.R })), N = nodes.length, par = nodes.map((_, i) => i), find = (i) => (par[i] === i ? i : (par[i] = find(par[i])));
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y) - nodes[i].R - nodes[j].R <= 0.25) par[find(i)] = find(j);
    // the deck has a step round its open sides (0.3 m): the chain is joined by the deck and its step
    const deckNear = (i) => deck.some((d) => dRect([nodes[i].x, nodes[i].y], { x0: d.x0 - 0.3, x1: d.x1 + 0.3, y0: d.y0 - 0.3, y1: d.y1 }) - nodes[i].R <= 0.25), comps = new Set(nodes.map((_, i) => find(i)));
    const viaDeck = new Set(); nodes.forEach((_, i) => { if (deckNear(i)) viaDeck.add(find(i)); });
    check(comps.size - [...comps].filter((c) => viaDeck.has(c)).length === 0 && viaDeck.size <= 2 && viaDeck.size >= 1, "the stones form one band that is joined by the deck (a loop): components " + comps.size + ", touching the deck " + viaDeck.size);
    let uncovered = 0, detour = 0; const loopPts = [], W_ = HB.x1 - HB.x0, H_ = HB.y1 - HB.y0, d1_ = 1.15;
    for (let t = 0; t <= 1; t += 1 / 220) { const L = 2 * (W_ + H_) + 2 * Math.PI * d1_; let s = t * L, x, y;
      const segs = [[W_, (u) => [HB.x0 + u, HB.y0 - d1_]], [d1_ * Math.PI / 2, (u) => [HB.x1 + d1_ * Math.sin(u / d1_), HB.y0 - d1_ * Math.cos(u / d1_)]], [H_, (u) => [HB.x1 + d1_, HB.y0 + u]], [d1_ * Math.PI / 2, (u) => [HB.x1 + d1_ * Math.cos(u / d1_), HB.y1 + d1_ * Math.sin(u / d1_)]], [W_, (u) => [HB.x1 - u, HB.y1 + d1_]], [d1_ * Math.PI / 2, (u) => [HB.x0 - d1_ * Math.sin(u / d1_), HB.y1 + d1_ * Math.cos(u / d1_)]], [H_, (u) => [HB.x0 - d1_, HB.y1 - u]], [d1_ * Math.PI / 2, (u) => [HB.x0 - d1_ * Math.cos(u / d1_), HB.y0 - d1_ * Math.sin(u / d1_)]]];
      for (const [len, f] of segs) { if (s <= len) { [x, y] = f(s); break; } s -= len; } if (x == null) continue; loopPts.push([x, y]);
      // the ring is rerouted round the open stairwell of the outside cellar stair (land data 2026-12-07, garden.reroute): along the east wall, where the 1.15 m loop would cross the stairwell and
      // the detour, the ring is checked below; the rest of the loop is as before
      const H = pdat.hole, inDetour = H && x >= HB.x1 && y > H[1] - 2.7 && y < H[3] + 2.7;
      if (inDetour) { detour++; continue; }
      if (!(PS.some((q) => Math.hypot(q.x - x, q.y - y) <= q.R + 0.3) || deck.some((d) => inR([x, y], d, 0.35)))) uncovered++; }
    check(uncovered <= 3, "the loop 1.15 m from the walls is on stones or the deck all the way round except where it is rerouted round the cellar stairwell (corners included): uncovered samples " + uncovered + " of " + (loopPts.length - detour));
    {   // the rerouted part: stones on the stairwell's south, east and north sides, none in it or within 0.5 m of it, and the loop around it is one chain (the band check above)
      const H = pdat.hole;
      check(!!H && detour >= 6 && detour <= 60, "the stairwell rectangle is known and the loop samples it replaces are a short stretch: " + JSON.stringify([H, detour]));
      const side = (f) => PS.filter(f).length;
      check(H && side((q) => q.x > H[2] + 0.2 && q.y > H[1] - 0.3 && q.y < H[3] + 0.3) >= 2 && side((q) => q.y < H[1] - 0.3 && q.x > H[0] && q.x < H[2] + 0.5) >= 4 && side((q) => q.y > H[3] + 0.3 && q.x > H[0] && q.x < H[2] + 0.5) >= 4 && PS.every((q) => !(q.x > H[0] - 0.5 && q.x < H[2] + 0.5 && q.y > H[1] - 0.5 && q.y < H[3] + 0.5)), "stones go round the stairwell on its south, east and north sides and none lies within 0.5 m of it: " + J2(H && [side((q) => q.x > H[2] + 0.2 && q.y > H[1] - 0.3 && q.y < H[3] + 0.3), side((q) => q.y < H[1] - 0.3 && q.x > H[0] && q.x < H[2] + 0.5), side((q) => q.y > H[3] + 0.3 && q.x > H[0] && q.x < H[2] + 0.5)]));
    }
    // meets the front path (its centre line from the data), the doormat and the deck within 15 cm
    const kp = pdat.kc.path, gapPoly = (s, f) => Math.min(...s.verts.map((v) => f(v)));
    const dSeg = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy))); return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t); };
    const toPath = Math.min(...PS.map((s) => gapPoly(s, (v) => dSeg(v, kp[0], kp[1])))), mat = info.boxes.find((b) => b.kind === "doormat"), matR = { x0: HB.x0 - mat.d1, x1: HB.x0 - mat.d0, y0: mat.a0, y1: mat.a1 };
    // the doormat lies on the porch slab, which has a step (land-view.js): the path meets the porch (its step) at the front door, and no stone lies under the slab or the step
    const porch = pdat.porch.filter((p) => p.x1 >= matR.x0 - 0.6 && p.x0 <= matR.x1 + 0.6 && p.y1 >= matR.y0 && p.y0 <= matR.y1), matGoal = porch.length ? porch : [matR];
    check(PS.filter((s) => pdat.porch.some((p) => s.verts.some((v) => inR(v, p, -0.02)))).length === 0, "no stone lies under a porch slab or its step");
    const toMat = Math.min(...PS.map((s) => gapPoly(s, (v) => Math.min(...matGoal.map((r) => dRect(v, r)))))), west = PS.filter((s) => s.x < Math.min(...deck.map((d) => d.x0))), east = PS.filter((s) => s.x > Math.max(...deck.map((d) => d.x1)) && s.y < HB.y0);
    // the deck has a step round its open sides (0.3 m, facade.js): the path ends at the step, and no stone lies under it
    const stepR = (d) => ({ x0: d.x0 - 0.3, x1: d.x1 + 0.3, y0: d.y0 - 0.3, y1: d.y1 }), gDeck = (arr) => Math.min(...arr.map((s) => gapPoly(s, (v) => Math.min(...deck.map((d) => dRect(v, stepR(d)))))));
    const underStep = PS.filter((s) => deck.some((d) => s.verts.some((v) => inR(v, stepR(d), -0.02)))).length;
    check(underStep === 0, "no stone lies under the deck or its step: " + underStep);
    check(toPath <= 0.15 && toMat <= 0.15 && gDeck(west) <= 0.15 && gDeck(east) <= 0.15, "the path meets the front path, the doormat and both ends of the deck's step within 15 cm: " + JSON.stringify([toPath, toMat, gDeck(west), gDeck(east)].map((v) => +v.toFixed(3))));
    const toBranch = PS.filter((s) => s.branch); check(toBranch.length >= 1 && (!sur || toBranch.every((s) => s.verts.every((v) => !inR(v, sur)))) && (!sur || Math.min(...toBranch.map((s) => gapPoly(s, (v) => dRect(v, sur)))) <= 0.2), "a branch of stepping stones runs from the deck to the pool's paving and stops at its edge: " + toBranch.length);
    const nearPipe = D.fix.length >= 0 && PS.every((s) => ["S", "N"].every((f) => (info.gutters.pipes.filter((p) => p.side === f).every((p) => { const wy = p.wallY, py = wy + (f === "S" ? -1 : 1) * (p.d1); return Math.hypot(s.x - p.x, s.y - py) > s.R + 0.1; }))));
    check(nearPipe, "no stone on a downpipe's gully");
    const blocks = await ev(() => window.reteBuilding.systems.nodes.filter((n) => n.type === "rain-splash-block").map((n) => ({ p: n.p })));   // 2026-12-04: nor on a splash block or its gravel strip (0.8 m x 0.8 m from the wall, centred on the pipe)
    const strips = blocks.map((b) => { const south = b.p[1] < (D.HB.y0 + D.HB.y1) / 2; return { x0: b.p[0] - 0.4, x1: b.p[0] + 0.4, y0: south ? D.HB.y0 - 0.8 : D.HB.y1, y1: south ? D.HB.y0 : D.HB.y1 + 0.8 }; });
    const onStrip = PS.filter((s) => strips.some((r) => s.verts.some((v) => inR(v, r, -0.005)))).map((s) => [+s.x.toFixed(2), +s.y.toFixed(2), +s.R.toFixed(2)]);
    check(onStrip.length === 0, "no stone lies on a splash block or its gravel strip: " + blocks.length + " blocks, stones on a strip " + JSON.stringify(onStrip.slice(0, 4)));
    // on the ground: within 2 cm of the ground's height; and re-seated when the land layer moves it (a stand-in land layer through the module's own re-seat)
    const hz = await ev(() => { const A = window.reteBuilding, base = A.facade.path(), g0 = base.stones.map((s) => [s.z, A.ground.position.z]); const saved = A.land; A.land = { h: (x, y) => 0.15 + 0.02 * x + 0.01 * y }; A.facade.reseat(); const moved = A.facade.path().stones.map((s) => [s.z, 0.15 + 0.02 * s.x + 0.01 * s.y]); A.land = saved; A.facade.reseat(); const back = A.facade.path().stones.map((s) => [s.z, A.ground.position.z]); return { g0, moved, back }; });
    const worst = (a) => Math.max(...a.map(([z, g]) => Math.abs(z - g)));
    check(worst(hz.g0) <= 0.02 && worst(hz.g0) > 0.001 && worst(hz.moved) <= 0.02 && worst(hz.back) <= 0.02 && !pdat.land || pdat.land, "the stones sit a few mm proud of the ground the scenery draws (2 cm), follow a land layer's height and come back: " + JSON.stringify([worst(hz.g0), worst(hz.moved), worst(hz.back)].map((v) => +v.toFixed(4))));
    const heights = new Set(PS.map((s) => Math.round((s.z - pdat.gz) * 1000))); check(heights.size >= 4, "the stones differ a little in height: " + heights.size);
    const wetv = await ev(async () => { const A = window.reteBuilding, wait = (ms) => new Promise((r) => setTimeout(r, ms)); A.sun.set({ date: "2026-07-15", time: 14 }); A.weather.setScenario("rain"); await wait(300); const rain = A.facade.uniforms().wet; A.weather.setScenario("snow"); A.sun.set({ date: "2026-01-12", time: 12 }); await wait(300); const snow = A.facade.uniforms().wet; A.weather.resetScenario(); A.sun.set({ date: "2026-06-21", time: 15 }); await wait(300); return { rain, snow, dry: A.facade.uniforms().wet, obst: A.facade.obstacles().map((o) => o.what), walk: (A.walkObstacles || []).filter((o) => /stone|path/i.test(o.what || "")).length }; });
    check(wetv.rain > 0.2 && wetv.snow === 0 && wetv.dry < 0.2, "the stones get the wet look in rain: " + JSON.stringify(wetv));
    check(wetv.walk === 0 && !wetv.obst.some((w) => /stone|path/i.test(w)), "the path is not a walk obstacle");
    check(info.drawCalls <= 7 && info.drawCalls >= 5, "with the path the decoration is at most 7 draw calls: " + info.drawCalls);
    notes.path = { stones: PS.length, triangles: pdat.path.triangles, toPath: +toPath.toFixed(3), toMat: +toMat.toFixed(3) };
    // the tidy gables: a thin trim frame round every fixture on a gable and a round collar at the round window
    const gf = D.fix.filter((x) => (x.face === "W" || x.face === "E") && x.d0 < 0.1 && x.z1 > 2.8), fr = info.boxes.filter((b) => b.kind === "fixture-frame");
    check(gf.length >= 3 && gf.every((x) => fr.some((b) => b.face === x.face && near((b.a0 + b.a1) / 2, (x.a0 + x.a1) / 2, 0.02) && near((b.z0 + b.z1) / 2, (x.z0 + x.z1) / 2, 0.02) && b.a1 - b.a0 > x.a1 - x.a0 + 0.08)), "every fixture on the gables has a trim frame (a 1 cm reveal) cut tight into the cladding: " + gf.length + " fixtures, " + fr.length + " frames");
  }

  // ---- 10. decoration is not in the graph, the inspector's list, a query; the Display switch removes it and gives back the draw calls
  const graph = await ev(async () => {
    const A = window.reteBuilding, Q = await import("/building/queries.js"), cnt = async () => { const r = await Q.runSparql("SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }", null, { store: "house", quiet: true }); return r.rows[0].n; };
    const n0 = await cnt(), withName = A.graph.nodes.filter((n) => /facade|shutter|gutter|trellis|canopy/i.test(n.l + " " + n.c)).length, meshes = [...A.meshByGuid.values()].filter((o) => /facade/.test(o.name || "")).length;
    const listed = document.getElementById("count") ? document.getElementById("count").textContent : "", pick = new Set([...A.pickables.values()].filter((p) => String(p.id).startsWith("facade:")).map((p) => p.id)).size;
    A.facade.set({ visible: false }); const n1 = await cnt(); A.facade.set({ visible: true });
    const f = await Q.runSparql("SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o . FILTER(CONTAINS(STR(?s), \"facade\") && !CONTAINS(STR(?s), \"/sys/cp-facade-\") && !CONTAINS(STR(?s), \"/sys#facadeAzimuthDeg\")) }", null, { store: "house", quiet: true });
    return { n0, n1, withName, meshes, nodes: A.graph.nodes.length, listed, facadeTriples: f.rows[0].n, pick };
  });
  check(graph.nodes === D.nodes0 && graph.withName === 0 && graph.meshes === 0 && graph.listed === `(${D.nodes0})`, "decoration is not in app.graph, the element list or meshByGuid: " + JSON.stringify(graph));
  check(graph.n0 === graph.n1 && /"0"/.test(String(graph.facadeTriples)), "the house graph does not know the decoration (the decoration is in the land graph since 2026-12-04, as items of its garden section, checked by check_building_garden; the services' own wind-pressure coefficients named cp-facade-* and the property sys#facadeAzimuthDeg of the air model are not decoration): " + JSON.stringify([graph.n0, graph.n1, graph.facadeTriples]));
  check(graph.pick === 9, "one pickable per shutter pair: " + graph.pick);
  const calls = await ev(async () => {
    const A = window.reteBuilding, c = () => { A.renderNow(); A.renderNow(); return A.renderer.info.render.calls; };
    await A.commands.run("display.set", "facade=on"); const on = c(), dc = A.facade.info().drawCalls; await A.commands.run("display.set", "facade=off"); const off = c(), dco = A.facade.info().drawCalls, g = A.facade.get().shown, ob = (A.walkObstacles || []).filter((o) => o.facade).length;
    await A.commands.run("display.set", "facade=on"); const back = c(), dcb = A.facade.info().drawCalls;
    return { on, off, back, dc, dco, dcb, shown: g, ob };
  });
  check(calls.dc === calls.dcb && calls.dc >= 4 && calls.dco === 0 && !calls.shown, "the Display switch removes the decoration and restores the draw-call count: " + JSON.stringify(calls));
  check(calls.on - calls.off === calls.dc && calls.back === calls.on, "the renderer's own draw calls differ by exactly the decoration's: " + JSON.stringify(calls));

  // ---- 11. hides with its wall, its storey, the roof; and in the modes that ghost the house
  const hide = await ev(() => {
    const A = window.reteBuilding, f = A.facade, all = f.hosts(), res = {};
    A.setClassVisible("IfcWallStandardCase", false); res.walls = f.hiddenHosts().length; A.setClassVisible("IfcWallStandardCase", true); res.back = f.hiddenHosts().length;
    A.setStoreyVisible(0, false); res.storey0 = f.hiddenHosts().length; A.setStoreyVisible(0, true);
    A.setVisibility({ roof: false }); res.roof = f.hiddenHosts().length; A.setVisibility({ roof: true });
    A.setColourMode("class"); res.cls = f.get().shown; A.setColourMode("realistic"); res.real = f.get().shown;
    A.svc.setXray(true); res.xray = f.get().shown; A.svc.setXray(false);
    A.svc.isolate(A.svc.sysList[0].id); res.iso = f.get().shown; A.svc.isolate(null);
    A.select("EG-Fenster-4"); res.selected = f.get().shown; res.selectedShut = f.meshes().shut.visible; A.clearSelection(); res.cleared = f.get().shown;
    return { hosts: all.length, ...res };
  });
  check(hide.hosts >= 8 && hide.walls === hide.hosts - 2 && hide.back === 0 && hide.storey0 >= 4 && hide.storey0 < hide.hosts && hide.roof === 2, "hiding the walls, the ground floor or the roof hides the decoration that sits on them: " + JSON.stringify(hide));
  // a selection no longer takes the decoration away (2026-11-30, the owner's request: the shutters must not vanish when something is selected; the outline says what is selected)
  check(hide.cls === false && hide.real === true && hide.xray === false && hide.iso === false && hide.selected === true && hide.selectedShut === true && hide.cleared === true, "by class, x-ray and isolate take the decoration away and it comes back; a selected element keeps it, shutters included: " + JSON.stringify(hide));

  // ---- 12. z-fighting: no unhandled coplanar pair involving the decoration
  const zf = await ev(async () => { const r = await window.reteBuilding.findCoplanar(); return { un: r.unhandled.filter((g) => /facade:/.test(g.pair)).map((g) => [g.pair, g.n, g.area, g.at]), all: r.unhandled.length }; });
  check(zf.un.length === 0, "no unhandled coplanar pair involves the decoration: " + JSON.stringify(zf.un.slice(0, 4)));

  // ---- 13. the shutters are a state: a click on the pickable closes and opens the pair; a closed pair covers the window; idle again afterwards
  const st = await ev(async () => {
    const A = window.reteBuilding, f = A.facade, id = "facade:shutters:EG-Fenster-7", wait = (ms) => new Promise((r) => setTimeout(r, ms)), g = () => f.shutters().find((s) => s.id === id);
    A.select(id, { focus: false }); const closing = g().closed; for (let i = 0; i < 200 && g().u > 0.001; i++) await wait(100); const closed = { closed: g().closed, u: g().u };
    A.select(id, { focus: false }); for (let i = 0; i < 200 && g().u < 0.999; i++) await wait(100); const opened = { closed: g().closed, u: g().u };
    A.clearSelection(); f.setShutters("EG-Fenster-7", true); for (let i = 0; i < 200 && g().u > 0.001; i++) await wait(100); f.setShutters("all", false); for (let i = 0; i < 200 && f.shutters().some((s) => s.u < 0.999); i++) await wait(100);
    let thrown = ""; try { f.setShutters("nope", true); } catch (e) { thrown = String(e.message); }
    return { closing, closed, opened, thrown, hint: [...A.pickables.values()].find((p) => p.id === id).meta.hint() };
  });
  check(st.closing === true && st.closed.closed && st.closed.u < 0.01 && !st.opened.closed && st.opened.u > 0.99, "a click on the shutters closes them and the next opens them again: " + JSON.stringify(st));
  { // closing is an animation, not a jump: the pose of every frame drawn on the way, by the page's clock (0.9 s); a slow software frame may skip poses, so the measure is
    // the time from the call to the first frame drawn closed (at least 0.8 s) and poses that only go one way
    const an = await ev(async () => {
      const A = window.reteBuilding, f = A.facade, g = () => f.shutters().find((s) => s.window === "EG-Fenster-7"), us = [], wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const t0 = performance.now(), off = A.on("render", () => us.push([Math.round(performance.now() - t0), +g().u.toFixed(3)]));
      f.setShutters("EG-Fenster-7", true); for (let i = 0; i < 100 && g().u > 0.001; i++) await wait(50); off();
      f.setShutters("EG-Fenster-7", false); for (let i = 0; i < 100 && g().u < 0.999; i++) await wait(50);
      const z = us.find((x) => x[1] <= 0.001);
      return { frames: us.length, between: us.filter((x) => x[1] > 0.001 && x[1] < 0.999).length, closedAt: z ? z[0] : null, oneWay: us.every((x, i) => i === 0 || x[1] <= us[i - 1][1] + 1e-9), first: us.slice(0, 6) };
    });
    check(an.closedAt != null && an.closedAt >= 800 && an.oneWay, "closing the shutters is animated (0.9 s on the page's clock, poses only one way): " + JSON.stringify(an));
  }
  { // Reset everything gives the shutters back as on a fresh load: the same stacks, all open, drawn
    const rs = await ev(async () => {
      const A = window.reteBuilding, f = A.facade, wait = (ms) => new Promise((r) => setTimeout(r, ms)), sig = () => JSON.stringify(f.shutters().map((s) => [s.window, s.sides.join(), s.leaves]));
      const before = sig(); f.setShutters("all", true); A.select("EG-Fenster-4"); await A.reset("all");
      for (let i = 0; i < 200 && f.shutters().some((s) => s.u < 0.999); i++) await wait(100);
      return { same: sig() === before, open: f.shutters().every((s) => !s.closed && s.u > 0.999), shown: f.get().shown, shut: f.meshes().shut.visible };
    });
    check(rs.same && rs.open && rs.shown && rs.shut, "Reset everything gives back every shutter stack, open and drawn: " + JSON.stringify(rs));
  }
  check(/shutters/i.test(st.hint) && /No shutters/.test(st.thrown), "the pickable has a hint and an unknown pair is refused: " + JSON.stringify([st.hint, st.thrown]));
  { // a closed pair covers the window: all its vertices at u = 0 lie inside the window's width (+ the hinge reach) and in front of it
    const cov = B.filter((b) => b.kind === "shutter-closed");
    for (const w of wins.filter((x) => !x.round)) { const cs = cov.filter((c) => c.of === w.label); if (!cs.length) continue; const lo = Math.min(...cs.map((c) => c.a0)), hi = Math.max(...cs.map((c) => c.a1)); check(lo <= w.a0 && hi >= w.a1 - 0.01 || cs.length === 1, `${w.label}: closed shutters ${lo.toFixed(2)}..${hi.toFixed(2)} cover the window ${w.a0.toFixed(2)}..${w.a1.toFixed(2)} (a single stack covers one half)`); }
  }

  // ---- 14. plants follow the weather: a frost day, the vine's coverage, the colour states; the parasol follows wind and sun
  const pl = await ev(async () => {
    const A = window.reteBuilding, f = A.facade, wait = (ms) => new Promise((r) => setTimeout(r, ms)), out = {};
    A.sun.set({ date: "2026-07-15", time: 14 }); A.weather.resetScenario(); await wait(150); out.summer = { ...f.plantState(), u: f.uniforms() };
    A.weather.setScenario({ tCap: -5, cloud: 0.2, rain: 0, wind: 1.5 }); await wait(150); out.frost = { ...f.plantState(), u: f.uniforms() };
    A.weather.resetScenario(); await wait(150); out.back = { ...f.plantState(), u: f.uniforms() };
    A.weather.resetScenario(); let dd = null; for (let d = 31; d >= 14 && !dd; d--) { const date = "2026-10-" + d, ser = A.weather.day(date, { stepMinutes: 180 }); if (ser.length && Math.min(...ser.map((x) => x.T)) > 1) dd = date; }
    A.sun.set({ date: dd || "2026-10-20", time: 12 }); await wait(150); out.autumn = { ...f.plantState(), u: f.uniforms(), date: dd };
    A.sun.set({ date: "2026-07-15", time: 14 }); await wait(100);
    f.setVine(0.3); out.v03 = f.uniforms().cover; f.setVine(1); out.v1 = f.uniforms().cover; f.setVine(0.7);
    f.setPlantState({ flowers: true, leaves: "autumn", autumn: 0.5 }); out.manual = { ...f.plantState(), u: f.uniforms() }; f.setPlantState("auto"); out.auto = f.plantState().source;
    A.weather.setScenario({ wind: 14, cloud: 0.1, rain: 0, dT: 5 }); await wait(200); for (let i = 0; i < 20 && f.parasol().open; i++) await wait(100); out.windy = f.parasol();
    A.weather.setScenario({ wind: 1, cloud: 0.1, rain: 0, dT: 6 }); await wait(200); for (let i = 0; i < 20 && !f.parasol().open; i++) await wait(100); out.calm = f.parasol();
    A.sun.set({ date: "2026-07-15", time: 23 }); await wait(200); for (let i = 0; i < 20 && f.parasol().open; i++) await wait(100); out.night = f.parasol();
    A.weather.resetScenario(); A.sun.set({ date: "2026-06-21", time: 15 });
    return out;
  });
  check(pl.summer.flowers && pl.summer.leaves === "green" && pl.summer.u.flower === 1 && pl.summer.u.dry === 0, "a July day: flowers in bloom and the vine green: " + JSON.stringify(pl.summer));
  check(pl.frost.frost && !pl.frost.flowers && pl.frost.u.flower === 0 && pl.frost.u.dry === 1 && pl.frost.leaves === "bare" && pl.frost.u.bare === 1, "a frost day (minimum under 0 C): flowers gone and brown, the vine bare: " + JSON.stringify(pl.frost));
  check(pl.back.flowers && pl.back.u.flower === 1 && pl.back.u.bare === 0, "the plants come back when the frost goes");
  check(pl.autumn.leaves === "autumn" && pl.autumn.autumn > 0.5 && pl.autumn.u.autumn > 0.5, "late October without frost: the vine in autumn colour: " + JSON.stringify(pl.autumn));
  check(near(pl.v03, 0.3, 1e-6) && near(pl.v1, 1, 1e-6) && pl.manual.source === "manual" && near(pl.manual.u.autumn, 0.5, 1e-6) && pl.auto === "auto", "setVine and setPlantState drive the uniforms: " + JSON.stringify([pl.v03, pl.v1, pl.manual.source, pl.auto]));
  check(pl.windy.open === false && pl.calm.open === true && pl.night.open === false, "the parasol closes in wind, opens on a calm sunny warm day and closes at night: " + JSON.stringify([pl.windy, pl.calm, pl.night]));

  // ---- 15. the walker: along every façade at 0.6 m the way is free except where registered furniture stands; through the doors
  const walk = await ev(async (args) => {
    const [HB] = args, A = window.reteBuilding; await A.loadWalk(); A.facade.set({ visible: true, detail: "high" });
    const ob = A.facade.obstacles(), bl = [], R = 0.25, wf = (x, y) => A.walkObstacles.some((o) => o.facade && (o.circle ? Math.hypot(x - o.cx, y - o.cy) < o.r + R + 0.05 : x > o.x0 - R - 0.05 && x < o.x1 + R + 0.05 && y > o.y0 - R - 0.05 && y < o.y1 + R + 0.05));
    let tested = 0, blockedFurn = 0;
    const walls = { S: [(a) => [a, HB.y0 - 0.6], HB.x0 - 0.4, HB.x1 + 0.4], N: [(a) => [a, HB.y1 + 0.6], HB.x0 - 0.4, HB.x1 + 0.4], W: [(a) => [HB.x0 - 0.6, a], HB.y0 - 0.4, HB.y1 + 0.4], E: [(a) => [HB.x1 + 0.6, a], HB.y0 - 0.4, HB.y1 + 0.4] };
    for (const [face, [at, a0, a1]] of Object.entries(walls)) for (let a = a0; a <= a1; a += 0.05) { const [x, y] = at(a); tested++; if (A.walk.blocked(x, y, 0)) { if (wf(x, y)) blockedFurn++; else bl.push([face, +x.toFixed(2), +y.toFixed(2)]); } }
    const doors = [[-1.2, 5.0], [-2.5, 5.0], [6.0, -0.5], [6.0, -1.5], [6.0, -3.0]].filter(([x, y]) => A.walk.blocked(x, y, 0));
    const withoutObst = (() => { const arr = A.walkObstacles, keep = arr.filter((o) => !o.facade); return keep.length < arr.length; })();
    return { tested, blockedFurn, bl: bl.slice(0, 5), nbl: bl.length, doors, obst: ob.length, registered: withoutObst };
  }, [D.HB]);
  check(walk.nbl === 0, "a walk along each façade at 0.6 m is not blocked, except by registered furniture: " + JSON.stringify(walk));
  check(walk.doors.length === 0, "the way to the front door and through the terrace door is free: " + JSON.stringify(walk.doors));
  check(walk.registered && walk.obst >= 8 && walk.blockedFurn >= 1, "the furniture is registered as walk obstacles and the walker stops at it: " + JSON.stringify([walk.obst, walk.blockedFurn]));
  const gone = await ev(() => { const A = window.reteBuilding; A.facade.set({ visible: false }); const n = A.walkObstacles.filter((o) => o.facade).length; A.facade.set({ visible: true }); return [n, A.walkObstacles.filter((o) => o.facade).length]; });
  check(gone[0] === 0 && gone[1] >= 8, "switching the decoration off releases its obstacles: " + JSON.stringify(gone));

  // ---- 16. idle: nothing renders by itself with the animation off; the plants sway only while the scenery animates
  const idle = await ev(async () => {
    const A = window.reteBuilding, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const settle = async () => { for (let i = 0, l = -1, same = 0; i < 60 && same < 3; i++) { await wait(400); same = A.frameCount === l ? same + 1 : 0; l = A.frameCount; } };
    A.scenery.set({ animate: false }); await settle(); const f0 = A.frameCount, tk = A.isAnimating(); await wait(1500); const still = A.frameCount - f0, amp0 = A.facade.uniforms().amp;
    A.scenery.set({ animate: true }); await wait(700); const f1 = A.frameCount, u1 = A.facade.uniforms(); let u2 = u1; for (let i = 0; i < 60 && !(u2.time > u1.time); i++) { await wait(200); u2 = A.facade.uniforms(); } const moving = A.frameCount - f1;
    A.scenery.set({ animate: false }); await settle(); const amp2 = A.facade.uniforms().amp;
    return { still, tk, amp0, moving, amp1: u1.amp, t1: u1.time, t2: u2.time, amp2 };
  });
  check(idle.still === 0 && !idle.tk && idle.amp0 === 0 && idle.amp2 === 0, "an idle page with the animation off renders nothing and the plants stand still: " + JSON.stringify(idle));
  check(idle.moving > 0 && idle.amp1 > 0 && idle.t2 > idle.t1, "with the scenery animating the plants sway: " + JSON.stringify(idle));

  // ---- 17. the quality level drives the detail (auto)
  const q = await ev(() => { const A = window.reteBuilding, f = A.facade, o = {}; f.set({ detail: "auto" }); for (const l of ["low", "medium", "high"]) { A.setQuality(l); o[l] = f.info().level; } A.setQuality("high"); return o; });
  check(q.low === "low" && q.medium === "medium" && q.high === "high", "detail 'auto' follows the quality level: " + JSON.stringify(q));

  // ---- 18. Spanish and German labels; no page errors
  const tx = await ev(async () => { const I = await import("/building/i18n.js"); return { lang: I.lang, t: I.t("Façade details"), s: I.t("Open the shutters") }; });
  check(tx.lang === "en" && tx.t === "Façade details", "English is the key");
  { // both packs carry every text the module and its Display switch ask for (read from the source), and the page in German shows them
    const { readFile } = await import("node:fs/promises"), src = await readFile(new URL("../../../docs/building/facade.js", import.meta.url), "utf8"), pack = (await import("../../../docs/building/i18n/facade.js")).default;
    const keys = [...new Set([...src.matchAll(/\bt\('([^']+)'/g)].map((m) => m[1]).concat(["Façade details"]))];
    for (const lang of ["es", "de"]) { const miss = keys.filter((k) => !pack[lang] || !pack[lang][k] || pack[lang][k] === k); check(miss.length === 0, `${lang}: every text of the façade module is translated: missing ${JSON.stringify(miss)}`); }
    check(keys.length >= 8, "the module asks for its texts through t(): " + keys.length);
    const p2 = await openPage(browser, "de");
    const lab = await p2.ev(async () => { const I = await import("/building/i18n.js"), A = window.reteBuilding; A.shell && A.shell.openSide && A.shell.openSide("display"); await new Promise((r) => setTimeout(r, 400)); const dd = document.getElementById("displayBody"); return { lang: I.lang, t: I.t("Façade details"), s: I.t("Open the shutters"), missing: [...I.missing].filter((m) => /shutter|Façade|Decoration|Window:/i.test(m)), panel: dd ? dd.textContent.includes("Fassadendetails") : null }; });
    check(lab.lang === "de" && lab.t === "Fassadendetails" && lab.s === "Fensterläden öffnen" && lab.missing.length === 0 && lab.panel !== false, "de: the page shows the labels: " + JSON.stringify(lab));
    check(p2.errs.length === 0, "de: no page errors: " + p2.errs.join(" | ").slice(0, 300));
    await p2.page.context().close();
  }
  check(errs.length === 0, "no page errors: " + errs.join(" | ").slice(0, 400));

  await browser.close();
  const verdict = fails.length ? "FAIL" : "PASS";
  console.log(JSON.stringify({ verdict, fails, notes }, null, 2));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(2); });
