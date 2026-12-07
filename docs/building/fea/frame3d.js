// 3D frame element for the FEA kernel. Pure ESM, no imports, no DOM. SI units (N, m, Pa).
//
// ELEMENT   two nodes, 6 DOF each, local order [ux uy uz rx ry rz] at node 1 then node 2 (12 DOF). Local x runs from node 1 to node 2.
// AXES      frameAxes(p1, p2, zAxis): ez = the given vector made perpendicular to x (the section's "h" direction for a rectangle, depth b x h
//           with b along y). Default zAxis: global Z made perpendicular; for a vertical member (x parallel to Z) global X. ey = ez x ex.
//           R (9 numbers, row major) has rows ex, ey, ez: u_local = R u_global.
// SECTION   A, Iy (about local y, bending in the x-z plane, uses h), Iz (about local z, x-y plane, uses b), J (St Venant), Asy, Asz (shear
//           areas along y and z). Asy or Asz = 0, Infinity or missing means NO shear deformation (Euler-Bernoulli) in that plane; otherwise
//           Timoshenko, phi = 12 E I / (G As L^2).
// SIGN CONVENTION (internal forces, at a station x)
//           N, Vy, Vz, T, My, Mz = the force/moment the material on the +x side exerts on the material on the -x side, in local axes:
//           N > 0 tension; Vy, Vz positive along +y, +z on that face; T, My, Mz positive about +x, +y, +z.
//           Equilibrium with a load q per length: dV/dx = -q, dMz/dx = -Vy, dMy/dx = +Vz, so a cantilever with a tip load P in +y has Vy = +P
//           and Mz = +P (L - x) (curvature d2v/dx2 = Mz/EIz > 0); with tip load +z, Vz = +P and My = -P (L - x).
//           S (12 numbers) = the forces and moments the nodes exert ON the element at its two ends, local axes (S = K u + fixed-end forces):
//           S[0..5] at node 1 = [-N(0), -Vy(0), -Vz(0), -T(0), -My(0), -Mz(0)], S[6..11] at node 2 = [N(L), Vy(L), Vz(L), T(L), My(L), Mz(L)].
// LOADS     load = {q:[qx,qy,qz] per unit length in LOCAL axes, pts:[{a: fraction 0..1, f:[fx,fy,fz]}]} (forces in local axes).
//           Fixed-end forces are exact for Timoshenko too (the shear term is part of the clamped-clamped solution).
// RELEASES  releases = 12 booleans (local DOF), by static condensation: K* = Kcc - Kcr Krr^-1 Krc, f* = fc - Kcr Krr^-1 fr; released rows and
//           columns of K* are exactly zero. A set of releases that leaves a rigid-body motion of the member (both axial, or both torsion
//           ends) throws.
// RESULTS   Everything between the ends is exact for uniform loads and point loads (closed form polynomials), not an interpolation.
//
// API
//   rectSection(b, h) -> {A, Iy, Iz, J, Asy, Asz, Wy, Wz, b, h}. J by the exact series J = a c^3/3 - 64 c^4/pi^5 sum_{n odd} tanh(n pi a/2c)/n^5
//                        (a >= c the sides); Asy = Asz = 5/6 A; Wy = b h^2/6, Wz = h b^2/6.
//   frameAxes(p1, p2, zAxis|null) -> {L, R:[9], ex, ey, ez}
//   frameElement(props, p1, p2, zAxis, releases) -> el {L, R, props, Kfull (12x12 Float64Array), K (condensed), rel}
//   frameFixedEnd(props, L, load) -> Float64Array(12) clamped end forces on the element
//   frameEquivalent(el, load) -> {S: condensed fixed-end vector (zero at released DOF), Sfull}; nodal load vector = -S
//   frameEndState(el, uLocal12, load) -> {u: all 12 local DOF (released ones recovered), S}
//   frameResults(el, uLocal12, load, k) -> {stations (k points) , ends:{i,j}, S, extremes, sigma, tau}
//   frameStationValues(el, uLocal12, load, xs[]) -> arrays at the given fractions
//   blockRotate(K, R, nb) -> Tt K T for a matrix of nb 3-blocks per side; rotateVec(v, R, nb, toLocal)
const D2 = [1, -1, 1, -1];

