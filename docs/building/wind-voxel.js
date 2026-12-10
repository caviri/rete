// Voxelising the scene for the wind solver (wind-solver.js): pure arithmetic, no DOM and no three.js, so a Web Worker and node can run it.
// The grid is aligned with the wind: its x axis is the way the wind blows (a horizontal unit vector d in the page's world), y is d turned a quarter turn
// to the left (e = (-dy, dx)), z is up, with z = 0 at the lowest ground of the domain. Cell centres are at ((i + .5) h, ...) in grid metres.
//   world (x, y, z)  ->  grid  gx = (p - c).d + ox,  gy = (p - c).e + oy,  gz = z - zFloor
// What is made solid:
//   triangles   a closed shell of cells (every cell a triangle touches), then everything the outside cannot reach by flood fill is solid too: the inside of the house
//   boxes, oriented boxes and ellipsoids, solid or porous (a drag k per metre: canopies, a fence)
//   ground      every cell whose centre is below the terrain
// A shell that leaks (a hole bigger than a cell) would fill the house with air: the caller gives rooms (boxes inside the house that must stay solid); when the flood fill
// reaches more than a few cells of one, the shell is thickened by one cell and the fill is done again (up to `maxClose` times).

export function makeGrid({ box, dir, h, up = 2.2, down = 5, side = 2, top = 2.2, zFloor, zTop, minSide = 6 }) {
  const dx = dir[0], dy = dir[1], ex = -dy, ey = dx;
  const cx = (box.min[0] + box.max[0]) / 2, cy = (box.min[1] + box.max[1]) / 2;
  let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
  for (const x of [box.min[0], box.max[0]]) for (const y of [box.min[1], box.max[1]]) { const s = (x - cx) * dx + (y - cy) * dy, t = (x - cx) * ex + (y - cy) * ey; s0 = Math.min(s0, s); s1 = Math.max(s1, s); t0 = Math.min(t0, t); t1 = Math.max(t1, t); }
  const zf = zFloor ?? box.min[2], Hb = Math.max(2, box.max[2] - zf);
  const Lup = up * Hb, Ldown = down * Hb, Lside = Math.max(minSide, side * Hb), Ltop = top * Hb;
  const Lx = Lup + (s1 - s0) + Ldown, Ly = (t1 - t0) + 2 * Lside, Lz = (zTop ?? box.max[2]) - zf + Ltop;
  const ev = n => 2 * Math.ceil(n / 2);
  const nx = ev(Lx / h), ny = ev(Ly / h), nz = ev(Lz / h);
  // grid origin: the world point c + (s0 - Lup) d + (t0 - Lside) e is the grid's (0, 0)
  const ox = -(s0 - Lup), oy = -(t0 - Lside);
  return { h, nx, ny, nz, dir: [dx, dy], e: [ex, ey], c: [cx, cy], ox, oy, zFloor: zf, Hb, sizeM: [nx * h, ny * h, nz * h], house: { s0, s1, t0, t1 } };
}
export const toGrid = (G, x, y, z) => [(x - G.c[0]) * G.dir[0] + (y - G.c[1]) * G.dir[1] + G.ox, (x - G.c[0]) * G.e[0] + (y - G.c[1]) * G.e[1] + G.oy, z - G.zFloor];
export const toWorld = (G, gx, gy, gz) => { const a = gx - G.ox, b = gy - G.oy; return [G.c[0] + a * G.dir[0] + b * G.e[0], G.c[1] + a * G.dir[1] + b * G.e[1], gz + G.zFloor]; };
// a vector (no origin)
export const vecToGrid = (G, x, y, z) => [x * G.dir[0] + y * G.dir[1], x * G.e[0] + y * G.e[1], z];
export const vecToWorld = (G, a, b, z) => [a * G.dir[0] + b * G.e[0], a * G.dir[1] + b * G.e[1], z];

