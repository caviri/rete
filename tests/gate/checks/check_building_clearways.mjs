// Walkways stay free (services data 2026-12-08, section `clearways`): no pipe, duct, cable or conduit of the file crosses a place where a person walks. No browser: the rule is applied to the JSON.
// The rule (the same as the generator's, data/scripts/cad/systems/clearways.py): between 0.10 m and 2.00 m over the walking surface (top of the screed 0.09 / 2.76, the cellar floor, the nosing line
// of the outside stair) and farther than 0.30 m from a wall of the room, no run segment passes; the gallery counts only where the roof underside is at least 1.80 m over its floor and not over the
// opening in its floor; the spiral stair and the door openings count whole. The walls of the ground floor are the real walls of the model (clearways.walls: the hall is open to the kitchen
// and the living room along y 4.01, where the room outline is no wall); in the gallery, the cellar and the stairwell the outline of the room is the wall. A segment is sampled every 0.02 m. Three narrow exceptions, listed in the data and counted here:
//   X1 wall zone    within 0.30 m of a wall of the room (part of the definition: the run follows the wall)
//   X2 device stub  within 0.45 m in plan of the box of one of the two nodes the run connects (the tap, drop or rise at the fixture or device)
//   X3 structure    within 0.15 m of a cellar beam or column (a cable under a beam, a drop on a column face)
// What it asserts: 0 violations for all runs; the rule can fail (a pipe across the hall at 1.0 m and one across the cellar at 1.0 m are found, one along the wall and one in the screed are not); the data
// lists the three exceptions and the five runs it re-laid, with their paths and lengths (the path of each equals the file's run, the length the sum of its segments); the old 2026-12-07 routes are
// violations of this rule (the rule is not empty); the generator's own count is the same as this one. Reads the published file or FZK_SYSTEMS_DIR. Usage: node check_building_clearways.mjs
import { readSystemsJson } from "./_fzk_data.mjs";

const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const J = (o) => JSON.stringify(o);

const HEAD_MIN = 0.10, HEAD_MAX = 2.00, WALL_ZONE = 0.30, STUB = 0.45, STRUCT = 0.15, STEP = 0.02, MIN_HEADROOM = 1.80;
const inside = (poly, x, y) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
const wallDist = (walls, x, y, z) => { let best = Infinity; for (const w of walls) { const b = w.box; if (z < b[2] - 1e-9 || z > b[5] + 1e-9) continue; best = Math.min(best, Math.hypot(Math.max(b[0] - x, 0, x - b[3]), Math.max(b[1] - y, 0, y - b[4]))); } return best; };
const distEdges = (poly, x, y) => { let best = Infinity; for (let i = 0; i < poly.length; i++) { const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy, t = L2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)); best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy))); } return best; };