export function rectSection(b, h) {
  const A = b * h, a = Math.max(b, h), c = Math.min(b, h);
  let s = 0;
  for (let n = 1; n < 80; n += 2) s += Math.tanh(n * Math.PI * a / (2 * c)) / Math.pow(n, 5);
  const J = a * c * c * c / 3 - 64 * Math.pow(c, 4) / Math.pow(Math.PI, 5) * s;
  return { A, Iy: b * h * h * h / 12, Iz: h * b * b * b / 12, J, Asy: 5 / 6 * A, Asz: 5 / 6 * A, Wy: b * h * h / 6, Wz: h * b * b / 6, b, h };
}

function norm3(v) { return Math.hypot(v[0], v[1], v[2]); }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

export function frameAxes(p1, p2, zAxis) {
  const d = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]], L = norm3(d);
  if (!(L > 0)) throw new Error('frame of zero length');
  const ex = [d[0] / L, d[1] / L, d[2] / L];
  let ref = zAxis && norm3(zAxis) > 0 ? zAxis : (Math.abs(ex[2]) > 1 - 1e-9 ? [1, 0, 0] : [0, 0, 1]);
  const pr = dot(ref, ex);
  let ez = [ref[0] - pr * ex[0], ref[1] - pr * ex[1], ref[2] - pr * ex[2]];
  const nz = norm3(ez);
  if (nz < 1e-9 * norm3(ref)) throw new Error('frame z axis is parallel to the member');
  ez = [ez[0] / nz, ez[1] / nz, ez[2] / nz];
  const ey = cross(ez, ex);
  return { L, ex, ey, ez, R: [ex[0], ex[1], ex[2], ey[0], ey[1], ey[2], ez[0], ez[1], ez[2]] };
}

function shearOn(GAs) { return GAs > 0 && isFinite(GAs); }

// bending in one plane, DOF (v1, phi1, v2, phi2); phi = slope rotation (rotation about the plane's axis)
function planeStiff(EI, GAs, L) {
  const phi = shearOn(GAs) ? 12 * EI / (GAs * L * L) : 0, c = EI / (L * L * L * (1 + phi));
  return [
    [12 * c, 6 * L * c, -12 * c, 6 * L * c],
    [6 * L * c, (4 + phi) * L * L * c, -6 * L * c, (2 - phi) * L * L * c],
    [-12 * c, -6 * L * c, 12 * c, -6 * L * c],
    [6 * L * c, (2 - phi) * L * L * c, -6 * L * c, (4 + phi) * L * L * c],
  ];
}

// clamped-clamped solution of one plane under q (per length) and point loads pts [{a (m), P}]: returns V0, M0 (internal at x = 0)
function planeClamped(EI, GAs, L, q, pts) {
  const g = shearOn(GAs) ? EI / GAs : 0;
  let s1 = q * L * L * L / 6, s2 = q * L * L * L * L / 24, s3 = q * L * L / 2;
  for (const p of pts) { const d = L - p.a; s1 += p.P * d * d / 2; s2 += p.P * d * d * d / 6; s3 += p.P * d; }
  const r1 = -s1, r2 = -s2 + g * s3, a22 = g * L - L * L * L / 6, det = g * L * L + Math.pow(L, 4) / 12;
  return { M0: (r1 * a22 + L * L / 2 * r2) / det, V0: (L * r2 - L * L / 2 * r1) / det };
}

function planeEnds(pl, L) {
  const e = planeEval(pl, L);
  return [-pl.V0, -pl.M0, e.V, e.M];
}

function planeEval(pl, x) {
  const { q, V0, M0 } = pl;
  let V = V0 - q * x, M = M0 - V0 * x + q * x * x / 2, A = M0 * x - V0 * x * x / 2 + q * x * x * x / 6;
  let B = M0 * x * x / 2 - V0 * x * x * x / 6 + q * x * x * x * x / 24, C = V0 * x - q * x * x / 2;
  for (const p of pl.pts) if (x >= p.a) {
    const d = x - p.a; V -= p.P; M += p.P * d; A += p.P * d * d / 2; B += p.P * d * d * d / 6; C -= p.P * d;
  }
  const phi = pl.phi0 + A / pl.EI, v = pl.v0 + pl.phi0 * x + B / pl.EI + (pl.shear ? C / pl.GAs : 0);
  return { V, M, phi, v };
}

function planeParams(EI, GAs, L, load, c0, c1) {   // c0: index of q/f comp (1 = y, 2 = z)
  const q = load && load.q ? load.q[c0] : 0, pts = [];
  if (load && load.pts) for (const p of load.pts) if (p.f[c0] !== 0) pts.push({ a: p.a * L, P: p.f[c0] });
  return { q, pts, EI, GAs, shear: shearOn(GAs) };
}

