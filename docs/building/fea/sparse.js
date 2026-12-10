// Sparse symmetric matrices and solvers for the FEA kernel. Pure ESM, typed arrays, no DOM: runs in node 18, a page and a module Worker.
//
// API
//   new SymBuilder(n)            accumulate a symmetric n x n matrix; duplicates are summed.
//     .add(i, j, v)              adds v to A[i][j] AND A[j][i] (once, for i != j); i or j < 0 is ignored (constrained dof).
//     .addBlock(dofs, ke)        dense symmetric block, ke row-major (Float64Array or array of arrays); dofs < 0 are skipped.
//     .toCSR()                   -> {n, rowPtr, colIdx, val, nnz}: UPPER triangle incl. diagonal, columns sorted, in CSR.
//   mulSym(K, x[, y])            y = A x (K is the upper-triangle CSR above).
//   residualNorm(K, x, b)        ||b - A x|| / ||b||  (absolute if b = 0); plain double arithmetic.
//   residualVector(K, x, b[, out]) b - A x with error-free products and sums (about 31 digits), for iterative refinement of badly conditioned systems.
//   rcmOrder(K)                  reverse Cuthill-McKee permutation (perm[new] = old), pseudo-peripheral start, per component.
//   envelopeSize(K, perm)        number of stored entries of the envelope factor for that ordering.
//   subMatrix(K, keep)           -> {K, map}: drop the rows/cols where keep[i] == 0; map[old] = new or -1.
//   factor(K, {perm, ordering, pivotTol, onProgress, shouldCancel}) -> F          (synchronous)
//   factorSteps(K, opts)         the same as a generator (yields every ~20 ms of work, returns F): lets a caller keep an event loop alive.
//   factorAsync(K, opts)         Promise version of factorSteps: awaits a macrotask between chunks (a Worker sees messages, e.g. cancel).
//   F.solve(b[, x]) -> x         forward/back substitution, reuse F for any number of right-hand sides. Throws if F is not positive definite.
//   F.minPivot, F.maxPivot       min / max of the pivots d_i (the squared diagonal of L), in the units of the matrix.
//   F.minRelPivot                min d_i / A_ii (the test against pivotTol).
//   F.positiveDefinite           true when every pivot is > pivotTol * A_ii. F.badIndex = original index of the first failing pivot (else -1).
//   F.nnzFactor, F.ms, F.n, F.profile
//   pcg(K, b, {tol, maxIter, x0}) -> {x, iterations, residual}   Jacobi preconditioned conjugate gradients, relative residual.
//
// Method: envelope (skyline) Cholesky K = L L^T of the permuted matrix. Why: the systems are 5,000 to 60,000 unknowns from frames and plate
// meshes; an envelope factor with a fill-reducing bandwidth ordering is short (about 100 lines), has perfectly contiguous inner loops (fast in
// JS, no indirect indexing), is deterministic and stores one factor for many right-hand sides. A general sparse multifrontal code would need
// less memory on large 3D blocks, not on these. The caller may pass its own permutation (fem.js tries coordinate sweeps and keeps the one with
// the smallest envelope) or leave `ordering: 'rcm'`.
// A pivot <= pivotTol * A_ii (default 1e-12) is a mechanism or a loss of definiteness: factorisation stops there and reports badIndex.

