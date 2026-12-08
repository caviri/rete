// Steady (and implicit-Euler transient) 2D heat conduction on a rectilinear grid, for building-physics sections. Pure ESM, typed arrays, no DOM.
// Depends on sparse.js only. Units: m, W/(m K), W/(m2 K), C (or K), W per metre of depth.
//
// INPUT (plain data, can cross to a Worker)
//   {xs: Float64Array(nx) grid lines in x (increasing), ys: Float64Array(ny),
//    k: Float64Array((nx-1)*(ny-1)) conductivity per cell, cell c = j*(nx-1) + i is [xs[i], xs[i+1]] x [ys[j], ys[j+1]]; 0 = no material
//       (the cell is outside the domain),
//    boundaries: [{id, kind:'robin', h, T} | {id, kind:'dirichlet', T}],
//    edges: Int16Array(4*(nx-1)*(ny-1)): the boundary of each cell side, index 4*c + side, side 0 = bottom (y-), 1 = right (x+), 2 = top (y+),
//       3 = left (x-); 0 = adiabatic, b + 1 = boundaries[b]. Only sides of cells with k > 0 count. A 'robin' boundary is a film:
//       heat flow out of the surface q = h (T_surface - T) per m2.}
// ELEMENT   bilinear Q4 on each rectangular cell (exact stiffness of a rectangle, any aspect ratio), consistent Robin matrices. Dirichlet nodes
//           are eliminated. Nodes touched by no cell with k > 0 are inactive (T = NaN).
// OUTPUT    solveSteady(input) -> {T: Float64Array(nx*ny) (node n = j*nx + i), qx, qy: Float64Array(cells) heat flux at the cell centre
//           W/m2 (q = -k grad T; NaN where k = 0), flow: Float64Array(nb) heat leaving the domain through boundary b (W per m of depth,
//           positive = out; Robin: sum of h L (mean T - T_ext) over its edges; Dirichlet: the nodal reaction minus what the Robin edges
//           at that node take), conservationError = |sum of flows| / max |flow|, surface: [{id, minT, minAt:[x,y], maxT, maxAt:[x,y], length}] per
//           boundary, stats:{nodes, free, nnzFactor, ms}}
//           Note: a node shared by two Dirichlet boundaries takes the temperature of the one listed last; then the flow of the other is
//           the nodal reaction of that node counted for the last.
// TRANSIENT createTransient(input, rhoC, dt, T0) -> state {T (nodal), time, step()}: rhoC = volumetric heat capacity per cell J/(m3 K)
//           (Float64Array(cells)); LUMPED mass (diagonal), implicit Euler (unconditionally stable); the matrix C/dt + K is factored once and
//           reused while dt is unchanged. state.setBoundary(id, T) changes a boundary temperature. stepTransient(state, dt, rhoC?) steps
//           (refactors if dt or rhoC changed). T0: number or Float64Array(nodes) (default: the steady solution).
//   heatFlowAt(input, T) -> {flow, conservationError, surface} (the post-processing alone, used by both)
import { SymBuilder, factor, factorAsync, rcmOrder, envelopeSize } from './sparse.js';

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const KX = [[2, -2, -1, 1], [-2, 2, 1, -1], [-1, 1, 2, -2], [1, -1, -2, 2]];   // (dy/dx)/6 *
const KY = [[2, 1, -1, -2], [1, 2, -2, -1], [-1, -2, 2, 1], [-2, -1, 1, 2]];   // (dx/dy)/6 *

function cellKe(k, dx, dy) {
  const a = k * dy / dx / 6, b = k * dx / dy / 6, Ke = new Float64Array(16);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) Ke[r * 4 + c] = a * KX[r][c] + b * KY[r][c];
  return Ke;
}

// the two nodes (local 0..3 of the cell) of each side and the side length
const SIDE_NODES = [[0, 1], [1, 2], [2, 3], [3, 0]];

