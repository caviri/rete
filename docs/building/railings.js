// The guards of the house, built from the IFC geometry: the two gallery guards (IfcRailing) and the balustrade of the spiral stair (part of the IfcStair).
//
// Nothing here is a mesh of its own. The new parts are written into the geometry of the IFC element's own proxy mesh before the batches are made
// (states.js `buildStates()` calls `rebuildGuards()`), so the element keeps its guid and its single pickable, and picking, the selection outline (it reads the
// batch ranges of `mesh.userData.els`, or the mesh), x-ray, isolate, by-class colour, section cuts, the thermal view and the shadows all treat the guard as the
// one element it is. No draw call is added: the parts join the steel (gallery) and timber (stair) batches that were already drawn.
//
// Palette: the gallery guards are painted dark steel (the IFC railing's own material, #2f3236, bars and posts and handrail); the stair balustrade is timber, like
// the treads and the column of the IFC stair (planks #c79a68). Nothing else.
//
// Gallery guard (one per IfcRailing; the line, the floor and the top come from the IFC top bar and posts, `fixtures-extra.js rebuildRailing` reads them):
//   two newel posts 6 x 6 cm at the ends, 4 x 4 cm posts at most 1 m apart, a handrail of 4.5 cm diameter (round, graspable) along the IFC top bar whose top
//   stays where the IFC's is (1.00 m above the floor), a bottom rail 3 x 4 cm 8 cm above the floor, and round 16 mm balusters with at most 10 cm clear between
//   any two neighbours (and between a baluster and a post).
// Stair balustrade (outer side of the spiral; the inner side is the column):
//   the IFC's own helical handrail and thin bars are replaced by: newel posts 6 x 6 cm at the foot and at the head, a handrail of 4.5 cm diameter along the helix
//   (its top 0.90 to 1.00 m above the pitch line through the nosings, read from the IFC rail), a bottom rail 3 x 4 cm along the helix, and vertical 22 mm square
//   balusters standing on the treads with at most 10 cm clear, tops cut to the rake (they end under the handrail along the helix).
// `mesh.userData.stair` (on the IfcStair mesh) is the geometry the climb follows (stair-walk.js): centre, radii, tread angles and heights.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { components, subGeometry } from './states.js';
import { rebuildRailing } from './fixtures-extra.js';

export const GUARD = { clear: 0.10, handrail: 0.045, newel: 0.06, post: 0.04, bar: 0.016, stairBar: 0.022, bottomH: 0.04, bottomT: 0.03, bottomZ: 0.10, maxPost: 1.0, topAboveFloor: 1.0 };