// triangle / box overlap (Akenine-Moller): the box has its centre c and half size hx, hy, hz; the triangle's vertices are given relative to c
function triBox(v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z, hx, hy, hz) {
  const e0x = v1x - v0x, e0y = v1y - v0y, e0z = v1z - v0z, e1x = v2x - v1x, e1y = v2y - v1y, e1z = v2z - v1z, e2x = v0x - v2x, e2y = v0y - v2y, e2z = v0z - v2z;
  // the 9 cross-product axes
  const ax = (ex, ey, ez) => {   // axes (1,0,0) x e, (0,1,0) x e, (0,0,1) x e
    let a = [0, -ez, ey], b = [ez, 0, -ex], c = [-ey, ex, 0];
    for (const A of [a, b, c]) {
      const p0 = A[0] * v0x + A[1] * v0y + A[2] * v0z, p1 = A[0] * v1x + A[1] * v1y + A[2] * v1z, p2 = A[0] * v2x + A[1] * v2y + A[2] * v2z;
      const mn = Math.min(p0, p1, p2), mx = Math.max(p0, p1, p2), r = hx * Math.abs(A[0]) + hy * Math.abs(A[1]) + hz * Math.abs(A[2]);
      if (mn > r || mx < -r) return false;
    }
    return true;
  };
  if (!ax(e0x, e0y, e0z) || !ax(e1x, e1y, e1z) || !ax(e2x, e2y, e2z)) return false;
  if (Math.min(v0x, v1x, v2x) > hx || Math.max(v0x, v1x, v2x) < -hx) return false;
  if (Math.min(v0y, v1y, v2y) > hy || Math.max(v0y, v1y, v2y) < -hy) return false;
  if (Math.min(v0z, v1z, v2z) > hz || Math.max(v0z, v1z, v2z) < -hz) return false;
  const nx = e0y * e1z - e0z * e1y, ny = e0z * e1x - e0x * e1z, nz = e0x * e1y - e0y * e1x;
  const r = hx * Math.abs(nx) + hy * Math.abs(ny) + hz * Math.abs(nz), d = nx * v0x + ny * v0y + nz * v0z;
  return Math.abs(d) <= r;
}

/**
 * scene: { triangles: [Float32Array of 9 numbers per triangle, world metres], boxes: [{ min, max, k? }] (world axis-aligned), obbs: [{ c, yaw, half: [a, b, c], k? }] (yaw in radians about z: the first half size is along (cos yaw, sin yaw)),
 *          ellipsoids: [{ c, r: [a, b, c], k? }] (world axes), ground: (x, y) => z or null, rooms: [{ min, max }] (world boxes that must be solid; used to detect a leaking shell) }
 * k is a drag per metre of the porous kind (omitted or 0: solid). Returns { solid: Uint8Array(nx*ny*nz), drag: Float32Array | null, stats }.
 */