function geometry(input) {
  const xs = input.xs, ys = input.ys, nx = xs.length, ny = ys.length, ncx = nx - 1, ncy = ny - 1;
  if (input.k.length !== ncx * ncy) throw new Error('heat2d: k must have (nx-1)*(ny-1) entries');
  if (input.edges.length !== 4 * ncx * ncy) throw new Error('heat2d: edges must have 4 entries per cell');
  const active = new Uint8Array(nx * ny);
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) if (input.k[j * ncx + i] > 0) { active[j * nx + i] = active[j * nx + i + 1] = active[(j + 1) * nx + i] = active[(j + 1) * nx + i + 1] = 1; }
  return { xs, ys, nx, ny, ncx, ncy, active };
}

const cellNodes = (g, i, j) => [j * g.nx + i, j * g.nx + i + 1, (j + 1) * g.nx + i + 1, (j + 1) * g.nx + i];

function build(input, opts = {}) {
  const g = geometry(input), { nx, ny, ncx, ncy, xs, ys } = g, nb = input.boundaries.length, nn = nx * ny;
  // Dirichlet nodes
  const dirB = new Int16Array(nn).fill(-1);
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) {
    const c = j * ncx + i; if (!(input.k[c] > 0)) continue;
    const nd = cellNodes(g, i, j);
    for (let s = 0; s < 4; s++) { const e = input.edges[4 * c + s]; if (e > 0 && input.boundaries[e - 1].kind === 'dirichlet') for (const l of SIDE_NODES[s]) dirB[nd[l]] = e - 1; }
  }
  const freeIdx = new Int32Array(nn).fill(-1); let nf = 0;
  for (let n = 0; n < nn; n++) if (g.active[n] && dirB[n] < 0) freeIdx[n] = nf++;
  const B = new SymBuilder(nf), gb = [];
  for (let b = 0; b < nb; b++) gb.push(new Float64Array(nf));
  const addBlock = (nodes, Ke) => {
    const m = nodes.length, idx = nodes.map((n) => freeIdx[n]);
    B.addBlock(idx, Ke);
    for (let a = 0; a < m; a++) { if (idx[a] < 0) continue; for (let d = 0; d < m; d++) if (dirB[nodes[d]] >= 0) gb[dirB[nodes[d]]][idx[a]] -= Ke[a * m + d]; }
  };
  const mass = opts.rhoC ? new Float64Array(nf) : null;
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) {
    const c = j * ncx + i, k = input.k[c]; if (!(k > 0)) continue;
    const dx = xs[i + 1] - xs[i], dy = ys[j + 1] - ys[j], nd = cellNodes(g, i, j);
    addBlock(nd, cellKe(k, dx, dy));
    if (mass) for (let l = 0; l < 4; l++) if (freeIdx[nd[l]] >= 0) mass[freeIdx[nd[l]]] += opts.rhoC[c] * dx * dy / 4;
    for (let s = 0; s < 4; s++) {
      const e = input.edges[4 * c + s]; if (e <= 0) continue;
      const bd = input.boundaries[e - 1]; if (bd.kind !== 'robin') continue;
      const len = (s % 2 === 0) ? dx : dy, a = SIDE_NODES[s][0], bb = SIDE_NODES[s][1], h = bd.h * len / 6;
      addBlock([nd[a], nd[bb]], Float64Array.of(2 * h, h, h, 2 * h));
      // right-hand side h T L / 2 on both nodes, kept per boundary so that T can change
      for (const l of [a, bb]) if (freeIdx[nd[l]] >= 0) gb[e - 1][freeIdx[nd[l]]] += bd.h * len / 2;
    }
  }
  return { g, nb, nn, dirB, freeIdx, nf, B, gb, mass };
}

function rhsOf(sys, Tb, extra) {
  const f = new Float64Array(sys.nf);
  for (let b = 0; b < sys.nb; b++) { const T = Tb[b], g = sys.gb[b]; if (T) for (let i = 0; i < sys.nf; i++) f[i] += T * g[i]; }
  if (extra) for (let i = 0; i < sys.nf; i++) f[i] += extra[i];
  return f;
}

function boundaryTemps(input) { return input.boundaries.map((b) => b.T); }

function fullT(sys, x, Tb) {
  const T = new Float64Array(sys.nn).fill(NaN);
  for (let n = 0; n < sys.nn; n++) { if (sys.freeIdx[n] >= 0) T[n] = x[sys.freeIdx[n]]; else if (sys.dirB[n] >= 0) T[n] = Tb[sys.dirB[n]]; }
  return T;
}