// ---------- a small triangle accumulator (flat arrays; the winding follows the normals given) ----------
class Acc {
  constructor() { this.p = []; this.n = []; }
  tri(a, b, c, na, nb, nc) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const gx = uy * vz - uz * vy, gy = uz * vx - ux * vz, gz = ux * vy - uy * vx;
    if (gx * gx + gy * gy + gz * gz < 1e-14) return;
    if (gx * (na[0] + nb[0] + nc[0]) + gy * (na[1] + nb[1] + nc[1]) + gz * (na[2] + nb[2] + nc[2]) < 0) { [b, c] = [c, b]; [nb, nc] = [nc, nb]; }
    this.p.push(...a, ...b, ...c); this.n.push(...na, ...nb, ...nc);
  }
  quad(a, b, c, d, na, nb, nc, nd) { this.tri(a, b, c, na, nb, nc); this.tri(a, c, d, na, nc, nd); }
  // an oriented box: centre c, unit axes ax, ay, az, half sizes hx, hy, hz
  box(c, ax, ay, az, hx, hy, hz) {
    const axes = [[ax, hx], [ay, hy], [az, hz]];
    for (let i = 0; i < 3; i++) for (const s of [-1, 1]) {
      const [n, h] = axes[i], [u, hu] = axes[(i + 1) % 3], [v, hv] = axes[(i + 2) % 3];
      const nn = [n[0] * s, n[1] * s, n[2] * s], mid = [c[0] + nn[0] * h, c[1] + nn[1] * h, c[2] + nn[2] * h];
      const P = (su, sv) => [mid[0] + u[0] * hu * su + v[0] * hv * sv, mid[1] + u[1] * hu * su + v[1] * hv * sv, mid[2] + u[2] * hu * su + v[2] * hv * sv];
      this.quad(P(-1, -1), P(1, -1), P(1, 1), P(-1, 1), nn, nn, nn, nn);
    }
  }
  // axis-aligned box from its centre and sizes
  abox(c, sx, sy, sz) { this.box(c, [1, 0, 0], [0, 1, 0], [0, 0, 1], sx / 2, sy / 2, sz / 2); }
  // a round bar between two points (open ends: they are hidden inside the rails), smooth normals
  bar(a, b, r, sides = 8) { this.tube([a, b], r, sides, false); }
  // a tube along a polyline: parallel frames about the up axis (the path never runs vertical), smooth normals, optional flat end caps
  tube(pts, r, sides = 10, caps = true) {
    const fr = frames(pts), rings = pts.map((p, i) => {
      const { N, B } = fr[i];
      return Array.from({ length: sides }, (_, j) => { const a = (j / sides) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a), n = [N[0] * c + B[0] * s, N[1] * c + B[1] * s, N[2] * c + B[2] * s]; return { p: [p[0] + n[0] * r, p[1] + n[1] * r, p[2] + n[2] * r], n }; });
    });
    for (let i = 0; i + 1 < pts.length; i++) for (let j = 0; j < sides; j++) {
      const a = rings[i][j], b = rings[i][(j + 1) % sides], c = rings[i + 1][(j + 1) % sides], d = rings[i + 1][j];
      this.quad(a.p, b.p, c.p, d.p, a.n, b.n, c.n, d.n);
    }
    if (caps) for (const [i, s] of [[0, -1], [pts.length - 1, 1]]) {
      const T = fr[i].T, n = [T[0] * s, T[1] * s, T[2] * s];
      for (let j = 0; j < sides; j++) this.tri(pts[i], rings[i][j].p, rings[i][(j + 1) % sides].p, n, n, n);
    }
  }
  // a rectangular section (w across the path's horizontal normal, h along its binormal) swept along a polyline, flat shaded
  sweepRect(pts, w, h) {
    const fr = frames(pts), corner = (i, su, sv) => { const { N, B } = fr[i], p = pts[i]; return [p[0] + N[0] * w / 2 * su + B[0] * h / 2 * sv, p[1] + N[1] * w / 2 * su + B[1] * h / 2 * sv, p[2] + N[2] * w / 2 * su + B[2] * h / 2 * sv]; };
    const edges = [[-1, -1, 1, -1, 'B', -1], [1, -1, 1, 1, 'N', 1], [1, 1, -1, 1, 'B', 1], [-1, 1, -1, -1, 'N', -1]];
    for (let i = 0; i + 1 < pts.length; i++) for (const [u0, v0, u1, v1, k, s] of edges) {
      const n0 = fr[i][k].map(x => x * s), n1 = fr[i + 1][k].map(x => x * s);
      this.quad(corner(i, u0, v0), corner(i, u1, v1), corner(i + 1, u1, v1), corner(i + 1, u0, v0), n0, n0, n1, n1);
    }
    for (const [i, s] of [[0, -1], [pts.length - 1, 1]]) { const T = fr[i].T, n = [T[0] * s, T[1] * s, T[2] * s]; this.quad(corner(i, -1, -1), corner(i, 1, -1), corner(i, 1, 1), corner(i, -1, 1), n, n, n, n); }
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    return g;
  }
}
function frames(pts) {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let T = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const l = Math.hypot(...T) || 1; T = T.map(x => x / l);
    let N = [-T[1], T[0], 0]; const ln = Math.hypot(...N); N = ln < 1e-4 ? [1, 0, 0] : N.map(x => x / ln);   // horizontal, across the path
    const B = [T[1] * N[2] - T[2] * N[1], T[2] * N[0] - T[0] * N[2], T[0] * N[1] - T[1] * N[0]];
    return { T, N, B };
  });
}

