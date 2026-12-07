// The pressure on the surfaces of the house: the triangles of the house (their outside), cut small enough to paint, the side of each that faces the wind's air, their
// groups (a facade, a roof plane, a window, a door, a wall element) and the mean pressure coefficient and pressure of each group. Pure arithmetic (no DOM, no three.js).
// SIMULATED: the pressure is read from the flow field one cell outside each surface, so a window's value is the mean over its glass and frame, at the resolution of the run.
import { toGrid, isSolidAt, surfaceCp, cpOfRho, pressureOfRho } from './wind-model.js';

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/**
 * entries: [{ id (an element guid), kind: 'window' | 'door' | 'element', tris: Float32Array(9 per triangle, world) }]
 * run: from wind-model createRun (grid, solid mask), north: the site's north azimuth (for the bearings), maxEdge: the longest edge of a piece (m), cap: the most pieces
 * Returns { n, pos: Float32Array(9n), nrm: Float32Array(3n), area: Float32Array(n), grp: Int32Array(n), el: Int32Array(n), groups: [{ key, kind, id?, bearing?, area, count }], elements: [{ id, kind, area }], samples: Float32Array(6n) }
 */
export function buildSurface(entries, run, { north = 0, maxEdge = 0.5, cap = 120000, windowKinds = ['window', 'door'] } = {}) {
  const G = run.G, h = G.h;
  const bearingOf = (vx, vy) => (((Math.atan2(vx, vy) * 180 / Math.PI - north) % 360) + 360) % 360;
  const pos = [], nrm = [], area = [], grp = [], el = [], groups = [], gIndex = new Map(), elements = [];
  const group = (key, kind, extra) => { let i = gIndex.get(key); if (i == null) { i = groups.length; gIndex.set(key, i); groups.push({ key, kind, area: 0, count: 0, ...extra }); } return i; };
  const outward = (c, n) => {   // +1 when the normal points out into the air, -1 when it points in, 0 when both sides are solid (an inside surface)
    // the surface sits inside the shell of the voxels (a cell or two thick), so the sides are judged by what is further out: three probes at 2.5, 3.5 and 4.5 cells
    let sp = 0, sm = 0; const K = [2.5, 3.5, 4.5];
    for (const k of K) {
      const gp = toGrid(G, c[0] + n[0] * k * h, c[1] + n[1] * k * h, c[2] + n[2] * k * h), gm = toGrid(G, c[0] - n[0] * k * h, c[1] - n[1] * k * h, c[2] - n[2] * k * h);
      if (isSolidAt(G, run.solid, gp[0], gp[1], gp[2])) sp++; if (isSolidAt(G, run.solid, gm[0], gm[1], gm[2])) sm++;
    }
    if (sp === 3 && sm === 3) return 0;
    if (sp < sm) return 1; if (sm < sp) return -1; return 1;   // equal: open on both sides (a thin plate, an eave): keep the normal as it is
  };
  // the longest edge to cut to, raised when the house has too many pieces for the cap
  let total = 0; for (const e of entries) for (let o = 0; o + 8 < e.tris.length; o += 9) { const a = [e.tris[o], e.tris[o + 1], e.tris[o + 2]], b = [e.tris[o + 3], e.tris[o + 4], e.tris[o + 5]], c = [e.tris[o + 6], e.tris[o + 7], e.tris[o + 8]]; total += len(cross(sub(b, a), sub(c, a))) / 2; }
  let edge = maxEdge; while (total / (0.43 * edge * edge) > cap) edge *= 1.25;
  for (const e of entries) {
    const eIndex = elements.length; elements.push({ id: e.id, kind: e.kind, area: 0 });
    const win = windowKinds.includes(e.kind);
    for (let o = 0; o + 8 < e.tris.length; o += 9) {
      const stack = [[[e.tris[o], e.tris[o + 1], e.tris[o + 2]], [e.tris[o + 3], e.tris[o + 4], e.tris[o + 5]], [e.tris[o + 6], e.tris[o + 7], e.tris[o + 8]], 0]];
      const c0 = cross(sub(stack[0][1], stack[0][0]), sub(stack[0][2], stack[0][0])), A0 = len(c0) / 2;
      if (A0 < 1e-7) continue;
      const n0 = [c0[0] / (2 * A0), c0[1] / (2 * A0), c0[2] / (2 * A0)];
      while (stack.length) {
        const [a, b, c, d] = stack.pop(), ab = len(sub(b, a)), bc = len(sub(c, b)), ca = len(sub(a, c));
        if (Math.max(ab, bc, ca) > edge && d < 7) { const mab = mid(a, b), mbc = mid(b, c), mca = mid(c, a); stack.push([a, mab, mca, d + 1], [mab, b, mbc, d + 1], [mca, mbc, c, d + 1], [mab, mbc, mca, d + 1]); continue; }
        const cen = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3], ar = len(cross(sub(b, a), sub(c, a))) / 2;
        const side = outward(cen, n0); if (!side) continue;
        const n = [n0[0] * side, n0[1] * side, n0[2] * side];
        let gi;
        if (win) gi = group(e.kind + ':' + e.id, e.kind, { id: e.id });
        else if (n[2] > 0.97) gi = group('roof:flat', 'roof', { flat: true });
        else if (n[2] > 0.35) { const s = Math.round(bearingOf(n[0], n[1]) / 10) * 10 % 360, q = (((Math.round(Math.atan2(n[1], n[0]) / (Math.PI / 4))) % 8) + 8) % 8; gi = group('roof:' + q, 'roof', { bearing: s, q }); }
        else if (n[2] < -0.35) gi = group('under', 'underside');
        else { const q = (((Math.round(Math.atan2(n[1], n[0]) / (Math.PI / 2))) % 4) + 4) % 4; gi = group('facade:' + q, 'facade', { q, bearing: 0 }); }
        const gr = groups[gi]; gr.area += ar; gr.count++; gr.sumN = gr.sumN || [0, 0, 0]; gr.sumN[0] += n[0] * ar; gr.sumN[1] += n[1] * ar; gr.sumN[2] += n[2] * ar;
        elements[eIndex].area += ar;
        const flip = side < 0;
        pos.push(...a, ...(flip ? c : b), ...(flip ? b : c)); nrm.push(...n); area.push(ar); grp.push(gi); el.push(eIndex);
      }
    }
  }
  // the bearing of a facade or a roof plane: the mean outward normal's, in true compass degrees
  for (const g of groups) if (g.sumN) { g.bearing = Math.round(bearingOf(g.sumN[0], g.sumN[1])); g.tilt = Math.round(Math.acos(Math.max(-1, Math.min(1, g.sumN[2] / Math.max(len(g.sumN), 1e-9)))) * 180 / Math.PI); delete g.sumN; }
  const n = area.length, samples = new Float32Array(6 * n);
  for (let i = 0; i < n; i++) { const p = pos; samples[6 * i] = (p[9 * i] + p[9 * i + 3] + p[9 * i + 6]) / 3; samples[6 * i + 1] = (p[9 * i + 1] + p[9 * i + 4] + p[9 * i + 7]) / 3; samples[6 * i + 2] = (p[9 * i + 2] + p[9 * i + 5] + p[9 * i + 8]) / 3; samples[6 * i + 3] = nrm[3 * i]; samples[6 * i + 4] = nrm[3 * i + 1]; samples[6 * i + 5] = nrm[3 * i + 2]; }
  return { n, pos: Float32Array.from(pos), nrm: Float32Array.from(nrm), area: Float32Array.from(area), grp: Int32Array.from(grp), el: Int32Array.from(el), groups, elements, samples, edge };
}

