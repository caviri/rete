// 4-node flat shell quad for the FEA kernel. Pure ESM, no imports, no DOM. SI units (N, m, Pa).
//
// ELEMENT   4 nodes, 6 DOF per node, global order [ux uy uz rx ry rz]; 24x24 stiffness. Isotropic material (E, nu), thickness t.
//           Nodes counter-clockwise seen from the side the normal points to (right hand rule). Warped quads are flattened (the mean plane).
// LOCAL AXES shellAxes(p4): n = (p3 - p1) x (p4 - p2) normalised. If |n.Z| >= 0.7071 (floor, roof, slab): ex = global X projected on the plane,
//           ey = n x ex. For a horizontal plate listed counter-clockwise seen from +Z: ex = X, ey = Y, n = +Z. Otherwise (wall): ey = global Z
//           projected on the plane (up the wall), ex = ey x n (horizontal). R (9, row major) has rows ex, ey, n: u_local = R u_global.
// FORMULATION
//   bending    Reissner-Mindlin plate, MITC4 assumed transverse shear (Bathe-Dvorkin tying points), shear correction 5/6, 2x2 Gauss.
//              Kinematics: u = z ry, v = -z rx, so kappa_xx = d(ry)/dx, kappa_yy = -d(rx)/dy, kappa_xy = d(ry)/dy - d(rx)/dx,
//              gamma_xz = dw/dx + ry, gamma_yz = dw/dy - rx.
//   membrane   plane stress Q4 with Taylor incompatible modes (Wilson-Taylor Q6, patch test corrected with the centre Jacobian), condensed.
//   drilling   the rotation rz is tied to the in-plane rotation w = (dv/dx - du/dy)/2 of the membrane by a penalty
//              (DRILL_FACTOR = 1e-3) * G t * integral (rz - w)^2 dA. It does not stiffen a state in which rz follows the membrane, so
//              patch tests are unchanged; it gives rz a small, nonsingular stiffness.
// SIGN CONVENTION (local axes, per unit length of section)
//   mx = integral sigma_xx z dz, my = integral sigma_yy z dz, mxy = integral tau_xy z dz (z along n): positive mx = tension on the +n face.
//   For a horizontal plate with n = +Z that means tension on the top face; a plate sagging under gravity has mx, my < 0 at midspan.
//   qx = integral tau_xz dz, qy = integral tau_yz dz (force along +n on a face whose outward normal is +x, +y):  dqx/dx + dqy/dy = -p_n.
//   nx, ny, nxy = membrane forces (tension positive), N/m.   Surface stress at z = +-t/2 (n = +z side is 'top'): sigma_top = n/t + 6 m/t^2, sigma_bottom = n/t - 6 m/t^2.
//   Principal moments m1 >= m2 and the angle of m1 from local x (radians).
// LOADS     areal force per unit element area in local components (shellLoadVector), or built by fem.js from global/projected/normal kinds.
// RECOVERY  shellRecover(el, ul24, pts) gives 8 values [mx my mxy qx qy nx ny nxy] at each (xi, eta) in pts; CENTRE = [0,0], NODES = corners.
//
// API
//   shellAxes(p4) -> {R, ex, ey, n, centre}
//   shellElement(p4, {E, nu, t}) -> el {R, xy (8 local coords), area, K (24x24 local), props, G (condensation matrix)}
//   shellLoadVector(el, pLocal[3]) -> Float64Array(24) consistent nodal loads (local components) for a uniform areal load
//   shellRecover(el, ul24, pts) -> Float64Array(8 * pts.length)
//   shellDerived(v8, t) -> {m1, m2, angle, sigTop:[x,y,xy], sigBot, vmTop, vmBot}
//   shellInterpolate(vals4, xi, eta) -> bilinear value in the element (xi, eta in [-1, 1], nodes at (-1,-1) (1,-1) (1,1) (-1,1))
//   SHELL_FIELDS, SHELL_CENTRE, SHELL_NODES, DRILL_FACTOR
export const DRILL_FACTOR = 1e-3;
export const SHELL_FIELDS = ['mx', 'my', 'mxy', 'qx', 'qy', 'nx', 'ny', 'nxy'];
export const SHELL_CENTRE = [0, 0];
export const SHELL_NODES = [-1, -1, 1, -1, 1, 1, -1, 1];
const XI = [-1, 1, 1, -1], ETA = [-1, -1, 1, 1], KAPPA_S = 5 / 6, GP = 1 / Math.sqrt(3);

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function unit(a) { const l = Math.hypot(a[0], a[1], a[2]); if (!(l > 0)) throw new Error('degenerate shell element'); return [a[0] / l, a[1] / l, a[2] / l]; }