export function heatFlowAt(input, T, Tb) {
  Tb = Tb || boundaryTemps(input);
  const g = geometry(input), { nx, ncx, ncy, xs, ys } = g, nb = input.boundaries.length, nn = nx * g.ny;
  const rc = new Float64Array(nn), qR = new Float64Array(nn), flow = new Float64Array(nb), dirB = new Int16Array(nn).fill(-1);
  const surface = input.boundaries.map((b) => ({ id: b.id, minT: Infinity, minAt: null, maxT: -Infinity, maxAt: null, length: 0 }));
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) {
    const c = j * ncx + i, k = input.k[c]; if (!(k > 0)) continue;
    const dx = xs[i + 1] - xs[i], dy = g.ys[j + 1] - g.ys[j], nd = cellNodes(g, i, j), Ke = cellKe(k, dx, dy);
    for (let a = 0; a < 4; a++) { let s = 0; for (let b = 0; b < 4; b++) s += Ke[a * 4 + b] * T[nd[b]]; rc[nd[a]] += s; }
    for (let s = 0; s < 4; s++) {
      const e = input.edges[4 * c + s]; if (e <= 0) continue;
      const bd = input.boundaries[e - 1], len = (s % 2 === 0) ? dx : dy, la = SIDE_NODES[s][0], lb = SIDE_NODES[s][1], na = nd[la], nbn = nd[lb];
      if (bd.kind === 'dirichlet') dirB[na] = dirB[nbn] = e - 1;
      else {
        const Ta = T[na], Tbb = T[nbn], Text = Tb[e - 1];
        flow[e - 1] += bd.h * len * ((Ta + Tbb) / 2 - Text);
        qR[na] += bd.h * len * ((2 * Ta + Tbb) / 6 - Text / 2); qR[nbn] += bd.h * len * ((2 * Tbb + Ta) / 6 - Text / 2);
      }
      const sf = surface[e - 1]; sf.length += len;
      const pt = (n) => [xs[n % nx], g.ys[Math.floor(n / nx)]];
      for (const n of [na, nbn]) { if (T[n] < sf.minT) { sf.minT = T[n]; sf.minAt = pt(n); } if (T[n] > sf.maxT) { sf.maxT = T[n]; sf.maxAt = pt(n); } }
    }
  }
  for (let n = 0; n < nn; n++) if (dirB[n] >= 0) flow[dirB[n]] += -rc[n] - qR[n];
  let tot = 0, mx = 0; for (let b = 0; b < nb; b++) { tot += flow[b]; mx = Math.max(mx, Math.abs(flow[b])); }
  return { flow, conservationError: mx > 0 ? Math.abs(tot) / mx : Math.abs(tot), surface };
}

function fluxes(input, T) {
  const g = geometry(input), { nx, ncx, ncy, xs, ys } = g, qx = new Float64Array(ncx * ncy).fill(NaN), qy = new Float64Array(ncx * ncy).fill(NaN);
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) {
    const c = j * ncx + i, k = input.k[c]; if (!(k > 0)) continue;
    const nd = cellNodes(g, i, j), dx = xs[i + 1] - xs[i], dy = ys[j + 1] - ys[j];
    qx[c] = -k * ((T[nd[1]] + T[nd[2]]) - (T[nd[0]] + T[nd[3]])) / (2 * dx);
    qy[c] = -k * ((T[nd[2]] + T[nd[3]]) - (T[nd[0]] + T[nd[1]])) / (2 * dy);
  }
  return { qx, qy };
}

function prepFactor(sys, extraDiag) {
  if (extraDiag) for (let i = 0; i < sys.nf; i++) sys.B.add(i, i, extraDiag[i]);
  const K = sys.B.toCSR(); sys.B = null;
  const cands = [rcmOrder(K)];
  for (const ax of [0, 1]) {
    const key = new Float64Array(sys.nf);
    for (let n = 0; n < sys.nn; n++) if (sys.freeIdx[n] >= 0) key[sys.freeIdx[n]] = ax === 0 ? (n % sys.g.nx) : Math.floor(n / sys.g.nx);
    const idx = Array.from({ length: sys.nf }, (_, i) => i).sort((a, b) => key[a] - key[b] || a - b);
    cands.push(Int32Array.from(idx));
  }
  let best = Infinity, perm = cands[0];
  for (const p of cands) { const s = envelopeSize(K, p); if (s < best) { best = s; perm = p; } }
  return { K, perm };
}