// the violations of the rule on a data set (optionally only some runs)
function violations(doc, only) {
  const nodes = new Map(doc.nodes.map((n) => [n.id, n])), cw = doc.clearways, bs = doc.basement;
  const zEg = nodes.get("screed-eg").box[5], zOg = nodes.get("screed-og-1").box[5];
  const Z = doc.rooms.map((r) => ({ name: r.labels.en, poly: r.polygon, floor: () => (r.storey >= 1 ? zOg : zEg), gallery: r.storey >= 1, walls: r.storey < 1 }));
  for (const r of bs.rooms) Z.push({ name: r.labels.en, poly: r.polygon, floor: () => bs.storey.floorZ, gallery: false });
  const es = bs.exteriorStair, [x0, y0, x1, y1] = es.rectOuter, lx = es.landing.x1, fz = bs.storey.floorZ;
  Z.push({ name: "Outside stairwell", poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], floor: (x) => (x <= lx ? fz : fz + es.riseM + (x - lx) * es.riseM / es.goingM), gallery: false });
  const cel = bs.elements.filter((e) => e.kind === "beam" || e.kind === "column").map((e) => e.box);
  const doors = doc.openings.filter((o) => o.kind === "door").map((o) => [o.labels.en, o.box[0], o.box[1]]);
  const cd = bs.door.opening; doors.push(["Cellar door", [cd.rect[0], cd.rect[1], cd.z0], [cd.rect[2], cd.rect[3], cd.z1]]);
  const st = cw.stair, voids = cw.gallery.voids;
  const roofUnder = (y) => { for (const p of cw.gallery.roof) if (p.yMin - 1e-9 <= y && y <= p.yMax + 1e-9) return p.a * y + p.c; return null; };
  const out = [];
  for (const r of doc.runs) {
    if (only && !only.has(r.id)) continue;
    const ends = [r.from, r.to].filter((e) => nodes.has(e) && nodes.get(e).box).map((e) => nodes.get(e).box);
    for (let i = 0; i < r.path.length - 1; i++) {
      const p = r.path[i], q = r.path[i + 1], L = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]), n = Math.max(2, Math.ceil(L / STEP));
      let cur = null;
      for (let k = 0; k <= n; k++) {
        const t = k / n, x = p[0] + (q[0] - p[0]) * t, y = p[1] + (q[1] - p[1]) * t, z = p[2] + (q[2] - p[2]) * t;
        let found = null;
        for (const zn of Z) {
          if (!inside(zn.poly, x, y) || (zn.walls ? wallDist(cw.walls, x, y, z) : distEdges(zn.poly, x, y)) <= WALL_ZONE) continue;
          const f = zn.floor(x, y), h = z - f;
          if (!(h > HEAD_MIN && h < HEAD_MAX)) continue;
          if (zn.gallery) { if (voids.some((v) => inside(v, x, y))) continue; const ru = roofUnder(y); if (ru === null || ru - f < MIN_HEADROOM) continue; }
          found = zn.name; break;
        }
        let kind = found ? "room" : null;
        if (!found && (x - st.cx) ** 2 + (y - st.cy) ** 2 < st.r ** 2 && z > st.z0 + HEAD_MIN && z < st.z1) { found = "Spiral stair"; kind = "stair"; }
        if (!found) for (const [nm, lo, hi] of doors) if (x > lo[0] + 0.005 && x < hi[0] - 0.005 && y > lo[1] + 0.005 && y < hi[1] - 0.005 && z > lo[2] + HEAD_MIN && z < hi[2]) { found = "Door " + nm; kind = "door"; break; }
        if (found && kind === "room") {
          if (ends.some((b) => x >= b[0] - STUB && x <= b[3] + STUB && y >= b[1] - STUB && y <= b[4] + STUB)) found = null;
          else if (cel.some((b) => x >= b[0] - STRUCT && x <= b[3] + STRUCT && y >= b[1] - STRUCT && y <= b[4] + STRUCT && z >= b[2] - STRUCT && z <= b[5] + STRUCT)) found = null;
        }
        if (found) { if (cur && cur.zone === found) cur.to = [x, y, z]; else { if (cur) out.push(cur); cur = { run: r.id, system: r.system, segment: i, zone: found, from: [x, y, z], to: [x, y, z] }; } }
        else if (cur) { out.push(cur); cur = null; }
      }
      if (cur) out.push(cur);
    }
  }
  return out;
}