// ---------- the gallery guards ----------
// info: what fixtures-extra.js rebuildRailing read from the IFC railing (axis, from, to, across, footZ, topZ). Replaces the mesh's geometry; returns the numbers.
function rebuildGuard(mesh, info) {
  const G = GUARD, ax = info.axis, s0 = info.from, s1 = info.to, across = info.across, z0 = info.footZ, zt = info.topZ;
  const pt = (s, a, z) => (ax === 'x' ? [s, a, z] : [a, s, z]);
  const U = ax === 'x' ? [1, 0, 0] : [0, 1, 0], Wv = ax === 'x' ? [0, 1, 0] : [1, 0, 0], Z = [0, 0, 1];
  const acc = new Acc(), box = (s, a, z, ls, la, lz) => acc.box(pt(s, a, z), U, Wv, Z, ls / 2, la / 2, lz / 2);
  const hn = G.newel / 2, sa = s0 + hn, sb = s1 - hn;
  // posts: a newel at each end, the others at most maxPost apart
  const nSp = Math.max(1, Math.ceil((sb - sa) / G.maxPost - 1e-6)), posts = Array.from({ length: nSp + 1 }, (_, i) => sa + (sb - sa) * i / nSp);
  posts.forEach((s, i) => { const nw = i === 0 || i === nSp, w = nw ? G.newel : G.post; box(s, across, (z0 + zt) / 2, w, w, zt - z0); });
  // handrail: round, along the IFC top bar, its top where the IFC's is
  const zr = zt - G.handrail / 2;
  acc.tube([pt(sa, across, zr), pt(sb, across, zr)], G.handrail / 2, 12, true);
  // bottom rail
  box((sa + sb) / 2, across, z0 + G.bottomZ, sb - sa - G.newel, G.bottomT, G.bottomH);
  // balusters: round, evenly spread in every span so that the clear gap (also to the posts) is at most `clear`
  const zLo = z0 + G.bottomZ, zHi = zr - G.handrail / 2 + 0.003;
  let bars = 0, worst = 0, minClear = 1;
  for (let i = 0; i < nSp; i++) {
    const w0 = i === 0 ? G.newel : G.post, w1 = i + 1 === nSp ? G.newel : G.post, a = posts[i] + w0 / 2, b = posts[i + 1] - w1 / 2, L = b - a;
    const n = Math.max(1, Math.ceil((L - G.clear) / (G.clear + G.bar) - 1e-9)), gap = (L - n * G.bar) / (n + 1);
    worst = Math.max(worst, gap); minClear = Math.min(minClear, gap);
    for (let k = 0; k < n; k++) { const s = a + gap * (k + 1) + G.bar * (k + 0.5); acc.bar(pt(s, across, zLo - 0.003), pt(s, across, zHi), G.bar / 2, 8); bars++; }
  }
  const g = acc.geometry(); g.computeBoundingBox(); g.computeBoundingSphere();
  mesh.geometry.dispose(); mesh.geometry = g;
  return { bars, spans: nSp, posts: posts.length, newels: 2, worstClearM: +worst.toFixed(4), minClearM: +minClear.toFixed(4), barDiameterM: G.bar, handrailM: G.handrail, heightM: +(zt - z0).toFixed(3), axis: ax, from: info.from, to: info.to, across: info.across, footZ: z0, topZ: zt };
}