export class SymBuilder {
  constructor(n) {
    this.n = n; this.cap = 1 << 16; this.len = 0;
    this.I = new Int32Array(this.cap); this.J = new Int32Array(this.cap); this.V = new Float64Array(this.cap);
  }
  _grow() {
    const cap = this.cap * 2, I = new Int32Array(cap), J = new Int32Array(cap), V = new Float64Array(cap);
    I.set(this.I); J.set(this.J); V.set(this.V);
    this.I = I; this.J = J; this.V = V; this.cap = cap;
  }
  add(i, j, v) {
    if (i < 0 || j < 0 || v === 0) return;
    if (i > j) { const t = i; i = j; j = t; }
    if (this.len === this.cap) this._grow();
    const p = this.len++;
    this.I[p] = i; this.J[p] = j; this.V[p] = v;
  }
  addBlock(dofs, ke) {
    const m = dofs.length, flat = !Array.isArray(ke[0]);
    for (let a = 0; a < m; a++) {
      const da = dofs[a]; if (da < 0) continue;
      for (let b = a; b < m; b++) {
        const db = dofs[b]; if (db < 0) continue;
        const v = flat ? 0.5 * (ke[a * m + b] + ke[b * m + a]) : 0.5 * (ke[a][b] + ke[b][a]);
        if (a === b) this.add(da, da, flat ? ke[a * m + a] : ke[a][a]); else this.add(da, db, v);
      }
    }
  }
  toCSR() {
    const n = this.n, len = this.len, I = this.I, J = this.J, V = this.V;
    // stable counting sort by column, then by row: sorted by (row, col)
    const cnt = new Int32Array(n + 1);
    for (let p = 0; p < len; p++) cnt[J[p] + 1]++;
    for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
    const o1 = new Int32Array(len);
    for (let p = 0; p < len; p++) o1[cnt[J[p]]++] = p;
    cnt.fill(0);
    for (let p = 0; p < len; p++) cnt[I[p] + 1]++;
    for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
    const o2 = new Int32Array(len);
    for (let q = 0; q < len; q++) { const p = o1[q]; o2[cnt[I[p]]++] = p; }
    const rowPtr = new Int32Array(n + 1), colIdx = new Int32Array(len), val = new Float64Array(len);
    let m = 0, lastR = -1, lastC = -1;
    for (let q = 0; q < len; q++) {
      const p = o2[q], r = I[p], c = J[p];
      if (r === lastR && c === lastC) { val[m - 1] += V[p]; continue; }
      colIdx[m] = c; val[m] = V[p]; rowPtr[r + 1]++; m++; lastR = r; lastC = c;
    }
    for (let i = 0; i < n; i++) rowPtr[i + 1] += rowPtr[i];
    return { n, rowPtr, colIdx: colIdx.slice(0, m), val: val.slice(0, m), nnz: m };
  }
}

export function mulSym(K, x, y) {
  const { n, rowPtr, colIdx, val } = K;
  y = y || new Float64Array(n); y.fill(0);
  for (let i = 0; i < n; i++) {
    let s = 0; const xi = x[i];
    for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) {
      const j = colIdx[p], v = val[p];
      s += v * x[j];
      if (j !== i) y[j] += v * xi;
    }
    y[i] += s;
  }
  return y;
}

export function residualNorm(K, x, b) {
  const ax = mulSym(K, x); let r = 0, nb = 0;
  for (let i = 0; i < K.n; i++) { const d = b[i] - ax[i]; r += d * d; nb += b[i] * b[i]; }
  return nb > 0 ? Math.sqrt(r / nb) : Math.sqrt(r);
}

// b - A x accumulated with Dekker/Knuth error-free transformations, so the result is the rounding of the exact residual to double
export function residualVector(K, x, b, out) {
  const { n, rowPtr, colIdx, val } = K, hi = Float64Array.from(b), lo = new Float64Array(n), C = 134217729;
  const add = (i, p, pe) => { const h = hi[i], s = h + p, bb = s - h; lo[i] += (h - (s - bb)) + (p - bb) + pe; hi[i] = s; };
  const mulAdd = (i, v, xv) => {   // hi[i] -= v * xv exactly
    const p = v * xv, a1 = C * v, ah = a1 - (a1 - v), al = v - ah, b1 = C * xv, bh = b1 - (b1 - xv), bl = xv - bh;
    add(i, -p, -(((ah * bh - p) + ah * bl + al * bh) + al * bl));
  };
  for (let i = 0; i < n; i++) for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) { const j = colIdx[p]; mulAdd(i, val[p], x[j]); if (j !== i) mulAdd(j, val[p], x[i]); }
  out = out || new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = hi[i] + lo[i];
  return out;
}

// full symmetric adjacency without the diagonal
function adjacency(K) {
  const { n, rowPtr, colIdx } = K, deg = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) { const j = colIdx[p]; if (j !== i) { deg[i + 1]++; deg[j + 1]++; } }
  for (let i = 0; i < n; i++) deg[i + 1] += deg[i];
  const ptr = deg.slice(), adj = new Int32Array(ptr[n]), fill = deg.slice(0, n);
  for (let i = 0; i < n; i++) for (let p = rowPtr[i]; p < rowPtr[i + 1]; p++) { const j = colIdx[p]; if (j !== i) { adj[fill[i]++] = j; adj[fill[j]++] = i; } }
  return { ptr, adj };
}