function checkPD(F) {
  if (!F.positiveDefinite) throw new Error('heat2d: the conduction matrix is singular: the domain has no boundary with a film or a fixed temperature (or a part of it is cut off)');
  return F;
}

function factorSys(sys, extraDiag) {
  const { K, perm } = prepFactor(sys, extraDiag);
  return { K, F: checkPD(factor(K, { perm })) };
}

function finishSteady(input, sys, F, Tb, t0) {
  const x = F.solve(rhsOf(sys, Tb)), T = fullT(sys, x, Tb), { qx, qy } = fluxes(input, T), post = heatFlowAt(input, T, Tb);
  return { T, qx, qy, flow: post.flow, conservationError: post.conservationError, surface: post.surface, stats: { nodes: sys.nn, free: sys.nf, nnzFactor: F.nnzFactor, ms: now() - t0 } };
}

export function solveSteady(input) {
  const t0 = now(), sys = build(input);
  if (!sys.nf) throw new Error('heat2d: no free node');
  const { F } = factorSys(sys);
  return finishSteady(input, sys, F, boundaryTemps(input), t0);
}

// same, but the factorisation yields to the event loop (cancel in a Worker); opts.shouldCancel()
export async function solveSteadyAsync(input, opts = {}) {
  const t0 = now(), sys = build(input);
  if (!sys.nf) throw new Error('heat2d: no free node');
  const { K, perm } = prepFactor(sys), F = checkPD(await factorAsync(K, { perm, shouldCancel: opts.shouldCancel, onProgress: opts.onProgress }));
  return finishSteady(input, sys, F, boundaryTemps(input), t0);
}

export function createTransient(input, rhoC, dt, T0) {
  const state = { input, rhoC, dt, time: 0, Tb: boundaryTemps(input), sys: null, F: null, x: null, T: null };
  const sys = build(input, { rhoC }), diag = new Float64Array(sys.nf);
  for (let i = 0; i < sys.nf; i++) diag[i] = sys.mass[i] / dt;
  state.cap = diag; state.sys = sys; state.F = factorSys(sys, diag).F;
  if (T0 == null) { const s = solveSteady(input); state.T = s.T; }
  else if (typeof T0 === 'number') { state.T = new Float64Array(sys.nn).fill(NaN); for (let n = 0; n < sys.nn; n++) if (sys.g.active[n]) state.T[n] = T0; for (let n = 0; n < sys.nn; n++) if (sys.dirB[n] >= 0) state.T[n] = state.Tb[sys.dirB[n]]; }
  else state.T = Float64Array.from(T0);
  state.x = new Float64Array(sys.nf); for (let n = 0; n < sys.nn; n++) if (sys.freeIdx[n] >= 0) state.x[sys.freeIdx[n]] = state.T[n];
  state.setBoundary = (id, T) => { const b = input.boundaries.findIndex((q) => q.id === id); if (b < 0) throw new Error('heat2d: unknown boundary ' + id); state.Tb[b] = T; };
  state.step = () => stepTransient(state);
  return state;
}

export function stepTransient(state, dt, rhoC) {
  if ((dt != null && dt !== state.dt) || (rhoC && rhoC !== state.rhoC)) {
    const T = state.T, x = state.x, Tb = state.Tb, t = state.time, setB = state.setBoundary, step = state.step;
    const s2 = createTransient(state.input, rhoC || state.rhoC, dt || state.dt, T);
    Object.assign(state, s2, { time: t, Tb, T, x, setBoundary: setB, step });
  }
  const sys = state.sys, rhs = new Float64Array(sys.nf);
  for (let i = 0; i < sys.nf; i++) rhs[i] = state.cap[i] * state.x[i];
  const x = state.F.solve(rhsOf(sys, state.Tb, rhs));
  state.x = x; state.T = fullT(sys, x, state.Tb); state.time += state.dt;
  return state;
}