// ---------- the stair balustrade ----------
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
function vertsOf(geom, comp) {
  const P = geom.attributes.position, I = geom.index, out = [];
  for (const t of comp.tris) for (let q = 0; q < 3; q++) { const i = I ? I.getX(t * 3 + q) : t * 3 + q; out.push([P.getX(i), P.getY(i), P.getZ(i)]); }
  return out;
}
// what the IFC stair is made of: treads (thin wedges), the column and the rail with its bars (the biggest component)
export function analyseStair(mesh) {
  const geom = mesh.geometry, cs = components(geom);
  const treads = cs.filter(c => c.size.z > 0.03 && c.size.z < 0.12 && c.tris.length >= 8 && c.tris.length <= 120 && Math.max(c.size.x, c.size.y) > 0.3);
  const col = cs.filter(c => c.size.z > 1.5 && Math.max(c.size.x, c.size.y) < 0.4).sort((p, q) => q.size.z - p.size.z)[0];
  const rail = cs.filter(c => c !== col && !treads.includes(c) && c.size.z > 1 && c.tris.length > 200).sort((p, q) => q.tris.length - p.tris.length)[0];
  if (treads.length < 6 || !col || !rail) return null;
  const cx = col.center.x, cy = col.center.y;
  const rows = treads.map(c => {
    const vs = vertsOf(geom, c), rmax = Math.max(...vs.map(v => Math.hypot(v[0] - cx, v[1] - cy)));
    const out = vs.filter(v => Math.hypot(v[0] - cx, v[1] - cy) > rmax * 0.8).map(v => Math.atan2(v[1] - cy, v[0] - cx));
    const a0 = out[0], rel = out.map(a => wrap(a - a0)), mid = a0 + (Math.min(...rel) + Math.max(...rel)) / 2;
    return { top: c.box.max.z, th: mid, half: (Math.max(...rel) - Math.min(...rel)) / 2, rmax };
  }).sort((p, q) => p.top - q.top);
  for (let i = 1; i < rows.length; i++) rows[i].th = rows[i - 1].th + wrap(rows[i].th - rows[i - 1].th);   // unwrapped, in the order of climbing
  const n = rows.length, delta = (rows[n - 1].th - rows[0].th) / (n - 1), rise = (rows[n - 1].top - rows[0].top) / (n - 1);
  const rOut = Math.max(...rows.map(r => r.rmax)), floor = rows[0].top - rise;
  return { cx, cy, rOut, n, delta, rise, floor, th: rows.map(r => r.th), top: rows.map(r => r.top), half: rows.map(r => r.half), col, rail, comps: cs, treads };
}
// the stair's balustrade: replaces the IFC rail component of the IfcStair mesh. Returns the numbers, or null (the mesh is left alone).
function rebuildStairRail(mesh) {
  const A = analyseStair(mesh); if (!A) return null;
  const G = GUARD, { cx, cy, delta, rise, n } = A, th1 = A.th[0], zl = th => A.top[0] + ((th - th1) / delta + 0.5) * rise;   // the pitch line through the nosings
  const rb = A.rOut - 0.03, hw = G.stairBar / 2;
  // the IFC rail's height above the pitch line (its top, per 5 degree bin, the median), 0.90 to 1.00 m
  const geom = mesh.geometry, bins = new Map();
  for (const v of vertsOf(geom, A.rail)) { const th = th1 + wrap(Math.atan2(v[1] - cy, v[0] - cx) - th1), k = Math.round(th / 0.0873), h = v[2] - zl(th); if (h < 1.3 && (!bins.has(k) || h > bins.get(k))) bins.set(k, h); }
  const hs = [...bins.values()].sort((p, q) => p - q), med = hs.length ? hs[hs.length >> 1] : 0.9;
  const hTop = THREE.MathUtils.clamp(med + 0.02, 0.9, 1.0);   // the handrail's top above the pitch line
  // the ends: the foot newel just before the first tread, the head newel at the far end of the last tread
  const dir = Math.sign(delta), aS = th1 - dir * (0.5 * Math.abs(delta) + 0.04), aE = A.th[n - 1] + dir * 0.5 * Math.abs(delta) * 0.98;
  const at = (th, r, z) => [cx + Math.cos(th) * r, cy + Math.sin(th) * r, z];
  const treadTop = th => { const k = Math.round((th - th1) / delta); return k < 0 ? A.floor : A.top[Math.min(k, n - 1)]; };
  const acc = new Acc(), zrail = th => zl(th) + hTop - G.handrail / 2;
  // handrail and bottom rail: every 2.5 degrees, along the helix
  const nSeg = Math.max(8, Math.ceil(Math.abs(aE - aS) / 0.0436)), ths = Array.from({ length: nSeg + 1 }, (_, i) => aS + (aE - aS) * i / nSeg);
  acc.tube(ths.map(th => at(th, rb, zrail(th))), G.handrail / 2, 10, true);
  // the bottom rail follows the steps: a 4 cm rail lying on each tread along its arc (a rail on the pitch line would stand up to 20 cm above the tread)
  for (let k = -1; k < n; k++) {
    const a = k < 0 ? aS : A.th[k] - dir * 0.5 * Math.abs(delta) + dir * 0.002, b = k === n - 1 ? aE : (k < 0 ? A.th[0] - dir * 0.5 * Math.abs(delta) : A.th[k] + dir * 0.5 * Math.abs(delta)) - dir * 0.002;
    const z = (k < 0 ? A.floor : A.top[k]) + G.bottomH / 2 - 0.002, ns = Math.max(2, Math.ceil(Math.abs(b - a) / 0.0436));
    acc.sweepRect(Array.from({ length: ns + 1 }, (_, i) => at(a + (b - a) * i / ns, rb, z)), G.bottomT, G.bottomH);
  }
  // newel posts: from the floor (or the last tread) to the handrail
  const newel = th => { const z0 = treadTop(th) - 0.02, z1 = zrail(th) + G.handrail / 2, c = at(th, rb, (z0 + z1) / 2), e = [-Math.sin(th), Math.cos(th), 0], r = [Math.cos(th), Math.sin(th), 0]; acc.box(c, e, r, [0, 0, 1], G.newel / 2, G.newel / 2, (z1 - z0) / 2); };
  newel(aS); newel(aE);
  // balusters: even along the arc so that the clear gap (also to the newels) is at most `clear`
  const arc = Math.abs(aE - aS) * rb - G.newel, m = Math.max(1, Math.ceil((arc - G.clear) / (G.clear + G.stairBar) - 1e-9)), gap = (arc - m * G.stairBar) / (m + 1);
  let bars = 0;
  for (let k = 0; k < m; k++) {
    const s = G.newel / 2 + gap * (k + 1) + G.stairBar * (k + 0.5), th = aS + dir * s / rb;
    const foot = Math.max(treadTop(th - dir * hw / rb), treadTop(th + dir * hw / rb)) - 0.004, top = zrail(th) - G.handrail / 2 + 0.004;
    const e = [-Math.sin(th), Math.cos(th), 0], r = [Math.cos(th), Math.sin(th), 0];
    acc.box(at(th, rb, (foot + top) / 2), e, r, [0, 0, 1], hw, hw, (top - foot) / 2); bars++;
  }
  const keep = A.comps.filter(c => c !== A.rail), base = subGeometry(geom, keep, new THREE.Vector3());
  const added = acc.geometry(), merged = mergeGeometries([base, added]);
  if (!merged) return null;
  geom.dispose(); mesh.geometry = merged; merged.computeBoundingBox(); merged.computeBoundingSphere();
  const spec = { cx, cy, rOut: +A.rOut.toFixed(3), rBalusters: +rb.toFixed(3), treads: n, rise: +rise.toFixed(4), delta, floor: A.floor, th: A.th, top: A.top, half: A.half, dir, aS, aE, hTop: +hTop.toFixed(3) };
  mesh.userData.stair = spec;
  return { treads: n, bars, worstClearM: +gap.toFixed(4), barSizeM: G.stairBar, handrailM: G.handrail, handrailTopAbovePitchM: spec.hTop, riseM: spec.rise, stepAngleDeg: +(delta * 180 / Math.PI).toFixed(2), newels: 2, ifcRailRemoved: A.rail.tris.length };
}

// Called by states.js after the doors and windows are articulated and before the batches are made. Returns the list `app.railings` (one entry per IfcRailing, the
// numbers of what was drawn) and puts the stair's own numbers on `app.stairRail`.
export function rebuildGuards() {
  const list = [];
  for (const n of app.graph.nodes) {
    if (n.c !== 'IfcRailing') continue;
    const m = app.meshByGuid.get(n.n); if (!m || !m.isMesh) continue;
    try {
      const r = rebuildRailing(m);   // reads the IFC railing (line, floor, top) and draws the first version
      if (!r) continue;
      const info = { ...r, ...rebuildGuard(m, r) };
      m.userData.railing = info; list.push({ guid: n.n, ...info });
    } catch (e) { console.warn('[building] railing', n.n, e.message); }
  }
  app.stairRail = null;
  for (const n of app.graph.nodes) {
    if (n.c !== 'IfcStair') continue;
    const m = app.meshByGuid.get(n.n); if (!m || !m.isMesh) continue;
    try { const r = rebuildStairRail(m); if (r) { app.stairRail = { guid: n.n, ...r }; m.userData.stairRail = r; } } catch (e) { console.warn('[building] stair balustrade', n.n, e.message); }
  }
  return list;
}