export function rcmOrder(K) {
  const n = K.n, { ptr, adj } = adjacency(K), degree = (i) => ptr[i + 1] - ptr[i];
  const order = new Int32Array(n), seen = new Uint8Array(n), level = new Int32Array(n);
  let cnt = 0;
  // breadth first levels from s over unseen nodes; returns {last level nodes, depth, count}; uses `mark` to avoid touching `seen`
  const mark = new Int32Array(n).fill(-1); let stamp = 0;
  const bfs = (s) => {
    stamp++; const q = [s]; mark[s] = stamp; level[s] = 0; let head = 0;
    while (head < q.length) {
      const u = q[head++];
      for (let p = ptr[u]; p < ptr[u + 1]; p++) { const w = adj[p]; if (!seen[w] && mark[w] !== stamp) { mark[w] = stamp; level[w] = level[u] + 1; q.push(w); } }
    }
    return { q, depth: level[q[q.length - 1]] };
  };
  for (let s0 = 0; s0 < n; s0++) {
    if (seen[s0]) continue;
    let root = s0, r = bfs(root);
    for (let it = 0; it < 8; it++) {         // George-Liu pseudo-peripheral node
      let best = -1, bd = Infinity;
      for (let k = r.q.length - 1; k >= 0 && level[r.q[k]] === r.depth; k--) { const d = degree(r.q[k]); if (d < bd) { bd = d; best = r.q[k]; } }
      const r2 = bfs(best);
      if (r2.depth > r.depth) { root = best; r = r2; } else { r = bfs(root); break; }
    }
    // Cuthill-McKee from root: neighbours by increasing degree
    const comp = []; const queue = [root]; seen[root] = 1; let head = 0;
    while (head < queue.length) {
      const u = queue[head++]; comp.push(u);
      const nb = [];
      for (let p = ptr[u]; p < ptr[u + 1]; p++) { const w = adj[p]; if (!seen[w]) { seen[w] = 1; nb.push(w); } }
      nb.sort((a, b) => degree(a) - degree(b));
      for (const w of nb) queue.push(w);
    }
    for (let k = comp.length - 1; k >= 0; k--) order[cnt++] = comp[k];
  }
  return order;
}

function envelopeFirst(K, perm) {
  const n = K.n, inv = new Int32Array(n);
  for (let i = 0; i < n; i++) inv[perm[i]] = i;
  const f = new Int32Array(n); for (let i = 0; i < n; i++) f[i] = i;
  for (let i = 0; i < n; i++) {
    const a = inv[i];
    for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) {
      const b = inv[K.colIdx[p]], r = a > b ? a : b, c = a > b ? b : a;
      if (c < f[r]) f[r] = c;
    }
  }
  return { inv, f };
}

export function envelopeSize(K, perm) {
  const { f } = envelopeFirst(K, perm); let s = 0;
  for (let i = 0; i < K.n; i++) s += i - f[i] + 1;
  return s;
}