export function frameLocalStiffness(props, L) {
  const K = new Float64Array(144), set = (i, j, v) => { K[i * 12 + j] = v; };
  const ea = props.E * props.A / L, gj = props.G * props.J / L;
  set(0, 0, ea); set(6, 6, ea); set(0, 6, -ea); set(6, 0, -ea);
  set(3, 3, gj); set(9, 9, gj); set(3, 9, -gj); set(9, 3, -gj);
  const kxy = planeStiff(props.E * props.Iz, props.G * props.Asy, L), kxz = planeStiff(props.E * props.Iy, props.G * props.Asz, L);
  const ixy = [1, 5, 7, 11], ixz = [2, 4, 8, 10];
  for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) {
    set(ixy[a], ixy[b], kxy[a][b]);
    set(ixz[a], ixz[b], kxz[a][b] * D2[a] * D2[b]);
  }
  return K;
}

export function frameFixedEnd(props, L, load) {
  const S = new Float64Array(12);
  if (!load) return S;
  const q = load.q || [0, 0, 0], pts = load.pts || [];
  let N0 = q[0] * L / 2, sumP = 0;
  for (const p of pts) { N0 += p.f[0] * (1 - p.a); sumP += p.f[0]; }
  S[0] = -N0; S[6] = N0 - q[0] * L - sumP;
  const pxy = planeParams(props.E * props.Iz, props.G * props.Asy, L, load, 1), pxz = planeParams(props.E * props.Iy, props.G * props.Asz, L, load, 2);
  for (const [pp, idx, sg] of [[pxy, [1, 5, 7, 11], D2.map(() => 1)], [pxz, [2, 4, 8, 10], D2]]) {
    const cl = planeClamped(pp.EI, pp.GAs, L, pp.q, pp.pts), pl = { q: pp.q, pts: pp.pts, V0: cl.V0, M0: cl.M0, EI: pp.EI, GAs: pp.GAs, shear: pp.shear, phi0: 0, v0: 0 };
    const e = planeEnds(pl, L);
    for (let a = 0; a < 4; a++) S[idx[a]] = e[a] * sg[a];
  }
  return S;
}

function solveSmall(A, n, B, m) {            // A (n x n, row major array), B (n x m); returns A^-1 B, Gaussian elimination with pivoting
  const a = Float64Array.from(A), b = Float64Array.from(B);
  let scale = 0; for (let i = 0; i < n * n; i++) scale = Math.max(scale, Math.abs(a[i]));
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r;
    if (Math.abs(a[p * n + c]) < 1e-12 * scale) throw new Error('the releases leave a rigid-body motion of the member');
    if (p !== c) { for (let k = 0; k < n; k++) { const t = a[c * n + k]; a[c * n + k] = a[p * n + k]; a[p * n + k] = t; } for (let k = 0; k < m; k++) { const t = b[c * m + k]; b[c * m + k] = b[p * m + k]; b[p * m + k] = t; } }
    for (let r = c + 1; r < n; r++) {
      const f = a[r * n + c] / a[c * n + c]; if (f === 0) continue;
      for (let k = c; k < n; k++) a[r * n + k] -= f * a[c * n + k];
      for (let k = 0; k < m; k++) b[r * m + k] -= f * b[c * m + k];
    }
  }
  for (let c = n - 1; c >= 0; c--) for (let k = 0; k < m; k++) {
    let s = b[c * m + k]; for (let j = c + 1; j < n; j++) s -= a[c * n + j] * b[j * m + k];
    b[c * m + k] = s / a[c * n + c];
  }
  return b;
}

function buildRelease(Kf, releases) {
  const R = [], C = [];
  for (let i = 0; i < 12; i++) (releases[i] ? R : C).push(i);
  if (!R.length) return null;
  const nr = R.length, nc = C.length, Krr = new Float64Array(nr * nr), Krc = new Float64Array(nr * nc);
  for (let a = 0; a < nr; a++) { for (let b = 0; b < nr; b++) Krr[a * nr + b] = Kf[R[a] * 12 + R[b]]; for (let b = 0; b < nc; b++) Krc[a * nc + b] = Kf[R[a] * 12 + C[b]]; }
  const X = solveSmall(Krr, nr, Krc, nc);       // Krr^-1 Krc
  const K = new Float64Array(144);
  for (let a = 0; a < nc; a++) for (let b = 0; b < nc; b++) {
    let s = Kf[C[a] * 12 + C[b]];
    for (let r = 0; r < nr; r++) s -= Kf[C[a] * 12 + R[r]] * X[r * nc + b];     // Kcr Krr^-1 Krc
    K[C[a] * 12 + C[b]] = s;
  }
  return { R, C, nr, nc, Krr, Krc, X, K, Kf };
}