export function voxelise(G, scene, { maxClose = 2 } = {}) {
  const { nx, ny, nz, h } = G, N = nx * ny * nz, ih = 1 / h;
  const idx = (i, j, k) => i + nx * (j + ny * k);
  const shell = new Uint8Array(N);
  const hh = h / 2;
  // 1. triangles -> shell
  let tris = 0;
  for (const T of scene.triangles || []) {
    for (let o = 0; o + 8 < T.length; o += 9) {
      const a = toGrid(G, T[o], T[o + 1], T[o + 2]), b = toGrid(G, T[o + 3], T[o + 4], T[o + 5]), c = toGrid(G, T[o + 6], T[o + 7], T[o + 8]);
      const i0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]) * ih)), i1 = Math.min(nx - 1, Math.floor(Math.max(a[0], b[0], c[0]) * ih));
      const j0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]) * ih)), j1 = Math.min(ny - 1, Math.floor(Math.max(a[1], b[1], c[1]) * ih));
      const k0 = Math.max(0, Math.floor(Math.min(a[2], b[2], c[2]) * ih)), k1 = Math.min(nz - 1, Math.floor(Math.max(a[2], b[2], c[2]) * ih));
      if (i0 > i1 || j0 > j1 || k0 > k1) continue;
      tris++;
      for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        if (shell[idx(i, j, k)]) continue;
        const cx = (i + 0.5) * h, cy = (j + 0.5) * h, cz = (k + 0.5) * h;
        if (triBox(a[0] - cx, a[1] - cy, a[2] - cz, b[0] - cx, b[1] - cy, b[2] - cz, c[0] - cx, c[1] - cy, c[2] - cz, hh, hh, hh)) shell[idx(i, j, k)] = 1;
      }
    }
  }
  // 2. the ground
  const ground = new Uint8Array(N);
  if (scene.ground) {
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const w = toWorld(G, (i + 0.5) * h, (j + 0.5) * h, 0), zg = scene.ground(w[0], w[1]) - G.zFloor;
      const top = Math.min(nz, Math.floor(zg * ih + 0.5));   // the cells whose centre is below the surface
      for (let k = 0; k < top; k++) ground[idx(i, j, k)] = 1;
    }
  }
  // 3. what the outside can reach (6-connected through the cells that are neither shell nor ground)
  const rooms = (scene.rooms || []).map(r => toGridBox(G, r.min, r.max, 0.25));
  let closed = 0, reached = new Uint8Array(N), leak = 0, closedShell = shell;
  for (let attempt = 0; attempt <= maxClose; attempt++) {
    reached = flood(G, closedShell, ground);
    if (attempt > 0) regrow(G, reached, shell, ground, attempt);   // the thickened shell took cells next to the real outside: give them back
    leak = 0;
    for (const rb of rooms) for (let k = rb.k0; k <= rb.k1; k++) for (let j = rb.j0; j <= rb.j1; j++) for (let i = rb.i0; i <= rb.i1; i++) {
      if (!reached[idx(i, j, k)]) continue;
      const w = toWorld(G, (i + 0.5) * h, (j + 0.5) * h, (k + 0.5) * h);
      if (w[0] >= rb.lo[0] && w[0] <= rb.hi[0] && w[1] >= rb.lo[1] && w[1] <= rb.hi[1]) leak++;
    }
    if (leak <= 3 || attempt === maxClose) break;
    closedShell = thicken(G, closedShell); closed++;
  }
  const solid = new Uint8Array(N); let nSolid = 0;
  for (let n = 0; n < N; n++) if (!reached[n] || ground[n]) { solid[n] = 1; nSolid++; }   // shell cells are not reached either
  // 4. porous things and solid primitives
  let drag = null; const mark = (n, k) => { if (k > 0) { if (!drag) drag = new Float32Array(N); if (!solid[n] && k > drag[n]) drag[n] = k; } else if (!solid[n]) { solid[n] = 1; nSolid++; } };
  const toLat = k => k * h;   // the drag per metre -> per lattice length
  for (const b of scene.boxes || []) forBox(G, b.min, b.max, (n) => mark(n, b.k ? toLat(b.k) : 0));
  for (const o of scene.obbs || []) {
    // a thin plate (a fence) is made one cell and a bit thick so that the cells' centres find it at every wind direction; K is the loss coefficient of a screen over that cell
    const cy = Math.cos(o.yaw), sy = Math.sin(o.yaw), hb = Math.max(o.half[1], 0.6 * h), hz = Math.max(o.half[2], 0.6 * h), R = Math.hypot(o.half[0], hb), kk = o.K ? o.K / 2 : o.k ? toLat(o.k) : 0;
    forBox(G, [o.c[0] - R, o.c[1] - R, o.c[2] - hz], [o.c[0] + R, o.c[1] + R, o.c[2] + hz], (n, w) => { const rx = w[0] - o.c[0], ry = w[1] - o.c[1], a = rx * cy + ry * sy, b = -rx * sy + ry * cy; if (Math.abs(a) <= o.half[0] && Math.abs(b) <= hb && Math.abs(w[2] - o.c[2]) <= hz) mark(n, kk); }, true);
  }
  for (const e of scene.ellipsoids || []) forBox(G, [e.c[0] - e.r[0], e.c[1] - e.r[1], e.c[2] - e.r[2]], [e.c[0] + e.r[0], e.c[1] + e.r[1], e.c[2] + e.r[2]], (n, w) => { const a = (w[0] - e.c[0]) / e.r[0], b = (w[1] - e.c[1]) / e.r[1], c = (w[2] - e.c[2]) / e.r[2]; if (a * a + b * b + c * c <= 1) mark(n, e.k ? toLat(e.k) : 0); }, true);
  let porous = 0; if (drag) for (let n = 0; n < N; n++) if (drag[n] > 0) porous++;
  return { solid, drag, stats: { cells: N, solid: nSolid, shell: countOf(shell), porous, triangles: tris, leak, thickened: closed, fluid: N - nSolid } };
}

const countOf = a => { let c = 0; for (let i = 0; i < a.length; i++) if (a[i]) c++; return c; };

