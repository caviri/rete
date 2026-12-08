// The mesher of the structural model: description (fea-model.js) -> the kernel's model (fea/fem.js) and a map from the kernel's elements back to the entities.
// Pure ESM, no DOM, no three.js: runs in a Worker, in the page and in node.
//   buildFeModel(description) -> { model, map, stats }
//     model  the kernel's model: nodes, frames, shells, springs, links, fixed, loadCases, combinations (SI, N m Pa kg)
//     map    plates[id] {nx, ny, xs, ys, node: Int32Array(nx*ny) (-1 where the plate has no node), cell: Int32Array((nx-1)*(ny-1)) shell index or -1, shellStart, shellCount, z, t, trib: Float64Array(nx*ny)},
//            members[id] {frames: [indices], nodes: [ids], s: [m from p1 of each node], p1, p2, length},
//            walls[id] {springs: [{idx, s, node1, node2, trib, k}], feet: [{node, s, trib}]},
//            soil {springStart, count, nodes, trib}, bed {springStart, count, nodes, trib, bearing: Uint8Array}, links {id: index}, restraints [{spring, member, s, dir}],
//            grid {x, y: the final lines}, volume {entityId: {meshed, graph, ratio, basis}}
//     stats  element counts by type, size min/mean/max, aspect ratios, node and DOF counts, grid
//   prepareFeModel(description) -> model     the hook the worker calls before solving (jobs.js `prepare`)
// Grid: ONE set of grid lines in x and y shared by all plates (wall axes and ends, opening jambs, columns, posts, beam ends, slab and opening edges, room corners), lines closer than
// `minGapM` are merged (the heavier hint wins), every gap is divided into equal cells of at most `meshSizeM`. So nodes line up vertically through the storeys.
import { rectSection } from './frame3d.js';

const MIN_GAP = 0.05, KR_FACTOR = 0.01;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], len = a => Math.hypot(a[0], a[1], a[2]), unit = a => { const l = len(a); return [a[0] / l, a[1] / l, a[2] / l]; };
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export function buildGrid(hints, h, minGap = MIN_GAP) {
  const hs = hints.slice().sort((a, b) => a.v - b.v || b.w - a.w), acc = [];
  for (const g of hs) {
    const last = acc[acc.length - 1];
    if (!last || g.v - last.v >= minGap - 1e-9) { acc.push({ v: g.v, w: g.w }); continue; }
    if (g.w > last.w) { const prev = acc[acc.length - 2]; if (!prev || g.v - prev.v >= minGap - 1e-9) acc[acc.length - 1] = { v: g.v, w: g.w }; }
  }
  const base = acc.map(a => a.v), lines = [];
  for (let i = 0; i < base.length; i++) {
    lines.push(base[i]);
    if (i + 1 < base.length) { const n = Math.max(1, Math.ceil((base[i + 1] - base[i]) / h - 1e-9)); for (let k = 1; k < n; k++) lines.push(base[i] + (base[i + 1] - base[i]) * k / n); }
  }
  const snap = v => { let b = base[0], d = Math.abs(v - b); for (const x of base) { const e = Math.abs(v - x); if (e < d) { d = e; b = x; } } return b; };
  return { base, lines, snap };
}
const lowerBound = (arr, v) => { let a = 0, b = arr.length; while (a < b) { const m = (a + b) >> 1; if (arr[m] < v - 1e-9) a = m + 1; else b = m; } return a; };
const indexOfLine = (arr, v) => { const i = lowerBound(arr, v); return i < arr.length && Math.abs(arr[i] - v) < 1e-6 ? i : -1; };
const pointInPoly = (x, y, p) => { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > y) !== (p[j][1] > y) && x < (p[j][0] - p[i][0]) * (y - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) c = !c; return c; };
const inRect = (x, y, r) => x > r[0] && x < r[2] && y > r[1] && y < r[3];