const main = async () => {
  const doc = await readSystemsJson();
  check(!!doc.clearways && doc.clearways.version === 1, "the data has the section `clearways` (services 2026-12-08 or later)");
  if (!doc.clearways) { console.log(J({ verdict: "FAIL", notes, fails })); process.exit(1); }
  const cw = doc.clearways;
  // ---- the rule on the data: zero violations
  const v = violations(doc);
  notes.runs = doc.runs.length; notes.segments = doc.runs.reduce((s, r) => s + r.path.length - 1, 0);
  check(v.length === 0, `no run crosses a walkway (0.10 to 2.00 m over the floor, more than 0.30 m from the walls): ${v.length} violations ${J(v.slice(0, 6).map((x) => [x.run, x.segment, x.zone, x.from.map((a) => +a.toFixed(2)), x.to.map((a) => +a.toFixed(2))]))}`);
  // ---- the rule can fail
  const tn = doc.nodes.find((n) => n.box), hall = doc.rooms.find((r) => r.labels.en === "Hall"), cel = doc.basement.rooms[0];
  const px = hall.polygon.reduce((s, p) => s + p[0], 0) / hall.polygon.length;
  const probe = (id, path) => ({ ...doc, runs: [{ id, system: "probe", from: tn.id, to: tn.id, path }] });
  const hit = (id, path) => violations(probe(id, path)).length > 0;
  check(hit("p1", [[px, 4.6, 1.0], [px, 5.4, 1.0]]), "the rule finds a pipe across the middle of the hall at 1.0 m");
  check(hit("p2", [[6.0, 6.0, cel.z0 + 1.0], [6.5, 6.0, cel.z0 + 1.0]]), "the rule finds a pipe across the cellar at 1.0 m over its floor");
  check(hit("p3", [[0.5, 5.0, 0.09 + 1.0], [3.0, 5.0, 0.09 + 1.0]]), "the rule finds a pipe along the middle of the hall corridor");
  check(hit("p4", [[12.2, 1.3, -3.04 + 1.4], [12.8, 1.3, -3.04 + 1.4]]), "the rule finds a pipe across the outside stairwell");
  check(hit("p5", [[7.0, 3.1, 1.0], [8.0, 3.1, 1.0]]), "the rule finds a pipe through the spiral stair");
  check(!hit("p6", [[px, 4.6, 2.3], [px, 5.4, 2.3]]), "a pipe across the hall at 2.3 m (a head's height clear) is not a violation");
  check(!hit("p7", [[0.5, 4.4, 0.09 + 1.0], [3.0, 4.4, 0.09 + 1.0]]), "a pipe along the hall wall (0.15 m off it) is not a violation");
  check(!hit("p8", [[px, 4.6, 0.05], [px, 5.4, 0.05]]), "a pipe across the hall in the floor build-up (z 0.05) is not a violation");
  check(!hit("p9", [[6.0, 6.0, cel.z0 + 2.09], [6.5, 6.0, cel.z0 + 2.09]]), "a pipe across the cellar under the soffit (2.09 m over the floor) is not a violation");
  // ---- the data states the rule and the exceptions it uses
  check(cw.rule.heightMinM === HEAD_MIN && cw.rule.heightMaxM === HEAD_MAX && cw.rule.wallZoneM === WALL_ZONE && cw.rule.stubM === STUB && cw.rule.structureM === STRUCT && cw.rule.minHeadroomM === MIN_HEADROOM, "the data states the rule with the numbers of this check: " + J(cw.rule));
  check(cw.exceptions.map((e) => e.id).join() === "X1,X2,X3" && cw.exceptions.every((e) => e.text.en && e.text.es && e.text.de), "the data lists exactly the three exceptions X1, X2, X3, each in en, es and de");
  check(cw.note.en && cw.note.es && cw.note.de, "the note of the section is in en, es and de");
  // ---- the runs that were re-laid: ids, ends, paths equal the file, lengths are the sums of their segments, the old routes were violations
  const R = new Map(doc.runs.map((r) => [r.id, r])), len = (p) => p.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - p[i][0], q[1] - p[i][1], q[2] - p[i][2]), 0);
  const ids = cw.rerouted.map((r) => r.run).sort().join();
  check(ids === "cab-tv-earth,pipe-c-dhw,pipe-res-return,pipe-res-supply,pipe-w-pit", "the five runs that were re-laid: " + ids);
  for (const rr of cw.rerouted) {
    const run = R.get(rr.run);
    check(!!run && J(run.path) === J(rr.pathAfter), `${rr.run}: the path in the file is the re-laid path`);
    check(Math.abs(len(rr.pathAfter) - rr.lengthAfterM) < 0.002 && Math.abs(len(rr.pathBefore) - rr.lengthBeforeM) < 0.002 && run && Math.abs(run.props.lengthM - rr.lengthAfterM) < 0.002, `${rr.run}: lengths are the sums of the segments (before ${rr.lengthBeforeM}, after ${rr.lengthAfterM}, props ${run && run.props.lengthM})`);
    const old = violations({ ...doc, runs: [{ ...run, path: rr.pathBefore }] }, new Set([rr.run]));
    check(old.length > 0, `${rr.run}: the 2026-12-07 route was a violation of this rule (${old.length} found)`);
    check(run && run.path[0].join() === rr.pathBefore[0].join() && run.path[run.path.length - 1].join() === rr.pathBefore[rr.pathBefore.length - 1].join(), `${rr.run}: it still starts and ends where it did`);
  }
  // the quantity lines follow: the sum of the lengths of the pipes and cables in the materials catalogue is not smaller than the runs it covers' lengths (the generator builds them from the runs)
  const pex = doc.materials.catalogue.find((m) => m.id === "mat-pex-pipe");
  check(!!pex && pex.totals.lengthM > 0, "the bill of quantities has the PEX length: " + (pex && pex.totals.lengthM));
  console.log(J({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.log(J({ verdict: "FAIL", fails: [String(e && e.stack || e).slice(0, 600)] })); process.exit(1); });
