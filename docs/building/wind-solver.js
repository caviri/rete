// A lattice Boltzmann solver for incompressible flow: D3Q19, BGK collision with the Smagorinsky subgrid model, in lattice units (dx = dt = 1, rho0 = 1, cs^2 = 1/3).
// Pure arithmetic on typed arrays: no DOM, no three.js, so it runs in a Web Worker, in the page's main thread when workers are missing, and in node (tests/gate/checks/check_building_wind_solver.mjs).
// SIMULATED. See README.md "Wind" for what the page does with it and what it is not (a coarse, illustrative large-eddy-style run at a low effective Reynolds number).
//
// What is computed (the same equations are in fea/equations-wind.ttl with their symbols and units):
//   populations f_i, velocities c_i (19), weights w_i (1/3 rest, 1/18 axes, 1/36 diagonals)
//   rho = sum f_i      rho u = sum f_i c_i (+ F/2)      p = rho cs^2
//   f_i(x + c_i, t + 1) = f_i - (f_i - feq_i) / tau + (1 - 1 / (2 tau)) w_i [3 (c_i - u) + 9 (c_i . u) c_i] . F
//   feq_i = w_i rho (1 + 3 c_i.u + 4.5 (c_i.u)^2 - 1.5 u.u)
//   nu = cs^2 (tau - 1/2) = (tau - 1/2) / 3
//   Smagorinsky: tau = tau0 + 3 nu_t,  nu_t = (Cs dx)^2 |S|,  |S| = sqrt(2 S_ab S_ab),  S_ab = -3 Pi_ab / (2 rho tau)  (Pi: the non-equilibrium momentum flux)
//                which gives  tau = (tau0 + sqrt(tau0^2 + 18 sqrt(2) Cs^2 |Pi| / rho)) / 2
//   porous cells (canopies, a fence): F = -k rho |u| u  (k in 1/lattice length), the half step of the force is applied to u implicitly
//   walls (no slip): half-way bounce-back, with the 6 w_i rho (c_i . u_w) term for a moving wall
//   faces of the box: 'periodic', 'wall', 'slip' (specular reflection), 'inlet' (equilibrium at the given velocity, density taken from the neighbour),
//                     'outlet' (density 1, the non-equilibrium part of the neighbour)
// Storage: structure of arrays, f[i * NT + n], NT cells of the box plus a ring of ghost cells; two arrays, pull streaming fused with the collision.

export const Q = 19;
export const CX = Int8Array.from([0, 1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0]);
export const CY = Int8Array.from([0, 0, 0, 1, -1, 0, 0, 1, -1, -1, 1, 0, 0, 0, 0, 1, -1, 1, -1]);
export const CZ = Int8Array.from([0, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0, 1, -1, -1, 1, 1, -1, -1, 1]);
export const W = Float64Array.from([1 / 3, ...Array(6).fill(1 / 18), ...Array(12).fill(1 / 36)]);
const OPP = Int8Array.from(Array.from({ length: Q }, (_, i) => (i === 0 ? 0 : i % 2 === 1 ? i + 1 : i - 1)));
const find = (x, y, z) => { for (let i = 0; i < Q; i++) if (CX[i] === x && CY[i] === y && CZ[i] === z) return i; return -1; };
const MIR = [Int8Array.from(Array.from({ length: Q }, (_, i) => find(-CX[i], CY[i], CZ[i]))), Int8Array.from(Array.from({ length: Q }, (_, i) => find(CX[i], -CY[i], CZ[i]))), Int8Array.from(Array.from({ length: Q }, (_, i) => find(CX[i], CY[i], -CZ[i])))];
const SQ2 = Math.SQRT2;

const SOLID = 1, MOVING = 2, NEAR = 4;   // flag bits: a solid cell, a moving wall (with SOLID), a fluid cell that has a solid among its 18 neighbours
export const FACES = ['xm', 'xp', 'ym', 'yp', 'zm', 'zp'];

// the equilibrium of one population
export const feq = (i, rho, ux, uy, uz) => { const cu = CX[i] * ux + CY[i] * uy + CZ[i] * uz; return W[i] * rho * (1 + 3 * cu + 4.5 * cu * cu - 1.5 * (ux * ux + uy * uy + uz * uz)); };