export function frameElement(props, p1, p2, zAxis, releases) {
  const ax = frameAxes(p1, p2, zAxis), Kfull = frameLocalStiffness(props, ax.L);
  const rel = releases && releases.some(Boolean) ? buildRelease(Kfull, releases) : null;
  return { L: ax.L, R: ax.R, props, Kfull, K: rel ? rel.K : Kfull, rel };
}

export function frameEquivalent(el, load) {
  const Sfull = frameFixedEnd(el.props, el.L, load);
  if (!el.rel) return { S: Sfull, Sfull };
  const { R, C, nr, nc, Krr, Kf } = el.rel, S = new Float64Array(12);
  const Sr = new Float64Array(nr); for (let a = 0; a < nr; a++) Sr[a] = Sfull[R[a]];
  const y = solveSmall(Krr, nr, Sr, 1);          // Krr^-1 Sr
  for (let a = 0; a < nc; a++) {
    let s = Sfull[C[a]];
    for (let r = 0; r < nr; r++) s -= Kf[C[a] * 12 + R[r]] * y[r];
    S[C[a]] = s;
  }
  return { S, Sfull };
}

// all 12 local displacements (released DOF recovered) and the end forces on the element
export function frameEndState(el, ul, load) {
  const { Sfull } = frameEquivalent(el, load), u = Float64Array.from(ul);
  if (el.rel) {
    const { R, C, nr, nc, Krr, Krc } = el.rel, rhs = new Float64Array(nr);
    for (let a = 0; a < nr; a++) { let s = Sfull[R[a]]; for (let b = 0; b < nc; b++) s += Krc[a * nc + b] * ul[C[b]]; rhs[a] = -s; }
    const ur = solveSmall(Krr, nr, rhs, 1);
    for (let a = 0; a < nr; a++) u[R[a]] = ur[a];
  }
  const S = new Float64Array(12);
  for (let i = 0; i < 12; i++) { let s = Sfull[i]; for (let j = 0; j < 12; j++) s += el.Kfull[i * 12 + j] * u[j]; S[i] = s; }
  if (el.rel) for (const r of el.rel.R) S[r] = 0;
  return { u, S };
}

function prepare(el, ul, load) {
  const { u, S } = frameEndState(el, ul, load), L = el.L, p = el.props, q = (load && load.q) || [0, 0, 0];
  const pts = load && load.pts ? load.pts : [];
  const axial = pts.filter((t) => t.f[0] !== 0).map((t) => ({ a: t.a * L, P: t.f[0] }));
  const pxy = planeParams(p.E * p.Iz, p.G * p.Asy, L, load, 1), pxz = planeParams(p.E * p.Iy, p.G * p.Asz, L, load, 2);
  Object.assign(pxy, { V0: -S[1], M0: -S[5], v0: u[1], phi0: u[5] });
  Object.assign(pxz, { V0: -S[2], M0: S[4], v0: u[2], phi0: -u[4] });     // plane variables of the x-z plane: v = w, phi = -ry, M = -My
  const N0 = -S[0], T0 = -S[3], EA = p.E * p.A, GJ = p.G * p.J;
  return { el, u, S, pxy, pxz, N0, T0, qx: q[0], axial, EA, GJ, breaks: Array.from(new Set([0, L, ...pts.map((t) => t.a * L)])).sort((a, b) => a - b) };
}

// [N, Vy, Vz, T, My, Mz, ux, uy, uz, rx, ry, rz] at x (m); a point load at x is included (x >= a)
function evalAt(c, x) {
  let N = c.N0 - c.qx * x, ux = c.u[0] + (c.N0 * x - c.qx * x * x / 2) / c.EA;
  for (const t of c.axial) if (x >= t.a) { N -= t.P; ux -= t.P * (x - t.a) / c.EA; }
  const a = planeEval(c.pxy, x), b = planeEval(c.pxz, x);
  return [N, a.V, b.V, c.T0, -b.M, a.M, ux, a.v, b.v, c.u[3] + c.T0 * x / c.GJ, -b.phi, a.phi];
}