export function subMatrix(K, keep) {
  const n = K.n, map = new Int32Array(n); let m = 0;
  for (let i = 0; i < n; i++) map[i] = keep[i] ? m++ : -1;
  const rowPtr = new Int32Array(m + 1), colIdx = [], val = [];
  for (let i = 0; i < n; i++) {
    if (map[i] < 0) continue;
    for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) { const j = map[K.colIdx[p]]; if (j >= 0) { colIdx.push(j); val.push(K.val[p]); } }
    rowPtr[map[i] + 1] = colIdx.length;
  }
  return { K: { n: m, rowPtr, colIdx: Int32Array.from(colIdx), val: Float64Array.from(val), nnz: colIdx.length }, map };
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export function* factorSteps(K, opts = {}) {
  const t0 = now(), n = K.n, tol = opts.pivotTol == null ? 1e-12 : opts.pivotTol;
  let perm = opts.perm;
  if (!perm) perm = (opts.ordering === 'natural') ? Int32Array.from({ length: n }, (_, i) => i) : rcmOrder(K);
  const { inv, f } = envelopeFirst(K, perm);
  const ptr = new Float64Array(n + 1);          // Float64 offsets: the envelope may exceed 2^31 entries only in absurd cases, keep exact
  for (let i = 0; i < n; i++) ptr[i + 1] = ptr[i] + (i - f[i] + 1);
  const total = ptr[n];
  const L = new Float64Array(total), diag0 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = inv[i];
    for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) {
      const j = K.colIdx[p], b = inv[j], r = a > b ? a : b, c = a > b ? b : a;
      L[ptr[r] + (c - f[r])] += K.val[p];
      if (i === j) diag0[r] = K.val[p];
    }
  }
  let minD = Infinity, maxD = 0, minRel = Infinity, bad = -1, work = 0, lastYield = now();
  for (let i = 0; i < n; i++) {
    const fi = f[i], pi = ptr[i] - fi;
    for (let j = fi; j < i; j++) {
      const fj = f[j], pj = ptr[j] - fj;
      let s = L[pi + j];
      for (let k = fi > fj ? fi : fj; k < j; k++) s -= L[pi + k] * L[pj + k];
      L[pi + j] = s / L[pj + j];
    }
    let d = L[pi + i];
    for (let k = fi; k < i; k++) d -= L[pi + k] * L[pi + k];
    const rel = d / (diag0[i] || 1);
    if (!(d > tol * diag0[i]) || !(diag0[i] > 0)) { bad = perm[i]; if (d < minD) minD = d; minRel = Math.min(minRel, rel); break; }
    if (d < minD) minD = d; if (d > maxD) maxD = d; if (rel < minRel) minRel = rel;
    L[pi + i] = Math.sqrt(d);
    const w = i - fi; work += w * w / 2 + 1;
    if (work > 2e7) {
      work = 0;
      if (opts.onProgress) opts.onProgress((i + 1) / n);
      if (opts.shouldCancel && opts.shouldCancel()) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
      if (now() - lastYield > 20) { lastYield = now(); yield i; }
    }
  }
  if (opts.onProgress) opts.onProgress(1);
  const F = {
    n, perm, positiveDefinite: bad < 0, badIndex: bad, minPivot: minD, maxPivot: maxD, minRelPivot: minRel,
    nnzFactor: total, profile: total, ms: now() - t0,
    solve(b, x) {
      if (bad >= 0) throw new Error('factor is not positive definite (bad pivot at dof ' + bad + ')');
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) y[i] = b[perm[i]];
      for (let i = 0; i < n; i++) {                                    // L y = b
        const fi = f[i], pi = ptr[i] - fi; let s = y[i];
        for (let k = fi; k < i; k++) s -= L[pi + k] * y[k];
        y[i] = s / L[pi + i];
      }
      for (let i = n - 1; i >= 0; i--) {                               // L^T x = y
        const fi = f[i], pi = ptr[i] - fi, xi = y[i] / L[pi + i];
        y[i] = xi;
        for (let k = fi; k < i; k++) y[k] -= L[pi + k] * xi;
      }
      x = x || new Float64Array(n);
      for (let i = 0; i < n; i++) x[perm[i]] = y[i];
      return x;
    },
  };
  return F;
}

export function factor(K, opts) {
  const g = factorSteps(K, opts); let r;
  while (!(r = g.next()).done);
  return r.value;
}

const tick = () => new Promise((res) => setTimeout(res, 0));
export async function factorAsync(K, opts) {
  const g = factorSteps(K, opts); let r;
  while (!(r = g.next()).done) await tick();
  return r.value;
}

export function pcg(K, b, opts = {}) {
  const n = K.n, tol = opts.tol == null ? 1e-10 : opts.tol, maxIter = opts.maxIter || Math.max(1000, 10 * n);
  const x = opts.x0 ? Float64Array.from(opts.x0) : new Float64Array(n);
  const dinv = new Float64Array(n);
  for (let i = 0; i < n; i++) for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) if (K.colIdx[p] === i) dinv[i] = K.val[p] > 0 ? 1 / K.val[p] : 1;
  let nb = 0; for (let i = 0; i < n; i++) nb += b[i] * b[i]; nb = Math.sqrt(nb) || 1;
  const r = new Float64Array(n), z = new Float64Array(n), p = new Float64Array(n), q = new Float64Array(n);
  mulSym(K, x, q);
  let rn = 0; for (let i = 0; i < n; i++) { r[i] = b[i] - q[i]; z[i] = dinv[i] * r[i]; p[i] = z[i]; }
  let rz = 0; for (let i = 0; i < n; i++) rz += r[i] * z[i];
  let it = 0, res = 0;
  for (let i = 0; i < n; i++) rn += r[i] * r[i];
  res = Math.sqrt(rn) / nb;
  while (res > tol && it < maxIter) {
    mulSym(K, p, q);
    let pq = 0; for (let i = 0; i < n; i++) pq += p[i] * q[i];
    if (!(pq > 0)) break;
    const a = rz / pq; rn = 0;
    for (let i = 0; i < n; i++) { x[i] += a * p[i]; r[i] -= a * q[i]; rn += r[i] * r[i]; z[i] = dinv[i] * r[i]; }
    let rz2 = 0; for (let i = 0; i < n; i++) rz2 += r[i] * z[i];
    const beta = rz2 / rz; rz = rz2;
    for (let i = 0; i < n; i++) p[i] = z[i] + beta * p[i];
    res = Math.sqrt(rn) / nb; it++;
  }
  return { x, iterations: it, residual: residualNorm(K, x, b) };
}