// the Cp of every piece (one per triangle) and of each of its three corners (for a smooth painting), and the mean and extremes per group and per element
export function evaluate(surface, run, F, { corners = true } = {}) {
  const S = surface, cp = surfaceCp(run, F, S.samples), qH = run.units.qH, ps = run.units.ps;
  let cpv = null;
  if (corners) {
    cpv = new Float32Array(S.n * 3);
    const tmp = new Float32Array(6 * 3);
    for (let i = 0; i < S.n; i++) {
      for (let k = 0; k < 3; k++) { tmp[6 * k] = S.pos[9 * i + 3 * k]; tmp[6 * k + 1] = S.pos[9 * i + 3 * k + 1]; tmp[6 * k + 2] = S.pos[9 * i + 3 * k + 2]; tmp[6 * k + 3] = S.nrm[3 * i]; tmp[6 * k + 4] = S.nrm[3 * i + 1]; tmp[6 * k + 5] = S.nrm[3 * i + 2]; }
      const c3 = surfaceCp(run, F, tmp);
      for (let k = 0; k < 3; k++) cpv[3 * i + k] = Number.isNaN(c3[k]) ? cp[i] : c3[k];
    }
  }
  const acc = (count, keyOf) => {
    const sum = new Float64Array(count), wt = new Float64Array(count), mn = new Float64Array(count).fill(Infinity), mx = new Float64Array(count).fill(-Infinity);
    for (let i = 0; i < S.n; i++) { const v = cp[i]; if (Number.isNaN(v)) continue; const k = keyOf(i); sum[k] += v * S.area[i]; wt[k] += S.area[i]; if (v < mn[k]) mn[k] = v; if (v > mx[k]) mx[k] = v; }
    return Array.from({ length: count }, (_, k) => ({ meanCp: wt[k] > 0 ? sum[k] / wt[k] : NaN, minCp: wt[k] > 0 ? mn[k] : NaN, maxCp: wt[k] > 0 ? mx[k] : NaN, coveredArea: wt[k] }));
  };
  const g = acc(S.groups.length, i => S.grp[i]), e = acc(S.elements.length, i => S.el[i]);
  const decorate = (a, base) => ({ ...base, meanCp: a.meanCp, minCp: a.minCp, maxCp: a.maxCp, meanPressurePa: a.meanCp * qH, minPressurePa: a.minCp * qH, maxPressurePa: a.maxCp * qH, coveredArea: a.coveredArea });
  return { cp, cpv, groups: S.groups.map((x, k) => decorate(g[k], x)), elements: S.elements.map((x, k) => decorate(e[k], x)), qH, ps };
}

export { cpOfRho, pressureOfRho };