// the cells a world box touches, as grid indices; fn(n, worldCentre) for each cell whose centre is inside the box (axis-aligned in the world): with `coarse` the box is a bound and fn does the test
function forBox(G, lo, hi, fn, coarse) {
  const { nx, ny, nz, h } = G; let i0 = nx, i1 = -1, j0 = ny, j1 = -1, k0 = nz, k1 = -1;
  for (const x of [lo[0], hi[0]]) for (const y of [lo[1], hi[1]]) { const g = toGrid(G, x, y, 0); i0 = Math.min(i0, Math.floor(g[0] / h)); i1 = Math.max(i1, Math.floor(g[0] / h)); j0 = Math.min(j0, Math.floor(g[1] / h)); j1 = Math.max(j1, Math.floor(g[1] / h)); }
  k0 = Math.max(0, Math.floor((lo[2] - G.zFloor) / h)); k1 = Math.min(nz - 1, Math.floor((hi[2] - G.zFloor) / h));
  i0 = Math.max(0, i0); i1 = Math.min(nx - 1, i1); j0 = Math.max(0, j0); j1 = Math.min(ny - 1, j1);
  for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const w = toWorld(G, (i + 0.5) * h, (j + 0.5) * h, (k + 0.5) * h);
    if (!coarse && (w[0] < lo[0] || w[0] > hi[0] || w[1] < lo[1] || w[1] > hi[1] || w[2] < lo[2] || w[2] > hi[2])) continue;
    fn(i + nx * (j + ny * k), w);
  }
}
function toGridBox(G, lo, hi, shrink) {
  const { nx, ny, nz, h } = G; let i0 = nx, i1 = -1, j0 = ny, j1 = -1;
  for (const x of [lo[0] + shrink, hi[0] - shrink]) for (const y of [lo[1] + shrink, hi[1] - shrink]) { const g = toGrid(G, x, y, 0); i0 = Math.min(i0, Math.floor(g[0] / h)); i1 = Math.max(i1, Math.floor(g[0] / h)); j0 = Math.min(j0, Math.floor(g[1] / h)); j1 = Math.max(j1, Math.floor(g[1] / h)); }
  // a room's box is not axis-aligned in the grid when the wind is oblique: this is the bound in grid cells, the caller keeps the cells whose centre is inside the box in the world
  return { lo: [lo[0] + shrink, lo[1] + shrink], hi: [hi[0] - shrink, hi[1] - shrink], i0: Math.max(0, i0), i1: Math.min(nx - 1, i1), j0: Math.max(0, j0), j1: Math.min(ny - 1, j1), k0: Math.max(0, Math.floor((lo[2] + shrink - G.zFloor) / h)), k1: Math.min(nz - 1, Math.floor((hi[2] - shrink - G.zFloor) / h)) };
}
// the outside region grows back over `steps` cells (not into the shell or the ground)
function regrow(G, reached, shell, ground, steps) {
  const { nx, ny, nz } = G, N = nx * ny * nz;
  for (let s = 0; s < steps; s++) {
    const add = [];
    for (let n = 0; n < N; n++) { if (!reached[n]) continue; const i = n % nx, j = ((n / nx) | 0) % ny, k = (n / (nx * ny)) | 0, tryAdd = m => { if (!reached[m] && !shell[m] && !ground[m]) add.push(m); };
      if (i > 0) tryAdd(n - 1); if (i < nx - 1) tryAdd(n + 1); if (j > 0) tryAdd(n - nx); if (j < ny - 1) tryAdd(n + nx); if (k > 0) tryAdd(n - nx * ny); if (k < nz - 1) tryAdd(n + nx * ny); }
    for (const m of add) reached[m] = 1;
  }
}
function thicken(G, shell) {
  const { nx, ny, nz } = G, out = Uint8Array.from(shell);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const n = i + nx * (j + ny * k); if (!shell[n]) continue;
    if (i > 0) out[n - 1] = 1; if (i < nx - 1) out[n + 1] = 1; if (j > 0) out[n - nx] = 1; if (j < ny - 1) out[n + nx] = 1; if (k > 0) out[n - nx * ny] = 1; if (k < nz - 1) out[n + nx * ny] = 1;
  }
  return out;
}
// the cells reachable from the boundary of the box through cells that are neither shell nor ground
function flood(G, shell, ground) {
  const { nx, ny, nz } = G, N = nx * ny * nz, seen = new Uint8Array(N), q = new Int32Array(N); let qh = 0, qt = 0;
  const push = n => { if (!seen[n] && !shell[n] && !ground[n]) { seen[n] = 1; q[qt++] = n; } };
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) { push(nx * (j + ny * k)); push(nx - 1 + nx * (j + ny * k)); }
  for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) { push(i + nx * ny * k); push(i + nx * (ny - 1 + ny * k)); }
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { push(i + nx * j); push(i + nx * (j + ny * (nz - 1))); }
  while (qh < qt) {
    const n = q[qh++], i = n % nx, j = ((n / nx) | 0) % ny, k = (n / (nx * ny)) | 0;
    if (i > 0) push(n - 1); if (i < nx - 1) push(n + 1); if (j > 0) push(n - nx); if (j < ny - 1) push(n + nx); if (k > 0) push(n - nx * ny); if (k < nz - 1) push(n + nx * ny);
  }
  return seen;
}