/**
 * o: { nx, ny, nz, solid?: Uint8Array(nx*ny*nz) (1 solid, 2 moving wall), drag?: Float32Array(nx*ny*nz) (k per cell), tau0 (0.5 < tau0), cs (Smagorinsky constant, 0 = off),
 *      bc: { xm, xp, ym, yp, zm, zp } each 'periodic' | 'wall' | 'slip' | 'inlet' | 'outlet' (default 'wall'), wallU: [ux, uy, uz] of a moving wall,
 *      f64: true stores the populations in double precision (tests), inflow: { ux: Float32Array(nz) | number, uy?, uz? } (the velocity of an 'inlet' face, a profile over z), force: [gx, gy, gz] (acceleration of every fluid cell), u0: same shape as inflow (the start) }
 */
export function createSolver(o) {
  const nx = o.nx | 0, ny = o.ny | 0, nz = o.nz | 0, N = nx * ny * nz;
  const sx = 1, sy = nx + 2, sz = (nx + 2) * (ny + 2), NT = sz * (nz + 2);
  const bc = {}; for (const k of FACES) { const v = (o.bc && o.bc[k]) || 'wall'; bc[k] = v; }
  for (const [a, b] of [['xm', 'xp'], ['ym', 'yp'], ['zm', 'zp']]) if ((bc[a] === 'periodic') !== (bc[b] === 'periodic')) throw new Error('periodic faces come in pairs: ' + a + ' and ' + b);
  const tau0 = o.tau0 ?? 0.55, Cs = o.cs ?? 0, Csm = 18 * SQ2 * Cs * Cs, F0 = o.force || [0, 0, 0], wallU = o.wallU || [0, 0, 0];
  const hasForce = F0[0] !== 0 || F0[1] !== 0 || F0[2] !== 0;
  const prof = (v, def) => { if (v == null) return Float32Array.from({ length: nz }, () => def); if (typeof v === 'number') return Float32Array.from({ length: nz }, () => v); return Float32Array.from(v); };
  const inflow = o.inflow || {}, inUx = prof(inflow.ux, 0), inUy = prof(inflow.uy, 0), inUz = prof(inflow.uz, 0);
  const start = o.u0 || inflow, u0x = prof(start.ux, 0), u0y = prof(start.uy, 0), u0z = prof(start.uz, 0);
  const OFF = Int32Array.from(Array.from({ length: Q }, (_, i) => CX[i] * sx + CY[i] * sy + CZ[i] * sz));
  const at = (x, y, z) => (x + 1) + (y + 1) * sy + (z + 1) * sz;   // padded index of the cell (x, y, z), each -1 .. n

  // ---- flags (padded)
  const flag = new Uint8Array(NT);
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) { const s = o.solid ? o.solid[x + nx * (y + ny * z)] : 0; if (s) flag[at(x, y, z)] = s === 2 ? SOLID | MOVING : SOLID; }
  // the ring: a wall face is solid (a moving one too when wallU is set on the flag value 2: use the lid helper), the others copy what is next to them
  const wallFlag = o.moveWalls ? SOLID | MOVING : SOLID;
  const ring = (face, gx, gy, gz, sx_, sy_, sz_, ox, oy, oz) => {   // set the ghost (gx,gy,gz) from the cell it mirrors/copies/neighbours (sx_,sy_,sz_)
    const g = at(gx, gy, gz), b = bc[face];
    if (b === 'wall') flag[g] = (o.moveWalls && o.moveWalls.includes(face)) ? SOLID | MOVING : SOLID;
    else if (b === 'periodic') flag[g] = flag[at(ox, oy, oz)] & (SOLID | MOVING);
    else flag[g] = flag[at(sx_, sy_, sz_)] & (SOLID | MOVING);
  };
  const clampX = x => Math.min(nx - 1, Math.max(0, x)), clampY = y => Math.min(ny - 1, Math.max(0, y)), clampZ = z => Math.min(nz - 1, Math.max(0, z));
  // x faces over the interior of y and z; y faces over x -1..nx; z faces over x and y -1..n
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) { ring('xm', -1, y, z, 0, y, z, nx - 1, y, z); ring('xp', nx, y, z, nx - 1, y, z, 0, y, z); }
  for (let z = 0; z < nz; z++) for (let x = -1; x <= nx; x++) { ring('ym', x, -1, z, clampX(x), 0, z, clampX(x), ny - 1, z); ring('yp', x, ny, z, clampX(x), ny - 1, z, clampX(x), 0, z); }
  for (let y = -1; y <= ny; y++) for (let x = -1; x <= nx; x++) { ring('zm', x, y, -1, clampX(x), clampY(y), 0, clampX(x), clampY(y), nz - 1); ring('zp', x, y, nz, clampX(x), clampY(y), nz - 1, clampX(x), clampY(y), 0); }
  // near-wall mask
  const interior = [];   // padded indices of the fluid cells that are updated, in memory order
  for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const n = at(x, y, z); if (flag[n] & SOLID) continue;
    let near = false; for (let i = 1; i < Q; i++) if (flag[n - OFF[i]] & SOLID) { near = true; break; }
    if (near) flag[n] |= NEAR;
    interior.push(n);
  }
  const drag = new Float32Array(NT); let hasDrag = false;
  if (o.drag) for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) { const k = o.drag[x + nx * (y + ny * z)]; if (k > 0 && !(flag[at(x, y, z)] & SOLID)) { drag[at(x, y, z)] = k; hasDrag = true; } }

  const FA = o.f64 ? Float64Array : Float32Array;   // double precision for the tests of slow flows (the page runs in single)
  let a = new FA(Q * NT), b = new FA(Q * NT);
  const rho = new Float32Array(NT), ux = new Float32Array(NT), uy = new Float32Array(NT), uz = new Float32Array(NT);
  const sRho = new Float32Array(NT), sUx = new Float32Array(NT), sUy = new Float32Array(NT), sUz = new Float32Array(NT);   // sums over the averaging window (rho - 1)
  let nAvg = 0, averaging = false, steps = 0, tauSum = 0, tauN = 0;
  // start: rho 1 and the start velocity in every cell, the ring included
  for (let z = -1; z <= nz; z++) for (let y = -1; y <= ny; y++) for (let x = -1; x <= nx; x++) {
    const n = at(x, y, z), k = clampZ(z), solid = (flag[n] & SOLID) !== 0, vx = solid ? 0 : u0x[k], vy = solid ? 0 : u0y[k], vz = solid ? 0 : u0z[k];
    for (let i = 0; i < Q; i++) a[i * NT + n] = feq(i, 1, vx, vy, vz);
    rho[n] = 1; ux[n] = vx; uy[n] = vy; uz[n] = vz;
  }
  b.set(a);
  const O1 = OFF[1], O3 = OFF[3], O5 = OFF[5], O7 = OFF[7], O9 = OFF[9], O11 = OFF[11], O13 = OFF[13], O15 = OFF[15], O17 = OFF[17];   // the pairs i, i + 1 are opposite: the offset of the second is minus the first
  const g = new Float64Array(Q), EV = new Float64Array(Q), lidTerm = new Float64Array(Q);
  for (let i = 0; i < Q; i++) lidTerm[i] = 6 * W[i] * (CX[i] * wallU[0] + CY[i] * wallU[1] + CZ[i] * wallU[2]);   // pulled population i, bounced from a moving wall

  function fillGhosts(f) {
    const ex = new Float64Array(Q);
    const copy = (gn, sn, map) => { for (let i = 0; i < Q; i++) f[i * NT + gn] = f[(map ? map[i] : i) * NT + sn]; };
    const macro = sn => { let r = 0, jx = 0, jy = 0, jz = 0; for (let i = 0; i < Q; i++) { const v = f[i * NT + sn]; r += v; jx += v * CX[i]; jy += v * CY[i]; jz += v * CZ[i]; } return [r, jx / r, jy / r, jz / r]; };
    const face = (name, gcell, scell, ocell, axis) => {
      const gf = flag[gcell]; if (gf & SOLID) return;
      const kind = bc[name];
      if (kind === 'periodic') copy(gcell, ocell);
      else if (kind === 'slip') copy(gcell, scell, MIR[axis]);
      else if (kind === 'inlet') {
        if (flag[scell] & SOLID) { for (let i = 0; i < Q; i++) f[i * NT + gcell] = feq(i, 1, 0, 0, 0); return; }
        const m = macro(scell), zk = clampZ(Math.floor((scell / sz) - 1 + 1e-9));
        const vx = inUx[zk], vy = inUy[zk], vz = inUz[zk];
        for (let i = 0; i < Q; i++) f[i * NT + gcell] = feq(i, m[0], vx, vy, vz);
      } else if (kind === 'outlet') {
        if (flag[scell] & SOLID) { for (let i = 0; i < Q; i++) f[i * NT + gcell] = feq(i, 1, 0, 0, 0); return; }
        const m = macro(scell);
        for (let i = 0; i < Q; i++) f[i * NT + gcell] = feq(i, 1, m[1], m[2], m[3]) + (f[i * NT + scell] - feq(i, m[0], m[1], m[2], m[3]));
      }
    };
    void ex;
    for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) { face('xm', at(-1, y, z), at(0, y, z), at(nx - 1, y, z), 0); face('xp', at(nx, y, z), at(nx - 1, y, z), at(0, y, z), 0); }
    for (let z = 0; z < nz; z++) for (let x = -1; x <= nx; x++) { const cx = clampX(x); face('ym', at(x, -1, z), at(x, 0, z), at(x, ny - 1, z), 1); face('yp', at(x, ny, z), at(x, ny - 1, z), at(x, 0, z), 1); void cx; }
    for (let y = -1; y <= ny; y++) for (let x = -1; x <= nx; x++) { face('zm', at(x, y, -1), at(x, y, 0), at(x, y, nz - 1), 2); face('zp', at(x, y, nz), at(x, y, nz - 1), at(x, y, 0), 2); }
  }
  fillGhosts(a); fillGhosts(b);

  function step(count = 1) {
    for (let it = 0; it < count; it++) {
      const src = a, dst = b;
      for (let q = 0; q < interior.length; q++) {
        const n = interior[q], fl = flag[n];
        let g0, g1, g2, g3, g4, g5, g6, g7, g8, g9, g10, g11, g12, g13, g14, g15, g16, g17, g18;
        if (fl & NEAR) {
          for (let i = 0; i < Q; i++) {
            const m = n - OFF[i], fm = flag[m];
            if (fm & SOLID) g[i] = src[OPP[i] * NT + n] + ((fm & MOVING) ? lidTerm[i] : 0); else g[i] = src[i * NT + m];
          }
          g0 = g[0]; g1 = g[1]; g2 = g[2]; g3 = g[3]; g4 = g[4]; g5 = g[5]; g6 = g[6]; g7 = g[7]; g8 = g[8]; g9 = g[9]; g10 = g[10]; g11 = g[11]; g12 = g[12]; g13 = g[13]; g14 = g[14]; g15 = g[15]; g16 = g[16]; g17 = g[17]; g18 = g[18];
        } else {
          g0 = src[n]; g1 = src[NT + n - O1]; g2 = src[2 * NT + n + O1]; g3 = src[3 * NT + n - O3]; g4 = src[4 * NT + n + O3]; g5 = src[5 * NT + n - O5]; g6 = src[6 * NT + n + O5];
          g7 = src[7 * NT + n - O7]; g8 = src[8 * NT + n + O7]; g9 = src[9 * NT + n - O9]; g10 = src[10 * NT + n + O9]; g11 = src[11 * NT + n - O11]; g12 = src[12 * NT + n + O11];
          g13 = src[13 * NT + n - O13]; g14 = src[14 * NT + n + O13]; g15 = src[15 * NT + n - O15]; g16 = src[16 * NT + n + O15]; g17 = src[17 * NT + n - O17]; g18 = src[18 * NT + n + O17];
        }
        if (hasForce || hasDrag) { g[0] = g0; g[1] = g1; g[2] = g2; g[3] = g3; g[4] = g4; g[5] = g5; g[6] = g6; g[7] = g7; g[8] = g8; g[9] = g9; g[10] = g10; g[11] = g11; g[12] = g12; g[13] = g13; g[14] = g14; g[15] = g15; g[16] = g16; g[17] = g17; g[18] = g18; }
        const r = g0 + g1 + g2 + g3 + g4 + g5 + g6 + g7 + g8 + g9 + g10 + g11 + g12 + g13 + g14 + g15 + g16 + g17 + g18;
        const ir = 1 / r;
        let vx = (g1 - g2 + g7 - g8 + g9 - g10 + g11 - g12 + g13 - g14) * ir, vy = (g3 - g4 + g7 - g8 - g9 + g10 + g15 - g16 + g17 - g18) * ir, vz = (g5 - g6 + g11 - g12 - g13 + g14 + g15 - g16 - g17 + g18) * ir;
        let Fx = 0, Fy = 0, Fz = 0;
        if (hasForce) { Fx = r * F0[0]; Fy = r * F0[1]; Fz = r * F0[2]; vx += 0.5 * Fx * ir; vy += 0.5 * Fy * ir; vz += 0.5 * Fz * ir; }
        const kd = hasDrag ? drag[n] : 0;
        if (kd > 0) {   // F = -k rho |u| u with u the half-step velocity: u = u_raw / (1 + k |u_raw| / 2), the drag then is the part of F on top of the uniform force
          const s = 1 / (1 + 0.5 * kd * Math.sqrt(vx * vx + vy * vy + vz * vz)); vx *= s; vy *= s; vz *= s;
          const sp = Math.sqrt(vx * vx + vy * vy + vz * vz); Fx = r * F0[0] - kd * r * sp * vx; Fy = r * F0[1] - kd * r * sp * vy; Fz = r * F0[2] - kd * r * sp * vz;
        }
        const usq = vx * vx + vy * vy + vz * vz, k15 = 1 - 1.5 * usq;
        // equilibria and the non-equilibrium flux
        const e0 = W[0] * r * k15;
        let pxx = 0, pyy = 0, pzz = 0, pxy = 0, pxz = 0, pyz = 0;
        // axis directions 1..6 (weight 1/18), diagonals 7..18 (1/36); written out so that the loop body is one straight line
        const wa = r / 18, wd = r / 36;
        const ca = vx, cb = vy, cc = vz;
        const e1 = wa * (k15 + 3 * ca + 4.5 * ca * ca), e2 = wa * (k15 - 3 * ca + 4.5 * ca * ca), e3 = wa * (k15 + 3 * cb + 4.5 * cb * cb), e4 = wa * (k15 - 3 * cb + 4.5 * cb * cb), e5 = wa * (k15 + 3 * cc + 4.5 * cc * cc), e6 = wa * (k15 - 3 * cc + 4.5 * cc * cc);
        let t;
        t = vx + vy; const e7 = wd * (k15 + 3 * t + 4.5 * t * t), e8 = wd * (k15 - 3 * t + 4.5 * t * t);
        t = vx - vy; const e9 = wd * (k15 + 3 * t + 4.5 * t * t), e10 = wd * (k15 - 3 * t + 4.5 * t * t);
        t = vx + vz; const e11 = wd * (k15 + 3 * t + 4.5 * t * t), e12 = wd * (k15 - 3 * t + 4.5 * t * t);
        t = vx - vz; const e13 = wd * (k15 + 3 * t + 4.5 * t * t), e14 = wd * (k15 - 3 * t + 4.5 * t * t);
        t = vy + vz; const e15 = wd * (k15 + 3 * t + 4.5 * t * t), e16 = wd * (k15 - 3 * t + 4.5 * t * t);
        t = vy - vz; const e17 = wd * (k15 + 3 * t + 4.5 * t * t), e18 = wd * (k15 - 3 * t + 4.5 * t * t);
        const n1 = g1 - e1, n2 = g2 - e2, n3 = g3 - e3, n4 = g4 - e4, n5 = g5 - e5, n6 = g6 - e6, n7 = g7 - e7, n8 = g8 - e8, n9 = g9 - e9, n10 = g10 - e10, n11 = g11 - e11, n12 = g12 - e12, n13 = g13 - e13, n14 = g14 - e14, n15 = g15 - e15, n16 = g16 - e16, n17 = g17 - e17, n18 = g18 - e18;
        pxx = n1 + n2 + n7 + n8 + n9 + n10 + n11 + n12 + n13 + n14; pyy = n3 + n4 + n7 + n8 + n9 + n10 + n15 + n16 + n17 + n18; pzz = n5 + n6 + n11 + n12 + n13 + n14 + n15 + n16 + n17 + n18;
        pxy = n7 + n8 - n9 - n10; pxz = n11 + n12 - n13 - n14; pyz = n15 + n16 - n17 - n18;
        let tau = tau0;
        if (Csm > 0) { const pm = Math.sqrt(pxx * pxx + pyy * pyy + pzz * pzz + 2 * (pxy * pxy + pxz * pxz + pyz * pyz)); tau = 0.5 * (tau0 + Math.sqrt(tau0 * tau0 + Csm * pm * ir)); }
        const om = 1 / tau;
        const n0 = g0 - e0;
        if (Fx === 0 && Fy === 0 && Fz === 0) {
          dst[n] = g0 - om * n0; dst[NT + n] = g1 - om * n1; dst[2 * NT + n] = g2 - om * n2; dst[3 * NT + n] = g3 - om * n3; dst[4 * NT + n] = g4 - om * n4; dst[5 * NT + n] = g5 - om * n5; dst[6 * NT + n] = g6 - om * n6;
          dst[7 * NT + n] = g7 - om * n7; dst[8 * NT + n] = g8 - om * n8; dst[9 * NT + n] = g9 - om * n9; dst[10 * NT + n] = g10 - om * n10; dst[11 * NT + n] = g11 - om * n11; dst[12 * NT + n] = g12 - om * n12;
          dst[13 * NT + n] = g13 - om * n13; dst[14 * NT + n] = g14 - om * n14; dst[15 * NT + n] = g15 - om * n15; dst[16 * NT + n] = g16 - om * n16; dst[17 * NT + n] = g17 - om * n17; dst[18 * NT + n] = g18 - om * n18;
        } else {
          const gf = 1 - 0.5 * om, uF = vx * Fx + vy * Fy + vz * Fz;
          const ev = EV; ev[0] = e0; ev[1] = e1; ev[2] = e2; ev[3] = e3; ev[4] = e4; ev[5] = e5; ev[6] = e6; ev[7] = e7; ev[8] = e8; ev[9] = e9; ev[10] = e10; ev[11] = e11; ev[12] = e12; ev[13] = e13; ev[14] = e14; ev[15] = e15; ev[16] = e16; ev[17] = e17; ev[18] = e18;
          for (let i = 0; i < Q; i++) {
            const cu = CX[i] * vx + CY[i] * vy + CZ[i] * vz, cF = CX[i] * Fx + CY[i] * Fy + CZ[i] * Fz;
            dst[i * NT + n] = g[i] - om * (g[i] - ev[i]) + gf * W[i] * (3 * (cF - uF) + 9 * cu * cF);
          }
        }
        rho[n] = r; ux[n] = vx; uy[n] = vy; uz[n] = vz;
        if (averaging) { sRho[n] += r - 1; sUx[n] += vx; sUy[n] += vy; sUz[n] += vz; }
        if (Csm > 0 && (q & 63) === 0) { tauSum += tau; tauN++; }
      }
      fillGhosts(dst);
      a = dst; b = src; steps++; if (averaging) nAvg++;
    }
  }

  const compact = (p, s) => { const out = new Float32Array(N); let k = 0; for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) { const base = at(0, y, z); for (let x = 0; x < nx; x++) out[k++] = s ? (flag[base + x] & SOLID ? 0 : p[base + x] / Math.max(1, nAvg)) : p[base + x]; } return out; };
  const S = {
    nx, ny, nz, N, flag,
    step, steps: () => steps, averageCount: () => nAvg,
    startAverage() { averaging = true; }, stopAverage() { averaging = false; },
    resetAverage() { sRho.fill(0); sUx.fill(0); sUy.fill(0); sUz.fill(0); nAvg = 0; },
    // fields, one value per cell (x fastest), solid cells 0: the last step's (rho, ux, uy, uz) or the means over the window (rho - 1 added back)
    fields(mean = false) {
      if (mean && nAvg > 0) { const r = compact(sRho, true); for (let i = 0; i < N; i++) r[i] += 1; return { rho: r, ux: compact(sUx, true), uy: compact(sUy, true), uz: compact(sUz, true), count: nAvg }; }
      return { rho: compact(rho, false), ux: compact(ux, false), uy: compact(uy, false), uz: compact(uz, false), count: 0 };
    },
    solid() { const s = new Uint8Array(N); let k = 0; for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) { const base = at(0, y, z); for (let x = 0; x < nx; x++) s[k++] = flag[base + x] & SOLID ? 1 : 0; } return s; },
    // total mass of the fluid cells (float64 sum), the largest speed, the extremes of the density: for the checks and the stability guard
    health() {
      let mass = 0, vmax = 0, rmin = Infinity, rmax = -Infinity, bad = 0;
      for (let q = 0; q < interior.length; q++) { const n = interior[q], r = rho[n]; if (!(r > 0) || !Number.isFinite(ux[n] + uy[n] + uz[n])) { bad++; continue; } mass += r; const v = Math.sqrt(ux[n] * ux[n] + uy[n] * uy[n] + uz[n] * uz[n]); if (v > vmax) vmax = v; if (r < rmin) rmin = r; if (r > rmax) rmax = r; }
      return { mass, vmax, rmin, rmax, bad, cells: interior.length, steps, meanTau: tauN ? tauSum / tauN : tau0 };
    },
    cellsFluid: interior.length,
    memoryBytes: 2 * Q * NT * 4 + 8 * NT * 4 + NT * 5,
    at, NT,
  };
  return S;
}