export function buildFeModel(desc) {
  const P = desc.params, kt = P.linkStiffness, kr = kt * KR_FACTOR, mats = desc.materials;
  const nodesXYZ = [];   // flat
  const addNode = (x, y, z) => { nodesXYZ.push(x, y, z); return nodesXYZ.length / 3 - 1; };
  const frames = [], shells = [], springs = [], links = [], fixedNodes = [], map = { plates: {}, members: {}, walls: {}, links: {}, restraints: [], volume: {}, beds: {} };
  const fr = { x: desc.grid.x, y: desc.grid.y };
  const gx = buildGrid(fr.x, P.meshSizeM), gy = buildGrid(fr.y, P.meshSizeM), X = gx.lines, Y = gy.lines, nx = X.length, ny = Y.length;
  map.grid = { x: X, y: Y, baseX: gx.base, baseY: gy.base };
  const sx = gx.snap, sy = gy.snap;

  // ---------- plates ----------
  const plateById = new Map(desc.plates.map(p => [p.id, p]));
  for (const pl of desc.plates) {
    const m = mats[pl.material], o = [sx(pl.outline[0]), sy(pl.outline[1]), sx(pl.outline[2]), sy(pl.outline[3])], holes = pl.holes.map(h => [sx(h[0]), sy(h[1]), sx(h[2]), sy(h[3])]);
    const node = new Int32Array(nx * ny).fill(-1), cell = new Int32Array((nx - 1) * (ny - 1)).fill(-1), trib = new Float64Array(nx * ny);
    const shellStart = shells.length; let area = 0, dArea = 0; const dOut = pl.dataOutline ? [sx(pl.dataOutline[0]), sy(pl.dataOutline[1]), sx(pl.dataOutline[2]), sy(pl.dataOutline[3])] : null;
    const nodeOf = (i, j) => { const k = j * nx + i; if (node[k] < 0) { node[k] = addNode(X[i], Y[j], pl.z); fixedNodes.push(node[k]); } return node[k]; };
    for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
      const cx = (X[i] + X[i + 1]) / 2, cy = (Y[j] + Y[j + 1]) / 2;
      if (!inRect(cx, cy, o) || holes.some(h => inRect(cx, cy, h))) continue;
      const n = [nodeOf(i, j), nodeOf(i + 1, j), nodeOf(i + 1, j + 1), nodeOf(i, j + 1)], a = (X[i + 1] - X[i]) * (Y[j + 1] - Y[j]);
      cell[j * (nx - 1) + i] = shells.length; area += a; if (!dOut || inRect(cx, cy, dOut)) dArea += a;
      shells.push({ id: pl.id + ':' + i + ',' + j, n, E: m.E, nu: m.nu, t: pl.t, rho: m.rho, tag: 'plate:' + pl.id });
      for (const [ii, jj] of [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]]) trib[jj * nx + ii] += a / 4;
    }
    map.plates[pl.id] = { nx, ny, node, cell, trib, shellStart, shellCount: shells.length - shellStart, z: pl.z, t: pl.t, area, outline: o, holes, material: pl.material };
    map.volume[pl.id] = { meshed: dArea * pl.t, graph: pl.graphVolumeM3, basis: dOut ? 'cells x t inside the data outline (the plate runs on to the wall axes: ' + ((area - dArea) * pl.t).toFixed(2) + ' m3 more)' : 'cells x t' };
  }
  const plateNodes = id => { const pm = map.plates[id], out = []; for (let k = 0; k < pm.node.length; k++) if (pm.node[k] >= 0) out.push([k % nx, (k / nx) | 0, pm.node[k]]); return out; };
  // the node of a plate nearest to a plan point (rings of grid indices around the nearest line crossing)
  const nearestNode = (id, x, y) => {
    const pm = map.plates[id]; let i0 = 0, j0 = 0, dx = 1e18, dy = 1e18;
    for (let i = 0; i < nx; i++) if (Math.abs(X[i] - x) < dx) { dx = Math.abs(X[i] - x); i0 = i; }
    for (let j = 0; j < ny; j++) if (Math.abs(Y[j] - y) < dy) { dy = Math.abs(Y[j] - y); j0 = j; }
    let best = -1, bd = 1e18;
    for (let r = 0; r < Math.max(nx, ny); r++) {
      for (let j = Math.max(0, j0 - r); j <= Math.min(ny - 1, j0 + r); j++) for (let i = Math.max(0, i0 - r); i <= Math.min(nx - 1, i0 + r); i++) {
        if (Math.max(Math.abs(i - i0), Math.abs(j - j0)) !== r) continue;
        const n = pm.node[j * nx + i]; if (n < 0) continue;
        const d = Math.hypot(X[i] - x, Y[j] - y); if (d < bd) { bd = d; best = n; }
      }
      if (best >= 0 && (r - 1) * MIN_GAP > bd) break;
    }
    return { node: best, dist: bd };
  };
  const nodeXYZ = n => [nodesXYZ[3 * n], nodesXYZ[3 * n + 1], nodesXYZ[3 * n + 2]];

  // ---------- soil under the cellar floor, the bed under the ground slab ----------
  const floor = plateById.get('cellar-floor'), pmF = map.plates['cellar-floor'];
  { const start = springs.length, nodes = [], tr = [];
    for (let k = 0; k < pmF.node.length; k++) if (pmF.node[k] >= 0) { springs.push({ id: 'soil:' + k, n1: pmF.node[k], n2: -1, kind: 'translation', dir: [0, 0, 1], k: floor.support.ksNm3 * pmF.trib[k], tag: 'soil' }); nodes.push(pmF.node[k]); tr.push(pmF.trib[k]); }
    map.soil = { springStart: start, count: nodes.length, nodes: Int32Array.from(nodes), trib: Float64Array.from(tr), ks: floor.support.ksNm3 };
  }
  { const g = plateById.get('ground-slab'), pm = map.plates['ground-slab'], below = map.plates[g.support.below], sup = g.support;
    const Ec = mats[g.material].E, Ex = mats[sup.softMaterial || 'mat-insulation-xps'] ? mats[sup.softMaterial || 'mat-insulation-xps'].E : 15e6, kSoft = Ex / sup.softThicknessM, kBear = Ec / sup.bearingThicknessM;
    const rects = sup.bearingRects.map(r => [r[0] - 1e-6, r[1] - 1e-6, r[2] + 1e-6, r[3] + 1e-6]);
    const start = springs.length, nodes = [], tr = [], bearing = [];
    for (let k = 0; k < pm.node.length; k++) {
      if (pm.node[k] < 0 || below.node[k] < 0) continue;
      const i = k % nx, j = (k / nx) | 0, isB = rects.some(r => X[i] >= r[0] && X[i] <= r[2] && Y[j] >= r[1] && Y[j] <= r[3]);
      springs.push({ id: 'bed:' + k, n1: below.node[k], n2: pm.node[k], kind: 'translation', dir: [0, 0, 1], k: (isB ? kBear : kSoft) * pm.trib[k], tag: 'bed' });
      nodes.push(pm.node[k]); tr.push(pm.trib[k]); bearing.push(isB ? 1 : 0);
    }
    map.bed = { springStart: start, count: nodes.length, nodes: Int32Array.from(nodes), trib: Float64Array.from(tr), bearing: Uint8Array.from(bearing), kSoft, kBearing: kBear };
  }

  // ---------- wall positions (the line of nodes along each wall axis) ----------
  const walls = [];
  for (const w of desc.walls) {
    const c = w.dir === 'x' ? sy(w.c) : sx(w.c), lines = w.dir === 'x' ? X : Y, snapS = w.dir === 'x' ? sx : sy, s0 = snapS(w.s0), s1 = snapS(w.s1);
    const pos = lines.filter(v => v >= s0 - 1e-9 && v <= s1 + 1e-9);
    const ops = w.openings.map(o => [o.a, o.b]);
    const items = pos.map((s, i) => {
      const lo = i === 0 ? s : (pos[i - 1] + s) / 2, hi = i === pos.length - 1 ? s : (s + pos[i + 1]) / 2;
      let cover = hi - lo; for (const [a, b] of ops) cover -= Math.max(0, Math.min(hi, b) - Math.max(lo, a));
      return { s, full: hi - lo, cover: Math.max(0, cover), at: w.dir === 'x' ? [s, c] : [c, s] };
    });
    walls.push({ w, c, s0, s1, items });
  }

  // ---------- members: stations, nodes, frame elements ----------
  const memberById = new Map(desc.members.map(m => [m.id, m]));
  const need = new Map(desc.members.map(m => [m.id, new Set()]));
  const addNeed = (id, s) => need.get(id).add(Math.round(s * 1e4) / 1e4);
  for (const c of desc.connections) { if (c.a.member) addNeed(c.a.member, c.a.s); if (c.b.member) addNeed(c.b.member, c.b.s); }
  for (const r of desc.restraints) if (typeof r.s === 'number') addNeed(r.member, r.s);
  for (const wl of walls) {
    const w = wl.w; if (!w.upper) continue;
    if (w.upper.kind === 'member') { const m = memberById.get(w.upper.member); for (const it of wl.items) if (it.cover > 1e-9 && it.s >= m.p1[0] - 1e-9 && it.s <= m.p2[0] + 1e-9) addNeed(m.id, it.s - m.p1[0]); }
    if (w.upper.kind === 'point') { const m = memberById.get(w.upper.member); addNeed(m.id, w.upper.at[0] - m.p1[0]); }
  }
  const maxSeg = Math.max(0.3, Math.min(0.6, P.meshSizeM * 1.5));
  for (const m of desc.members) {
    const mm = { id: m.id, def: m, frames: [], nodes: [], s: [], p1: m.p1, p2: m.p2, length: 0 };
    map.members[m.id] = mm;
    if (m.host) {   // along the plate: its nodes are the plate's nodes on the axis
      const pm = map.plates[m.host], a = [sx(m.p1[0]), sy(m.p1[1])], b = [sx(m.p2[0]), sy(m.p2[1])], alongX = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]);
      const lines = alongX ? X : Y, lo = alongX ? Math.min(a[0], b[0]) : Math.min(a[1], b[1]), hi = alongX ? Math.max(a[0], b[0]) : Math.max(a[1], b[1]), cc = alongX ? a[1] : a[0], cj = alongX ? indexOfLine(Y, cc) : indexOfLine(X, cc);
      if (cj < 0) throw new Error('beam ' + m.id + ' axis is not a grid line');
      for (let k = 0; k < lines.length; k++) {
        const v = lines[k]; if (v < lo - 1e-9 || v > hi + 1e-9) continue;
        const n = alongX ? pm.node[cj * nx + k] : pm.node[k * nx + cj]; if (n < 0) continue;
        mm.nodes.push(n); mm.s.push(v - lo);
      }
      mm.p1 = alongX ? [lo, cc, pm.z] : [cc, lo, pm.z]; mm.p2 = alongX ? [hi, cc, pm.z] : [cc, hi, pm.z]; mm.length = hi - lo;
    } else if (m.hostEnds) {   // a column between two plates
      const a = nearestNode(m.hostEnds[0], m.p1[0], m.p1[1]).node, b = nearestNode(m.hostEnds[1], m.p2[0], m.p2[1]).node;
      mm.nodes = [a, b]; mm.s = [0, len(sub(nodeXYZ(b), nodeXYZ(a)))]; mm.length = mm.s[1]; mm.p1 = nodeXYZ(a); mm.p2 = nodeXYZ(b);
    } else {
      const L = len(sub(m.p2, m.p1)); mm.length = L;
      let st = [0, L, ...need.get(m.id)].filter(s => s >= -1e-9 && s <= L + 1e-9).map(s => Math.min(L, Math.max(0, s))).sort((p, q) => p - q);
      const merged = [st[0]]; for (const s of st.slice(1)) if (s - merged[merged.length - 1] > 5e-3) merged.push(s); else if (Math.abs(s - L) < 1e-9) merged[merged.length - 1] = s;
      const fine = [merged[0]];
      for (let i = 1; i < merged.length; i++) { const n = Math.max(1, Math.ceil((merged[i] - merged[i - 1]) / maxSeg - 1e-9)); for (let k = 1; k <= n; k++) fine.push(merged[i - 1] + (merged[i] - merged[i - 1]) * k / n); }
      mm.s = fine; mm.nodes = fine.map(s => addNode(...lerp(m.p1, m.p2, s / L)));
    }
    const mat = mats[m.material], sec = rectSection(m.section.b, m.section.h);
    const pinS = m.releases === 'pin-pin' && !!m.hostEnds, n = mm.nodes.length;   // a member whose ends only carry links (translations) is free to rotate there already: releasing it would leave the node's rotation without stiffness
    for (let k = 0; k + 1 < n; k++) {
      const rel = new Array(12).fill(false);
      if (pinS && k === 0) { rel[4] = rel[5] = true; }
      if (pinS && k === n - 2) { rel[10] = rel[11] = true; }
      mm.frames.push(frames.length);
      frames.push({ id: m.id + ':' + k, n1: mm.nodes[k], n2: mm.nodes[k + 1], E: mat.E, G: mat.G, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, Asy: sec.Asy, Asz: sec.Asz, b: m.section.b, h: m.section.h, zAxis: m.zAxis || null, releases: rel.some(Boolean) ? rel : null, rho: mat.rho, tag: 'member:' + m.id });
    }
    const A = m.graphSection.b * m.graphSection.h;
    map.volume[m.id] = { meshed: mm.length * A, graph: m.graphVolumeM3, basis: 'length x graph section' };
  }
  const nodeOnMember = (id, s) => { const mm = map.members[id]; let b = 0, d = 1e18; for (let k = 0; k < mm.s.length; k++) { const e = Math.abs(mm.s[k] - s); if (e < d) { d = e; b = k; } } if (d > 0.005) throw new Error('no node of ' + id + ' at s=' + s + ' (nearest ' + d.toFixed(3) + ' m)'); return mm.nodes[b]; };
  const axisOf = id => { const mm = map.members[id]; return unit(sub(mm.p2, mm.p1)); };

  // ---------- wall springs ----------
  for (const wl of walls) {
    const w = wl.w, mat = mats[w.material], rec = { springs: [], feet: [], lower: w.lower };
    map.walls[w.id] = rec;
    const lowerNodes = wl.items.map(it => nearestNode(w.lower, it.at[0], it.at[1]));
    wl.items.forEach((it, i) => rec.feet.push({ node: lowerNodes[i].node, s: it.s, trib: it.full, dist: lowerNodes[i].dist }));
    if (!w.upper || !w.loadBearing) continue;
    const addSpring = (it, i, n2, k, n1 = lowerNodes[i].node) => { if (!(k > 0)) return; const idx = springs.length; springs.push({ id: 'wall:' + w.id + ':' + i, n1, n2, kind: 'translation', dir: [0, 0, 1], k, tag: 'wall:' + w.id }); rec.springs.push({ idx, s: it.s, node1: n1, node2: n2, trib: it.cover, k }); };
    if (w.upper.kind === 'plate') {
      wl.items.forEach((it, i) => {
        if (it.cover < 1e-9) return;
        const ix = indexOfLine(X, it.at[0]), jy = indexOfLine(Y, it.at[1]); if (ix < 0 || jy < 0) return;
        const lo = map.plates[w.lower].node[jy * nx + ix], hi = map.plates[w.upper.plate].node[jy * nx + ix]; if (lo < 0 || hi < 0) return;   // a spring joins nodes on one vertical line (exact moment equilibrium)
        const H = nodesXYZ[3 * hi + 2] - nodesXYZ[3 * lo + 2];
        addSpring(it, i, hi, mat.E * w.t * it.cover / H, lo);
      });
    } else if (w.upper.kind === 'member') {
      const m = memberById.get(w.upper.member);
      wl.items.forEach((it, i) => {
        if (it.cover < 1e-9 || it.s < m.p1[0] - 1e-9 || it.s > m.p2[0] + 1e-9) return;
        const ix = indexOfLine(X, it.s), jy = indexOfLine(Y, sy(m.p1[1])); if (ix < 0 || jy < 0) return;
        const lo = map.plates[w.lower].node[jy * nx + ix]; if (lo < 0) return;   // the spring stands at the purlin's plan line
        const n2 = nodeOnMember(m.id, it.s - m.p1[0]), H = nodesXYZ[3 * n2 + 2] - nodesXYZ[3 * lo + 2];
        addSpring(it, i, n2, mat.E * w.t * it.cover / H, lo);
      });
    } else if (w.upper.kind === 'point') {
      const m = memberById.get(w.upper.member), n2 = nodeOnMember(m.id, w.upper.at[0] - m.p1[0]), low = { node: map.plates[w.lower].node[indexOfLine(Y, sy(w.upper.at[1])) * nx + indexOfLine(X, sx(w.upper.at[0]))] }, H = nodesXYZ[3 * n2 + 2] - nodesXYZ[3 * low.node + 2];
      const idx = springs.length, k = mat.E * w.t * w.upper.bearingM / H;
      springs.push({ id: 'wall:' + w.id + ':bearing', n1: low.node, n2, kind: 'translation', dir: [0, 0, 1], k, tag: 'wall:' + w.id });
      rec.springs.push({ idx, s: w.upper.at[1], node1: low.node, node2: n2, trib: w.upper.bearingM, k, why: 'bearing' });
    }
    let cov = 0; for (const it of wl.items) cov += it.cover; rec.coveredLength = cov; rec.axisLength = wl.s1 - wl.s0;
    const H = w.zTop - w.zBottom; let opArea = 0; for (const o of w.openings) opArea += (Math.min(o.b, wl.s1) - Math.max(o.a, wl.s0)) * (o.h || 0);
    if (w.upper.kind === 'point') map.volume[w.id] = { meshed: null, graph: w.graphVolumeM3, basis: 'none (gable wall: triangular top, only the ridge bearing is a spring)' };
    else map.volume[w.id] = { meshed: ((wl.s1 - wl.s0) * H - opArea) * w.t, graph: w.graphVolumeM3, basis: 'axis length x height - openings' };
  }
  for (const wl of walls) if (!map.volume[wl.w.id]) { const w = wl.w, H = w.zTop - w.zBottom; let op = 0; for (const o of w.openings) op += (Math.min(o.b, wl.s1) - Math.max(o.a, wl.s0)) * (o.h || 0); map.volume[w.id] = { meshed: ((wl.s1 - wl.s0) * H - op) * w.t, graph: w.graphVolumeM3, basis: 'axis length x height - openings' }; }

  // ---------- connections, restraints ----------
  // A bearing between two members is a pin. When the two axes do not meet (a rafter lies on top of its purlin) the pin sits at the supported member's node and a stiff arm
  // (a frame element, stiffness kt, rotations released at the pinned end) reaches it from the supporting member's node: the eccentric force then loads the supporting member with its
  // moment and the global moment equilibrium is exact. Where the nodes coincide the pin is a plain link (three translation springs).
  const ARM_A = 0.01;
  for (const c of desc.connections) {
    let n1, n2, tw;
    if (c.kind === 'plate-pin') { n1 = nearestNode(c.a.plate, c.a.at[0], c.a.at[1]).node; n2 = nodeOnMember(c.b.member, c.b.s); tw = [0, 0, 1]; }
    else { n1 = nodeOnMember(c.a.member, c.a.s); n2 = nodeOnMember(c.b.member, c.b.s); tw = axisOf(c.b.member); }
    const d = len(sub(nodeXYZ(n2), nodeXYZ(n1))), tag = 'conn:' + c.id, sliding = c.kind === 'eaves' && P.eaves === 'sliding', rec = { arm: -1, link: -1, springs: [], length: d, sliding };
    map.links[c.id] = rec;
    if (d > 1e-3 && !(globalThis.NOARM && (globalThis.NOARM === '1' || globalThis.NOARM.split(',').includes(c.kind)))) {
      const E = kt * d / ARM_A, rel = new Array(12).fill(false);
      rel[9] = rel[10] = rel[11] = true;
      if (sliding) { const dd = sub(nodeXYZ(n2), nodeXYZ(n1)); if (Math.hypot(dd[0], dd[1]) > 0.08) throw new Error('the eaves bearing ' + c.id + ' is not vertical'); rel[7] = true; }
      // a sliding arm releases its LOCAL y translation: local y must be the horizontal direction across the purlin (not whatever the tilt of the arm makes it), so the local z axis is ex x across
      let armZ = null; if (sliding) { const ex = unit(sub(nodeXYZ(n2), nodeXYZ(n1))), pa = axisOf(c.a.member), across = unit([-pa[1], pa[0], 0]); armZ = [ex[1] * across[2] - ex[2] * across[1], ex[2] * across[0] - ex[0] * across[2], ex[0] * across[1] - ex[1] * across[0]]; }
      rec.arm = frames.length;
      frames.push({ id: c.id + ':arm', n1, n2, E, G: E / 2.4, A: ARM_A, Iy: ARM_A * ARM_A / 12, Iz: ARM_A * ARM_A / 12, J: ARM_A * ARM_A / 6, Asy: 0, Asz: 0, b: 0.1, h: 0.1, zAxis: armZ, releases: rel, rho: 0, tag });
      if (sliding) { rec.springs.push(springs.length); springs.push({ id: c.id + ':twist', n1, n2, kind: 'rotation', dir: tw, k: kr, tag }); }
      else { rec.link = links.length; links.push({ id: c.id, n1, n2, kt: 0, twistAxis: tw, kr, tag }); }
    } else if (sliding) {
      const ax = axisOf(c.a.member);
      rec.springs.push(springs.length, springs.length + 1, springs.length + 2);
      springs.push({ id: c.id + ':z', n1, n2, kind: 'translation', dir: [0, 0, 1], k: kt, tag }, { id: c.id + ':along', n1, n2, kind: 'translation', dir: ax, k: kt, tag }, { id: c.id + ':twist', n1, n2, kind: 'rotation', dir: tw, k: kr, tag });
    } else { rec.link = links.length; links.push({ id: c.id, n1, n2, kt, twistAxis: tw, kr, tag }); }
  }
  for (const r of desc.restraints) {
    if (r.mode === 'held' && P.eaves !== 'held') continue;
    const targets = [];
    if (r.s === 'wallNodes') { for (const wl of walls) if (wl.w.upper && wl.w.upper.member === r.member) for (const sp of map.walls[wl.w.id].springs) targets.push(sp.node2); }
    else targets.push(nodeOnMember(r.member, r.s));
    for (const n of new Set(targets)) { map.restraints.push({ id: r.id, spring: springs.length, member: r.member, node: n, dir: r.dir, mode: r.mode, stop: !!r.stop }); springs.push({ id: 'restraint:' + r.id + ':' + n, n1: n, n2: -1, kind: r.kind || 'translation', dir: r.dir, k: r.kind === 'rotation' ? kr : kt, tag: 'restraint:' + r.id }); }
  }

  // ---------- loads ----------
  const loadCases = [], itemMap = {};
  const cellsOf = (plateId, region) => {
    const pm = map.plates[plateId], out = []; let area = 0;
    for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
      const e = pm.cell[j * (nx - 1) + i]; if (e < 0) continue;
      const cx = (X[i] + X[i + 1]) / 2, cy = (Y[j] + Y[j + 1]) / 2;
      if (region && !(region.polys.some(p => pointInPoly(cx, cy, p)) && !(region.holes || []).some(h => inRect(cx, cy, h)))) continue;
      out.push(e); area += (X[i + 1] - X[i]) * (Y[j + 1] - Y[j]);
    }
    return { cells: out, area };
  };
  const lineNodes = (plateId, line) => {   // plate nodes on a line (dir, c, s0, s1) with tributary lengths along it
    const pm = map.plates[plateId], alongX = line.dir === 'x', lines = alongX ? X : Y, cc = alongX ? sy(line.c) : sx(line.c), cj = alongX ? indexOfLine(Y, cc) : indexOfLine(X, cc), out = [];
    if (cj < 0) return out;
    const s0 = (alongX ? sx : sy)(line.s0), s1 = (alongX ? sx : sy)(line.s1), pos = lines.filter(v => v >= s0 - 1e-9 && v <= s1 + 1e-9);
    pos.forEach((s, i) => { const k = lines.indexOf(s), n = alongX ? pm.node[cj * nx + k] : pm.node[k * nx + cj]; if (n < 0) return; const lo = i === 0 ? s : (pos[i - 1] + s) / 2, hi = i === pos.length - 1 ? s : (s + pos[i + 1]) / 2; out.push({ node: n, trib: hi - lo }); });
    return out;
  };
  const memberFrames = id => map.members[id].frames;
  const frameLen = f => len(sub(nodeXYZ(frames[f].n2), nodeXYZ(frames[f].n1)));
  const hLen = f => { const d = sub(nodeXYZ(frames[f].n2), nodeXYZ(frames[f].n1)); return Math.hypot(d[0], d[1]); };
  for (const lc of desc.loads) {
    const L = { id: lc.id, nodal: [], frame: [], framePoint: [], shell: [], gravity: null }; loadCases.push(L);
    const nod = new Map(), addNodal = (n, fz) => nod.set(n, (nod.get(n) || 0) + fz);
    for (const it of lc.items) {
      let applied = 0;
      switch (it.kind) {
        case 'plateSelf': case 'areal': {
          const { cells, area } = cellsOf(it.plate, it.kind === 'areal' ? it.region : null);
          if (!(area > 0)) throw new Error('load ' + it.id + ' meets no cell of ' + it.plate);
          const p = it.totalN / area; for (const e of cells) L.shell.push({ el: e, kind: 'global', p: [0, 0, -p] });
          applied = it.totalN; itemMap[it.id] = { cells: cells.length, area }; break;
        }
        case 'wallLine': {
          const rec = map.walls[it.wall], tot = rec.feet.reduce((s, f) => s + f.trib, 0);
          for (const f of rec.feet) addNodal(f.node, it.totalN * f.trib / tot);
          applied = it.totalN; break;
        }
        case 'plateLine': {
          const ns = lineNodes(it.plate, it.line), tot = ns.reduce((s, f) => s + f.trib, 0);
          if (!(tot > 0)) throw new Error('load ' + it.id + ' meets no node of ' + it.plate);
          for (const f of ns) addNodal(f.node, it.totalN * f.trib / tot);
          applied = it.totalN; break;
        }
        case 'memberSelf': case 'purlinLine': {
          const id = it.kind === 'memberSelf' ? it.member : desc.members.find(m => m.role === 'eaves-purlin' && m.side === it.side).id, fs = memberFrames(id), Lt = fs.reduce((s, f) => s + frameLen(f), 0);
          for (const f of fs) L.frame.push({ el: f, kind: 'global', q: [0, 0, -it.totalN / Lt] });
          applied = it.totalN; break;
        }
        case 'rafterGroup': {
          const tot = it.members.reduce((s, m) => s + m.share, 0);
          for (const m of it.members) {
            const fs = memberFrames(m.id), Ti = it.totalN * m.share / tot;
            if (it.mode === 'global') { const Lt = fs.reduce((s, f) => s + frameLen(f), 0); for (const f of fs) L.frame.push({ el: f, kind: 'global', q: [0, 0, -Ti / Lt] }); }
            else { const Lh = fs.reduce((s, f) => s + hLen(f), 0); for (const f of fs) L.frame.push({ el: f, kind: 'projected', q: [0, 0, -Ti / Lh] }); }
          }
          applied = it.totalN; break;
        }
        case 'nodalAt': { const n = nearestNode(it.plate, it.at[0], it.at[1]).node; addNodal(n, it.totalN); applied = it.totalN; break; }
        case 'nodalNearest': {   // an external case (wind): a force vector at the model node nearest to a point
          let best = 0, bd = 1e18; for (let n = 0; n < nodesXYZ.length / 3; n++) { const d = len(sub(nodeXYZ(n), it.at)); if (d < bd) { bd = d; best = n; } }
          L.nodal.push({ node: best, f: [it.f[0], it.f[1], it.f[2], 0, 0, 0] }); break;
        }
        default: throw new Error('unknown load kind ' + it.kind);
      }
      itemMap[it.id] = Object.assign(itemMap[it.id] || {}, { applied });
    }
    for (const [n, fz] of nod) L.nodal.push({ node: n, f: [0, 0, -fz, 0, 0, 0] });
  }
  map.items = itemMap;
  const nNodes = nodesXYZ.length / 3, fixed = new Uint8Array(6 * nNodes);
  for (const n of fixedNodes) { fixed[6 * n] = 1; fixed[6 * n + 1] = 1; fixed[6 * n + 5] = 1; }
  const model = { nodes: Float64Array.from(nodesXYZ), frames, shells, springs, links, fixed, loadCases, combinations: desc.combinations.map(c => ({ id: c.id, factors: c.factors })) };

  // ---------- statistics ----------
  const sizes = [], aspects = [];
  for (const s of shells) { const p = s.n.map(nodeXYZ), a = len(sub(p[1], p[0])), b = len(sub(p[3], p[0])); sizes.push(Math.max(a, b)); aspects.push(Math.max(a, b) / Math.min(a, b)); }
  const fl = frames.map(f => len(sub(nodeXYZ(f.n2), nodeXYZ(f.n1))));
  const mm = a => a.length ? { min: Math.min(...a), mean: a.reduce((s, v) => s + v, 0) / a.length, max: Math.max(...a) } : { min: 0, mean: 0, max: 0 };
  const stats = {
    nodes: nNodes, dofs: 6 * nNodes, fixedDofs: fixed.reduce((s, v) => s + v, 0), shells: shells.length, frames: frames.length, springs: springs.length, links: links.length,
    shellSize: mm(sizes), shellAspect: mm(aspects), frameLength: mm(fl), grid: { x: nx, y: ny, minGapM: MIN_GAP, meshSizeM: P.meshSizeM },
    byMember: Object.fromEntries(desc.members.map(m => [m.id, map.members[m.id].frames.length])),
  };
  return { model, map, stats };
}

export function prepareFeModel(desc) { return buildFeModel(desc).model; }