export function shellAxes(p) {
  const P = [0, 1, 2, 3].map((i) => [p[3 * i], p[3 * i + 1], p[3 * i + 2]]);
  const n = unit(cross(sub(P[2], P[0]), sub(P[3], P[1])));
  const proj = (v) => { const d = v[0] * n[0] + v[1] * n[1] + v[2] * n[2]; return unit([v[0] - d * n[0], v[1] - d * n[1], v[2] - d * n[2]]); };
  let ex, ey;
  if (Math.abs(n[2]) >= 0.7071) { ex = proj([1, 0, 0]); ey = cross(n, ex); }
  else { ey = proj([0, 0, 1]); ex = cross(ey, n); }
  const centre = [0, 1, 2].map((k) => (P[0][k] + P[1][k] + P[2][k] + P[3][k]) / 4);
  return { R: [ex[0], ex[1], ex[2], ey[0], ey[1], ey[2], n[0], n[1], n[2]], ex, ey, n, centre, P };
}

function geom(xy, xi, eta) {
  const dxi = [], deta = [], N = [];
  for (let i = 0; i < 4; i++) {
    N.push((1 + XI[i] * xi) * (1 + ETA[i] * eta) / 4);
    dxi.push(XI[i] * (1 + ETA[i] * eta) / 4); deta.push(ETA[i] * (1 + XI[i] * xi) / 4);
  }
  let j11 = 0, j12 = 0, j21 = 0, j22 = 0;
  for (let i = 0; i < 4; i++) { j11 += dxi[i] * xy[2 * i]; j12 += dxi[i] * xy[2 * i + 1]; j21 += deta[i] * xy[2 * i]; j22 += deta[i] * xy[2 * i + 1]; }
  const det = j11 * j22 - j12 * j21;
  if (!(det > 0)) throw new Error('shell element is inverted, twisted or has zero area (nodes must be counter-clockwise about the normal)');
  const dx = [], dy = [];
  for (let i = 0; i < 4; i++) { dx.push((j22 * dxi[i] - j12 * deta[i]) / det); dy.push((-j21 * dxi[i] + j11 * deta[i]) / det); }
  return { N, dxi, deta, dx, dy, det, j11, j12, j21, j22, xi, eta };
}