export function frameStationValues(el, ul, load, fracs) {
  const c = prepare(el, ul, load), names = ['N', 'Vy', 'Vz', 'T', 'My', 'Mz', 'ux', 'uy', 'uz', 'rx', 'ry', 'rz'], out = { x: new Float64Array(fracs.length) };
  for (const n of names) out[n] = new Float64Array(fracs.length);
  for (let i = 0; i < fracs.length; i++) {
    const x = fracs[i] * el.L, v = evalAt(c, x); out.x[i] = x;
    for (let k = 0; k < 12; k++) out[names[k]][i] = v[k];
  }
  return out;
}

export function frameResults(el, ul, load, k) {
  const c = prepare(el, ul, load), L = el.L, p = el.props, names = ['N', 'Vy', 'Vz', 'T', 'My', 'Mz'];
  const fr = []; for (let i = 0; i < k; i++) fr.push(k > 1 ? i / (k - 1) : 0);
  const stations = frameStationValues(el, ul, load, fr);
  // candidate points for the extremes: ends, both sides of each point load, zeros of the shear in each segment, the stations
  const eps = 1e-9 * L, cand = [...fr.map((f) => f * L)];
  for (const b of c.breaks) { cand.push(b); if (b - eps > 0) cand.push(b - eps); if (b + eps < L) cand.push(b + eps); }
  for (let s = 0; s + 1 < c.breaks.length; s++) {
    const x0 = c.breaks[s], x1 = c.breaks[s + 1];
    for (const [pp, sgn] of [[c.pxy, 1], [c.pxz, 1]]) {
      if (pp.q !== 0) { const V = planeEval(pp, x0).V, xr = x0 + V / pp.q; if (xr > x0 && xr < x1) cand.push(xr); }
    }
  }
  const ext = {}; for (const n of names) ext[n] = { min: Infinity, xMin: 0, max: -Infinity, xMax: 0 };
  let sigma = { max: 0, x: 0 }, tau = { max: 0, x: 0 };
  for (const x of cand) {
    const v = evalAt(c, x);
    for (let i = 0; i < 6; i++) { const e = ext[names[i]]; if (v[i] < e.min) { e.min = v[i]; e.xMin = x; } if (v[i] > e.max) { e.max = v[i]; e.xMax = x; } }
    if (p.Wy && p.Wz) { const s = Math.abs(v[0]) / p.A + Math.abs(v[4]) / p.Wy + Math.abs(v[5]) / p.Wz; if (s > sigma.max) sigma = { max: s, x }; }
    const t = 1.5 * Math.hypot(v[1], v[2]) / p.A; if (t > tau.max) tau = { max: t, x };
  }
  const e0 = evalAt(c, 0), e1 = evalAt(c, L);
  const pick = (v) => ({ N: v[0], Vy: v[1], Vz: v[2], T: v[3], My: v[4], Mz: v[5] });
  // the value just before a point load at the very end is not wanted: the end of the member carries the load as a nodal force
  return { stations, ends: { i: pick(e0), j: pick(e1) }, S: c.S, u: c.u, extremes: ext, sigma: p.Wy && p.Wz ? sigma : null, tau };
}

export function blockRotate(K, R, nb) {
  const n = nb * 3, out = new Float64Array(n * n), tmp = new Float64Array(9);
  for (let I = 0; I < nb; I++) for (let J = 0; J < nb; J++) {
    for (let i = 0; i < 3; i++) for (let b = 0; b < 3; b++) {          // tmp = M R
      let s = 0; for (let j = 0; j < 3; j++) s += K[(3 * I + i) * n + 3 * J + j] * R[j * 3 + b];
      tmp[i * 3 + b] = s;
    }
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {          // R^T tmp
      let s = 0; for (let i = 0; i < 3; i++) s += R[i * 3 + a] * tmp[i * 3 + b];
      out[(3 * I + a) * n + 3 * J + b] = s;
    }
  }
  return out;
}

export function rotateVec(v, R, nb, toLocal) {
  const out = new Float64Array(nb * 3);
  for (let b = 0; b < nb; b++) for (let i = 0; i < 3; i++) {
    let s = 0;
    for (let j = 0; j < 3; j++) s += (toLocal ? R[i * 3 + j] : R[j * 3 + i]) * v[b * 3 + j];
    out[b * 3 + i] = s;
  }
  return out;
}