function solveDense(A, n, B, m) {
  const a = Float64Array.from(A), b = Float64Array.from(B);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r * n + c]) > Math.abs(a[p * n + c])) p = r;
    if (p !== c) { for (let k = 0; k < n; k++) { const t = a[c * n + k]; a[c * n + k] = a[p * n + k]; a[p * n + k] = t; } for (let k = 0; k < m; k++) { const t = b[c * m + k]; b[c * m + k] = b[p * m + k]; b[p * m + k] = t; } }
    for (let r = c + 1; r < n; r++) {
      const f = a[r * n + c] / a[c * n + c];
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

// membrane B (3 x 8) for the compatible part and (3 x 4) for the incompatible modes
function membraneB(g, g0) {
  const Bc = new Float64Array(24), Bi = new Float64Array(12);
  for (let i = 0; i < 4; i++) {
    Bc[2 * i] = g.dx[i]; Bc[8 + 2 * i + 1] = g.dy[i]; Bc[16 + 2 * i] = g.dy[i]; Bc[16 + 2 * i + 1] = g.dx[i];
  }
  const sc = g0.det / g.det, d0 = g0.det;
  const modes = [[-2 * g.xi, 0], [0, -2 * g.eta]];
  for (let m = 0; m < 2; m++) {
    const gx = (g0.j22 * modes[m][0] - g0.j12 * modes[m][1]) / d0 * sc, gy = (-g0.j21 * modes[m][0] + g0.j11 * modes[m][1]) / d0 * sc;
    Bi[2 * m] = gx; Bi[4 + 2 * m + 1] = gy; Bi[8 + 2 * m] = gy; Bi[8 + 2 * m + 1] = gx;
  }
  return { Bc, Bi };
}

// MITC4 shear rows (2 x 12 on [w, rx, ry] per node) at (xi, eta)
function shearB(xy, g) {
  const row = (xi, eta, comp) => {      // covariant shear along xi (comp 0) or eta (comp 1) at a tying point
    const q = geom(xy, xi, eta), r = new Float64Array(12);
    let xd = 0, yd = 0;
    for (let i = 0; i < 4; i++) { const d = comp === 0 ? q.dxi[i] : q.deta[i]; xd += d * xy[2 * i]; yd += d * xy[2 * i + 1]; }
    for (let i = 0; i < 4; i++) { r[3 * i] = comp === 0 ? q.dxi[i] : q.deta[i]; r[3 * i + 1] = -yd * q.N[i]; r[3 * i + 2] = xd * q.N[i]; }
    return r;
  };
  const A = row(0, 1, 0), C = row(0, -1, 0), D = row(1, 0, 1), B = row(-1, 0, 1);
  const gxi = new Float64Array(12), geta = new Float64Array(12);
  for (let k = 0; k < 12; k++) { gxi[k] = 0.5 * (1 + g.eta) * A[k] + 0.5 * (1 - g.eta) * C[k]; geta[k] = 0.5 * (1 + g.xi) * D[k] + 0.5 * (1 - g.xi) * B[k]; }
  const Bs = new Float64Array(24), id = 1 / g.det;
  // [gxz; gyz] = J^-1 [gxi; geta], J = [[j11 j12],[j21 j22]]
  for (let k = 0; k < 12; k++) { Bs[k] = (g.j22 * gxi[k] - g.j12 * geta[k]) * id; Bs[12 + k] = (-g.j21 * gxi[k] + g.j11 * geta[k]) * id; }
  return Bs;
}

function bendingB(g) {
  const Bb = new Float64Array(36);
  for (let i = 0; i < 4; i++) { Bb[3 * i + 2] = g.dx[i]; Bb[12 + 3 * i + 1] = -g.dy[i]; Bb[24 + 3 * i + 1] = -g.dx[i]; Bb[24 + 3 * i + 2] = g.dy[i]; }
  return Bb;
}

const bmap = (i) => [6 * Math.floor(i / 3) + 2 + (i % 3)];   // bending local index (w, rx, ry per node) -> element DOF
const mmap = (i) => 6 * (i >> 1) + (i & 1);                    // membrane local index (u, v per node) -> element DOF

export function shellElement(p4, props) {
  const ax = shellAxes(p4), R = ax.R, xy = new Float64Array(8);
  for (let i = 0; i < 4; i++) {
    const d = [p4[3 * i] - ax.centre[0], p4[3 * i + 1] - ax.centre[1], p4[3 * i + 2] - ax.centre[2]];
    xy[2 * i] = R[0] * d[0] + R[1] * d[1] + R[2] * d[2]; xy[2 * i + 1] = R[3] * d[0] + R[4] * d[1] + R[5] * d[2];
  }
  const { E, nu, t } = props, K = new Float64Array(576), G0 = E / (2 * (1 + nu));
  const c = E / (1 - nu * nu), Dm = [c, c * nu, 0, c * nu, c, 0, 0, 0, c * (1 - nu) / 2];
  const dB = E * t * t * t / (12 * (1 - nu * nu)), Db = [dB, dB * nu, 0, dB * nu, dB, 0, 0, 0, dB * (1 - nu) / 2], Cs = KAPPA_S * G0 * t;
  const g0 = geom(xy, 0, 0);
  const Kuu = new Float64Array(64), Kua = new Float64Array(32), Kaa = new Float64Array(16);
  let area = 0;
  for (const xi of [-GP, GP]) for (const eta of [-GP, GP]) {
    const g = geom(xy, xi, eta), w = g.det; area += w;
    const { Bc, Bi } = membraneB(g, g0);
    // D B
    const DBc = new Float64Array(24), DBi = new Float64Array(12);
    for (let r = 0; r < 3; r++) for (let k = 0; k < 8; k++) { let s = 0; for (let q = 0; q < 3; q++) s += Dm[r * 3 + q] * Bc[q * 8 + k]; DBc[r * 8 + k] = s * t; }
    for (let r = 0; r < 3; r++) for (let k = 0; k < 4; k++) { let s = 0; for (let q = 0; q < 3; q++) s += Dm[r * 3 + q] * Bi[q * 4 + k]; DBi[r * 4 + k] = s * t; }
    for (let a = 0; a < 8; a++) {
      for (let b = 0; b < 8; b++) { let s = 0; for (let r = 0; r < 3; r++) s += Bc[r * 8 + a] * DBc[r * 8 + b]; Kuu[a * 8 + b] += s * w; }
      for (let b = 0; b < 4; b++) { let s = 0; for (let r = 0; r < 3; r++) s += Bc[r * 8 + a] * DBi[r * 4 + b]; Kua[a * 4 + b] += s * w; }
    }
    for (let a = 0; a < 4; a++) for (let b = 0; b < 4; b++) { let s = 0; for (let r = 0; r < 3; r++) s += Bi[r * 4 + a] * DBi[r * 4 + b]; Kaa[a * 4 + b] += s * w; }
    // bending
    const Bb = bendingB(g), Bs = shearB(xy, g);
    for (let a = 0; a < 12; a++) for (let b = 0; b < 12; b++) {
      let s = 0;
      for (let r = 0; r < 3; r++) for (let q = 0; q < 3; q++) s += Bb[r * 12 + a] * Db[r * 3 + q] * Bb[q * 12 + b];
      s += Cs * (Bs[a] * Bs[b] + Bs[12 + a] * Bs[12 + b]);
      K[bmap(a)[0] * 24 + bmap(b)[0]] += s * w;
    }
    // drilling penalty on (rz - omega)
    const r24 = new Float64Array(24);
    for (let i = 0; i < 4; i++) { r24[6 * i] = 0.5 * g.dy[i]; r24[6 * i + 1] = -0.5 * g.dx[i]; r24[6 * i + 5] = g.N[i]; }
    const kd = DRILL_FACTOR * G0 * t * w;
    for (let a = 0; a < 24; a++) { if (r24[a] === 0) continue; for (let b = 0; b < 24; b++) K[a * 24 + b] += kd * r24[a] * r24[b]; }
  }
  // condense the incompatible modes: Kuu - Kua Kaa^-1 Kau;  G = Kaa^-1 Kau (4 x 8), alpha = -G u
  const Kau = new Float64Array(32); for (let a = 0; a < 8; a++) for (let b = 0; b < 4; b++) Kau[b * 8 + a] = Kua[a * 4 + b];
  const G = solveDense(Kaa, 4, Kau, 8);
  for (let a = 0; a < 8; a++) for (let b = 0; b < 8; b++) {
    let s = Kuu[a * 8 + b]; for (let q = 0; q < 4; q++) s -= Kua[a * 4 + q] * G[q * 8 + b];
    K[mmap(a) * 24 + mmap(b)] += s;
  }
  return { R, xy, area, K, G, props: { E, nu, t }, centre: ax.centre, g0, normal: ax.n };
}

export function shellLoadVector(el, p) {
  const F = new Float64Array(24);
  for (const xi of [-GP, GP]) for (const eta of [-GP, GP]) {
    const g = geom(el.xy, xi, eta);
    for (let i = 0; i < 4; i++) for (let c = 0; c < 3; c++) F[6 * i + c] += g.N[i] * g.det * p[c];
  }
  return F;
}

export function shellRecover(el, ul, pts) {
  const { E, nu, t } = el.props, G0 = E / (2 * (1 + nu)), out = new Float64Array(8 * (pts.length / 2));
  const c = E / (1 - nu * nu), dB = E * t * t * t / (12 * (1 - nu * nu));
  const um = new Float64Array(8), ub = new Float64Array(12);
  for (let i = 0; i < 4; i++) { um[2 * i] = ul[6 * i]; um[2 * i + 1] = ul[6 * i + 1]; ub[3 * i] = ul[6 * i + 2]; ub[3 * i + 1] = ul[6 * i + 3]; ub[3 * i + 2] = ul[6 * i + 4]; }
  const alpha = new Float64Array(4);
  for (let q = 0; q < 4; q++) { let s = 0; for (let k = 0; k < 8; k++) s -= el.G[q * 8 + k] * um[k]; alpha[q] = s; }
  for (let p = 0; p < pts.length / 2; p++) {
    const g = geom(el.xy, pts[2 * p], pts[2 * p + 1]), { Bc, Bi } = membraneB(g, el.g0), Bb = bendingB(g), Bs = shearB(el.xy, g);
    const eps = [0, 0, 0], kap = [0, 0, 0];
    for (let r = 0; r < 3; r++) {
      for (let k = 0; k < 8; k++) eps[r] += Bc[r * 8 + k] * um[k];
      for (let k = 0; k < 4; k++) eps[r] += Bi[r * 4 + k] * alpha[k];
      for (let k = 0; k < 12; k++) kap[r] += Bb[r * 12 + k] * ub[k];
    }
    let gx = 0, gy = 0; for (let k = 0; k < 12; k++) { gx += Bs[k] * ub[k]; gy += Bs[12 + k] * ub[k]; }
    const o = 8 * p;
    out[o] = dB * (kap[0] + nu * kap[1]); out[o + 1] = dB * (nu * kap[0] + kap[1]); out[o + 2] = dB * (1 - nu) / 2 * kap[2];
    out[o + 3] = KAPPA_S * G0 * t * gx; out[o + 4] = KAPPA_S * G0 * t * gy;
    out[o + 5] = t * c * (eps[0] + nu * eps[1]); out[o + 6] = t * c * (nu * eps[0] + eps[1]); out[o + 7] = t * c * (1 - nu) / 2 * eps[2];
  }
  return out;
}

export function shellDerived(v, t) {
  const mx = v[0], my = v[1], mxy = v[2], r = Math.hypot((mx - my) / 2, mxy), mean = (mx + my) / 2;
  const top = [v[5] / t + 6 * v[0] / (t * t), v[6] / t + 6 * v[1] / (t * t), v[7] / t + 6 * v[2] / (t * t)];
  const bot = [v[5] / t - 6 * v[0] / (t * t), v[6] / t - 6 * v[1] / (t * t), v[7] / t - 6 * v[2] / (t * t)];
  const vm = (s) => Math.sqrt(s[0] * s[0] - s[0] * s[1] + s[1] * s[1] + 3 * s[2] * s[2]);
  return { m1: mean + r, m2: mean - r, angle: 0.5 * Math.atan2(2 * mxy, mx - my), sigTop: top, sigBot: bot, vmTop: vm(top), vmBot: vm(bot) };
}

export function shellInterpolate(vals, xi, eta) {
  let s = 0;
  for (let i = 0; i < 4; i++) s += vals[i] * (1 + XI[i] * xi) * (1 + ETA[i] * eta) / 4;
  return s;
}
