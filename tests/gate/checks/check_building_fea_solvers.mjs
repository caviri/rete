// FEA kernel of the FZK-Haus page (docs/building/fea/), no browser, no network: frames, shells, springs, the sparse solver, the 2D heat solver
// and the worker protocol, each against a closed form or an independent solution computed in this file. Prints a table (name, computed, exact,
// relative error, tolerance, pass) and a final JSON verdict line, exit code 0 on PASS. Node 18 safe.
// Usage: node check_building_fea_solvers.mjs        (the performance cases take a minute or two; FEA_SKIP_FINE=1 skips the 0.125 m one)
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Worker as NodeWorker } from "node:worker_threads";
import { solve, frameStationsOf, frameDeformed, shellNodalAverage } from "../../../docs/building/fea/fem.js";
import { frameElement, rectSection, blockRotate } from "../../../docs/building/fea/frame3d.js";
import { shellElement } from "../../../docs/building/fea/shell.js";
import { SymBuilder, factor, pcg, mulSym, residualNorm } from "../../../docs/building/fea/sparse.js";
import { solveSteady, createTransient, stepTransient } from "../../../docs/building/fea/heat2d.js";
import { createFeaClient } from "../../../docs/building/fea/client.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FEA = join(HERE, "..", "..", "..", "docs", "building", "fea");
const rows = [], fails = [], notes = {};
const fmt = (v) => (typeof v === "number" ? (v === 0 ? "0" : Math.abs(v) < 1e-3 || Math.abs(v) >= 1e6 ? v.toExponential(5) : v.toPrecision(7)) : String(v));
// relative error |c - e| / max(|e|, scale); `scale` is for values that are zero in theory
function check(name, c, e, tol, scale = 0) {
  const err = Math.abs(c - e) / Math.max(Math.abs(e), scale, 1e-300);
  const pass = Number.isFinite(err) && err <= tol;
  rows.push({ name, c, e, err, tol, pass });
  if (!pass) fails.push(`${name}: computed ${fmt(c)} exact ${fmt(e)} error ${err.toExponential(2)} > ${tol}`);
  return err;
}
function checkBool(name, ok, info = "") { rows.push({ name, c: info, e: "", err: "", tol: "", pass: !!ok }); if (!ok) fails.push(`${name} ${info}`); }
const solved = [];   // every solved result, for the equilibrium/energy/residual sweep
function run(model, opts) { const r = solve(model, opts); solved.push({ r, name: model.__name || `${model.nodes.length / 3} nodes, ${(model.frames || []).length} frames, ${(model.shells || []).length} shells, case ${model.loadCases[0].id}` }); return r; }

const E = 30e9, NU = 0.2, G = E / (2 * (1 + NU));
const ALL = [1, 1, 1, 1, 1, 1];

// ---------------------------------------------------------------------------------------------------------------------------------------
// FRAMES
// ---------------------------------------------------------------------------------------------------------------------------------------
function frameProps(sec, extra = {}) { return { E, G, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, Asy: 0, Asz: 0, b: sec.b, h: sec.h, zAxis: null, releases: null, rho: 0, ...extra }; }
// a chain of nodes (flat array of xyz) with one frame per segment
function chain(pts, props, tagPrefix = "m") {
  const n = pts.length / 3, nodes = Float64Array.from(pts), frames = [];
  for (let i = 0; i < n - 1; i++) frames.push({ id: i, n1: i, n2: i + 1, tag: tagPrefix + i, ...props });
  return { nodes, frames, shells: [], springs: [], supports: [], loadCases: [], combinations: [] };
}
const sup = (node, dofs) => ({ node, dofs });

(function frames() {
  const sec = rectSection(0.2, 0.4), L = 4, EIz = E * sec.Iz, EIy = E * sec.Iy, P = 1000, q = 500;
  // cantilever along X, bending about z (load along Y), end load
  let m = chain([0, 0, 0, L, 0, 0], frameProps(sec));
  m.supports = [sup(0, ALL)]; m.loadCases = [{ id: "P", nodal: [{ node: 1, f: [0, P, 0, 0, 0, 0] }] }, { id: "q", frame: [{ el: 0, kind: "global", q: [0, q, 0] }] }];
  m.__name = "cantilever"; let r = run(m);
  let c = r.cases[0], t = 1e-9;
  check("frame cantilever end load: tip deflection", c.u[7], P * L ** 3 / (3 * EIz), t);
  check("frame cantilever end load: tip rotation", c.u[11], P * L * L / (2 * EIz), t);
  check("frame cantilever end load: root moment (reaction Mz)", c.reactions[5], -P * L, t);
  check("frame cantilever end load: reaction Fy", c.reactions[1], -P, t);
  check("frame cantilever end load: internal Mz at root (ends.i)", c.frames.ends[5], P * L, t);
  c = r.cases[1];
  check("frame cantilever uniform load: tip deflection", c.u[7], q * L ** 4 / (8 * EIz), t);
  check("frame cantilever uniform load: tip rotation", c.u[11], q * L ** 3 / (6 * EIz), t);
  check("frame cantilever uniform load: root moment", c.reactions[5], -q * L * L / 2, t);
  check("frame cantilever uniform load: reaction Fy", c.reactions[1], -q * L, t);
  check("frame cantilever uniform load: max Mz from extremes", c.frames.ext[5 * 4 + 2], q * L * L / 2, t);
  // load in z: bending about y (uses Iy), sign of My
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, ALL)]; m.loadCases = [{ id: "Pz", nodal: [{ node: 1, f: [0, 0, P, 0, 0, 0] }] }];
  r = run(m); c = r.cases[0];
  check("frame cantilever load in z: tip deflection (Iy)", c.u[8], P * L ** 3 / (3 * EIy), t);
  check("frame cantilever load in z: tip rotation ry (negative)", c.u[10], -P * L * L / (2 * EIy), t);
  check("frame cantilever load in z: internal My at root = -P L", c.frames.ends[4], -P * L, t);
  check("frame cantilever load in z: internal Vz = +P", c.frames.ends[2], P, t);

  // inclined member in 3D, section rotated, biaxial bending: local components from an independent Gram-Schmidt
  const p2 = [3, 2, 4], zr = [0.3, 0.2, 1], Li = Math.hypot(...p2);
  m = chain([0, 0, 0, ...p2], frameProps(sec, { zAxis: zr })); m.supports = [sup(0, ALL)];
  const F = [300, -500, 800]; m.loadCases = [{ id: "F", nodal: [{ node: 1, f: [...F, 0, 0, 0] }] }];
  r = run(m); c = r.cases[0];
  const ex = p2.map((v) => v / Li), d1 = zr[0] * ex[0] + zr[1] * ex[1] + zr[2] * ex[2], ez0 = zr.map((v, i) => v - d1 * ex[i]), nz = Math.hypot(...ez0), ez = ez0.map((v) => v / nz);
  const ey = [ez[1] * ex[2] - ez[2] * ex[1], ez[2] * ex[0] - ez[0] * ex[2], ez[0] * ex[1] - ez[1] * ex[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const Fx = dot(F, ex), Fy = dot(F, ey), Fz = dot(F, ez);
  const uloc = [Fx * Li / (E * sec.A), Fy * Li ** 3 / (3 * EIz), Fz * Li ** 3 / (3 * EIy)], ug = [c.u[6], c.u[7], c.u[8]];
  const uexp = [0, 1, 2].map((k) => uloc[0] * ex[k] + uloc[1] * ey[k] + uloc[2] * ez[k]);
  const un = Math.hypot(...uexp);
  check("frame inclined biaxial: tip displacement (norm)", Math.hypot(...ug), un, 1e-9);
  for (let k = 0; k < 3; k++) check("frame inclined biaxial: tip displacement " + "xyz"[k], ug[k], uexp[k], 1e-9, un * 1e-3);
  check("frame inclined biaxial: root moment My (local)", c.frames.ends[4], -Fz * Li, 1e-9);
  check("frame inclined biaxial: root moment Mz (local)", c.frames.ends[5], Fy * Li, 1e-9);
  const st = frameStationsOf(m, c, 0, 3), sig = Math.abs(Fx) / sec.A + Math.abs(Fz * Li) / sec.Wy + Math.abs(Fy * Li) / sec.Wz;
  check("frame inclined biaxial: sigma_max = |N|/A + |My|/Wy + |Mz|/Wz", st.sigma.max, sig, 1e-9);
  check("frame inclined biaxial: tau_max = 1.5 V/A", st.tau.max, 1.5 * Math.hypot(Fy, Fz) / sec.A, 1e-9);
  const dfm = frameDeformed(m, c, 0, 5, 1);
  check("frameDeformed: tip equals node 2 + displacement", dfm[12], p2[0] + c.u[6], 1e-12);

  // Timoshenko cantilever, shear area 5/6 A
  const ts = { Asy: 5 / 6 * sec.A, Asz: 5 / 6 * sec.A };
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec, ts)); m.supports = [sup(0, ALL)];
  m.loadCases = [{ id: "P", nodal: [{ node: 1, f: [0, P, 0, 0, 0, 0] }] }, { id: "q", frame: [{ el: 0, kind: "global", q: [0, q, 0] }] }];
  r = run(m);
  check("Timoshenko cantilever end load: tip deflection with shear term", r.cases[0].u[7], P * L ** 3 / (3 * EIz) + P * L / (G * ts.Asy), t);
  check("Timoshenko cantilever end load: tip rotation (no shear term)", r.cases[0].u[11], P * L * L / (2 * EIz), t);
  check("Timoshenko cantilever uniform load: tip deflection with shear term", r.cases[1].u[7], q * L ** 4 / (8 * EIz) + q * L * L / (2 * G * ts.Asy), t);
  const sti = frameStationsOf(m, r.cases[1], 0, 5), xm = L / 2;
  check("Timoshenko cantilever uniform load: station deflection at L/2 (exact, from the span load)", sti.stations.uy[2], q * (xm * xm * (6 * L * L - 4 * L * xm + xm * xm)) / (24 * EIz) + q * (L * xm - xm * xm / 2) / (G * ts.Asy), 1e-9);

  // simply supported beam, uniform load in -Z, ONE element, midspan from the station recovery
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, [1, 1, 1, 1, 0, 0]), sup(1, [0, 1, 1, 0, 0, 0])];
  m.loadCases = [{ id: "q", frame: [{ el: 0, kind: "global", q: [0, 0, -q] }] }]; r = run(m); c = r.cases[0];
  const ss = frameStationsOf(m, c, 0, 3);
  check("simply supported, 1 element: midspan deflection 5qL^4/(384EI) from stations", ss.stations.uz[1], -5 * q * L ** 4 / (384 * EIy), 1e-9);
  check("simply supported, 1 element: midspan |My| = qL^2/8 from stations", Math.abs(ss.stations.My[1]), q * L * L / 8, 1e-9);
  check("simply supported, 1 element: extreme My at L/2", ss.extremes.My.xMin, L / 2, 1e-9);
  check("simply supported, 1 element: extreme My = -qL^2/8 (sagging is negative My)", ss.extremes.My.min, -q * L * L / 8, 1e-9);
  check("simply supported, 1 element: reaction qL/2", c.reactions[2], q * L / 2, 1e-9);
  check("simply supported, 1 element: shear at end Vz = -qL/2 (downward load)", ss.ends.i.Vz, -q * L / 2, 1e-9);
  // fixed-fixed
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, ALL), sup(1, ALL)];
  m.loadCases = [{ id: "q", frame: [{ el: 0, kind: "global", q: [0, 0, -q] }] }]; r = run(m); c = r.cases[0];
  const ff = frameStationsOf(m, c, 0, 3);
  check("fixed-fixed uniform: end moment qL^2/12", Math.abs(c.reactions[4]), q * L * L / 12, 1e-9);
  check("fixed-fixed uniform: midspan moment qL^2/24", Math.abs(ff.stations.My[1]), q * L * L / 24, 1e-9);
  check("fixed-fixed uniform: midspan deflection qL^4/(384EI)", ff.stations.uz[1], -q * L ** 4 / (384 * EIy), 1e-9);
  // fixed-fixed with a point load at a = 0.3 L
  const a = 0.3 * L, b = L - a;
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, ALL), sup(1, ALL)];
  m.loadCases = [{ id: "P", framePoint: [{ el: 0, a: 0.3, f: [0, 0, -P] }] }]; r = run(m); c = r.cases[0];
  check("fixed-fixed point load: moment at the near end P a b^2/L^2", Math.abs(c.reactions[4]), P * a * b * b / (L * L), 1e-9);
  check("fixed-fixed point load: moment at the far end P a^2 b/L^2", Math.abs(c.reactions[6 + 4]), P * a * a * b / (L * L), 1e-9);
  check("fixed-fixed point load: reaction at the near end P b^2 (3a+b)/L^3", c.reactions[2], P * b * b * (3 * a + b) / L ** 3, 1e-9);

  // propped cantilever (fixed, roller at the tip), uniform load: R = 3qL/8, M = qL^2/8
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, ALL), sup(1, [0, 1, 1, 0, 0, 0])];
  m.loadCases = [{ id: "q", frame: [{ el: 0, kind: "global", q: [0, 0, -q] }] }]; r = run(m); c = r.cases[0];
  check("propped cantilever: prop reaction 3qL/8", c.reactions[6 + 2], 3 * q * L / 8, 1e-9);
  check("propped cantilever: fixed moment qL^2/8", Math.abs(c.reactions[4]), q * L * L / 8, 1e-9);
  // hinge: fixed at A, hinge at B (end of AB), pin at C
  const aa = L;
  m = chain([0, 0, 0, aa, 0, 0, 2 * aa, 0, 0], frameProps(sec));
  m.frames[0].releases = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0];   // ry released at node 2 of element 0
  m.supports = [sup(0, ALL), sup(2, [1, 1, 1, 1, 0, 0])];
  m.loadCases = [{ id: "q", frame: [{ el: 0, kind: "global", q: [0, 0, -q] }, { el: 1, kind: "global", q: [0, 0, -q] }] }]; r = run(m); c = r.cases[0];
  check("hinge release: reaction at the pin q a / 2", c.reactions[6 + 2], q * aa / 2, 1e-9);
  check("hinge release: root shear 1.5 q a", c.reactions[2], 1.5 * q * aa, 1e-9);
  check("hinge release: root moment q a^2", Math.abs(c.reactions[4]), q * aa * aa, 1e-9);
  check("hinge release: deflection at the hinge 7 q a^4/(24 EI)", -c.u[6 + 2], 7 * q * aa ** 4 / (24 * EIy), 1e-9);
  check("hinge release: moment at the released end is zero", c.frames.ends[6 + 4], 0, 1e-9, q * aa * aa);
  // two-span continuous beam
  m = chain([0, 0, 0, L, 0, 0, 2 * L, 0, 0], frameProps(sec));
  m.supports = [sup(0, [1, 1, 1, 1, 0, 0]), sup(1, [0, 1, 1, 0, 0, 0]), sup(2, [0, 1, 1, 0, 0, 0])];
  m.loadCases = [{ id: "q", frame: [{ el: 0, kind: "global", q: [0, 0, -q] }, { el: 1, kind: "global", q: [0, 0, -q] }] }]; r = run(m); c = r.cases[0];
  check("two-span beam: middle support reaction 5qL/4", c.reactions[6 + 2], 5 * q * L / 4, 1e-9);
  check("two-span beam: end reaction 3qL/8", c.reactions[2], 3 * q * L / 8, 1e-9);
  check("two-span beam: support moment qL^2/8", Math.abs(c.frames.ends[6 + 4]), q * L * L / 8, 1e-9);
  // torsion and axial
  const T = 700, Nn = 90000;
  m = chain([0, 0, 0, L, 0, 0], frameProps(sec)); m.supports = [sup(0, ALL)];
  m.loadCases = [{ id: "T", nodal: [{ node: 1, f: [0, 0, 0, T, 0, 0] }] }, { id: "N", nodal: [{ node: 1, f: [Nn, 0, 0, 0, 0, 0] }] }, { id: "qx", frame: [{ el: 0, kind: "global", q: [q, 0, 0] }] }]; r = run(m);
  check("torsion: twist T L / (G J)", r.cases[0].u[9], T * L / (G * sec.J), 1e-9);
  check("torsion: root torque reaction", r.cases[0].reactions[3], -T, 1e-9);
  check("axial: extension N L / (E A)", r.cases[1].u[6], Nn * L / (E * sec.A), 1e-9);
  check("axial uniform load: extension q L^2 / (2 E A)", r.cases[2].u[6], q * L * L / (2 * E * sec.A), 1e-9);

  portal();
  // projected (snow) load on an inclined rafter
  const sn = 1000, Lr = 5, Lh = 4;
  m = chain([0, 0, 0, 4, 0, 3], frameProps(sec)); m.supports = [sup(0, [1, 1, 1, 1, 0, 0]), sup(1, [0, 1, 1, 0, 0, 0])];
  m.loadCases = [{ id: "s", frame: [{ el: 0, kind: "projected", q: [0, 0, -sn] }] }, { id: "g", frame: [{ el: 0, kind: "global", q: [0, 0, -sn] }] }]; r = run(m); c = r.cases[0];
  check("projected load: vertical reactions sum = s * horizontal length", c.reactions[2] + c.reactions[6 + 2], sn * Lh, 1e-9);
  check("projected load: reaction at the roller = s Lh / 2", c.reactions[6 + 2], sn * Lh / 2, 1e-9);
  check("projected load: horizontal reaction at the pin is zero", c.reactions[0], 0, 1e-9, sn * Lh);
  const sr = frameStationsOf(m, c, 0, 3);
  check("projected load: max |My| = s Lh^2 / 8", Math.max(Math.abs(sr.extremes.My.min), Math.abs(sr.extremes.My.max)), sn * Lh * Lh / 8, 1e-9);
  check("global load on the same rafter: reactions sum = s * member length", r.cases[1].reactions[2] + r.cases[1].reactions[6 + 2], sn * Lr, 1e-9);
})();

// ---- portal frame: two columns (fixed bases) and a beam, lateral load at the beam level and a uniform load on the beam ----
function portal() {
  const H = 3.5, Lb = 6, cs = rectSection(0.3, 0.4), bs = rectSection(0.3, 0.6), Hl = 20000, w = 12000;
  const nodes = Float64Array.from([0, 0, 0, 0, 0, H, Lb, 0, H, Lb, 0, 0]);
  const mk = (id, n1, n2, s) => ({ id, n1, n2, ...frameProps(s), tag: "p" + id });
  const m = { nodes, frames: [mk(0, 0, 1, cs), mk(1, 1, 2, bs), mk(2, 3, 2, cs)], shells: [], springs: [], supports: [sup(0, ALL), sup(3, ALL)], combinations: [{ id: "c", factors: { H: 1.5, w: 1.35 } }],
    loadCases: [{ id: "H", nodal: [{ node: 1, f: [Hl, 0, 0, 0, 0, 0] }] }, { id: "w", frame: [{ el: 1, kind: "global", q: [0, 0, -w] }] }] };
  m.__name = "portal";
  const r = run(m);
  // independent 2D matrix frame: dofs (u along X, w along Z, th counter-clockwise from X to Z), dense Gaussian elimination
  const members = [[0, 1, cs], [1, 2, bs], [3, 2, cs]], xz = (n) => [nodes[3 * n], nodes[3 * n + 2]];
  const solve2d = (fnode, wBeam) => {
    const nd = 12, K = new Float64Array(nd * nd), f = new Float64Array(nd);
    for (const [a, b, s] of members) {
      const [xa, za] = xz(a), [xb, zb] = xz(b), Lm = Math.hypot(xb - xa, zb - za), cx = (xb - xa) / Lm, sx = (zb - za) / Lm, EA = E * s.A, EI = E * s.Iy;
      const k = [[EA / Lm, 0, 0, -EA / Lm, 0, 0], [0, 12 * EI / Lm ** 3, 6 * EI / Lm ** 2, 0, -12 * EI / Lm ** 3, 6 * EI / Lm ** 2], [0, 6 * EI / Lm ** 2, 4 * EI / Lm, 0, -6 * EI / Lm ** 2, 2 * EI / Lm],
        [-EA / Lm, 0, 0, EA / Lm, 0, 0], [0, -12 * EI / Lm ** 3, -6 * EI / Lm ** 2, 0, 12 * EI / Lm ** 3, -6 * EI / Lm ** 2], [0, 6 * EI / Lm ** 2, 2 * EI / Lm, 0, -6 * EI / Lm ** 2, 4 * EI / Lm]];
      const Tm = [[cx, sx, 0, 0, 0, 0], [-sx, cx, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0], [0, 0, 0, cx, sx, 0], [0, 0, 0, -sx, cx, 0], [0, 0, 0, 0, 0, 1]];
      const idx = [3 * a, 3 * a + 1, 3 * a + 2, 3 * b, 3 * b + 1, 3 * b + 2];
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) { let s2 = 0; for (let p = 0; p < 6; p++) for (let q = 0; q < 6; q++) s2 += Tm[p][i] * k[p][q] * Tm[q][j]; K[idx[i] * nd + idx[j]] += s2; }
    }
    if (fnode) for (const [n, fx] of fnode) f[3 * n] += fx;
    if (wBeam) { const fl = [0, -wBeam * Lb / 2, -wBeam * Lb * Lb / 12, 0, -wBeam * Lb / 2, wBeam * Lb * Lb / 12], idx = [3, 4, 5, 6, 7, 8]; for (let i = 0; i < 6; i++) f[idx[i]] += fl[i]; }   // beam along X: local y = global Z
    const free = [3, 4, 5, 6, 7, 8], n = free.length, A = free.map((i) => free.map((j) => K[i * nd + j])), bb = free.map((i) => f[i]);
    for (let c = 0; c < n; c++) { let p = c; for (let r2 = c + 1; r2 < n; r2++) if (Math.abs(A[r2][c]) > Math.abs(A[p][c])) p = r2; [A[c], A[p]] = [A[p], A[c]]; [bb[c], bb[p]] = [bb[p], bb[c]]; for (let r2 = c + 1; r2 < n; r2++) { const fct = A[r2][c] / A[c][c]; for (let k2 = c; k2 < n; k2++) A[r2][k2] -= fct * A[c][k2]; bb[r2] -= fct * bb[c]; } }
    const x = new Array(n).fill(0); for (let c = n - 1; c >= 0; c--) { let s2 = bb[c]; for (let j = c + 1; j < n; j++) s2 -= A[c][j] * x[j]; x[c] = s2 / A[c][c]; }
    const u = new Float64Array(nd); free.forEach((d, i) => { u[d] = x[i]; });
    // support reactions = K u at the support dofs (the loads act on free nodes or, for the beam, as equivalent nodal loads)
    const R = new Float64Array(nd); for (let i = 0; i < nd; i++) { let s2 = 0; for (let j = 0; j < nd; j++) s2 += K[i * nd + j] * u[j]; R[i] = s2; }
    return { u, R };
  };
  const s1 = solve2d([[1, Hl]], 0), s2 = solve2d(null, w);
  for (const [lc, s, nameL] of [[0, s1, "lateral load"], [1, s2, "uniform beam load"]]) {
    const c = r.cases[lc];
    check(`portal ${nameL}: sway ux at beam level, node 2`, c.u[6 * 1], s.u[3], 1e-8, 1e-12);
    check(`portal ${nameL}: vertical uz at node 3`, c.u[6 * 2 + 2], s.u[6 + 1], 1e-8, 1e-9 * Math.abs(s.u[7]) + 1e-12);
    check(`portal ${nameL}: rotation of node 2 (ry = -theta)`, c.u[6 * 1 + 4], -s.u[5], 1e-8, 1e-12);
    check(`portal ${nameL}: base reaction Fx (left)`, c.reactions[0], s.R[0], 1e-8, 1e-6);
    check(`portal ${nameL}: base moment My (left, = -M of the 2D solution)`, c.reactions[4], -s.R[2], 1e-8, 1e-6);
    check(`portal ${nameL}: base reaction Fz (right)`, c.reactions[6 + 2], s.R[9 + 1], 1e-8, 1e-6);
  }
  // combination equals the weighted sum
  const cb = r.combos[0], a1 = r.cases[0], a2 = r.cases[1];
  let dmax = 0, umax = 0; for (let i = 0; i < cb.u.length; i++) { dmax = Math.max(dmax, Math.abs(cb.u[i] - (1.5 * a1.u[i] + 1.35 * a2.u[i]))); umax = Math.max(umax, Math.abs(cb.u[i])); }
  check("combination: u = 1.5 H + 1.35 w (max difference / max |u|)", dmax / umax, 0, 1e-12, 1);
  let rd = 0, rm = 0; for (let i = 0; i < cb.reactions.length; i++) { rd = Math.max(rd, Math.abs(cb.reactions[i] - (1.5 * a1.reactions[i] + 1.35 * a2.reactions[i]))); rm = Math.max(rm, Math.abs(cb.reactions[i])); }
  check("combination: reactions are the weighted sum", rd / rm, 0, 1e-12, 1);
  let ed = 0, em = 0; for (let i = 0; i < cb.frames.ends.length; i++) { ed = Math.max(ed, Math.abs(cb.frames.ends[i] - (1.5 * a1.frames.ends[i] + 1.35 * a2.frames.ends[i]))); em = Math.max(em, Math.abs(cb.frames.ends[i])); }
  check("combination: member end forces are the weighted sum", ed / em, 0, 1e-12, 1);
  checkBool("results carry the element tags", JSON.stringify(r.meta.tags.frames) === JSON.stringify(["p0", "p1", "p2"]), JSON.stringify(r.meta.tags.frames));
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// SHELLS
// ---------------------------------------------------------------------------------------------------------------------------------------
// rectangular mesh Nx x Ny over Lx x Ly in the local (x, y) plane, mapped by `map(x, y) -> [X, Y, Z]`
function plateMesh(Nx, Ny, Lx, Ly, t, nu, map = (x, y) => [x, y, 0], extra = {}) {
  const n = (Nx + 1) * (Ny + 1), nodes = new Float64Array(3 * n), id = (i, j) => j * (Nx + 1) + i;
  for (let j = 0; j <= Ny; j++) for (let i = 0; i <= Nx; i++) nodes.set(map(i * Lx / Nx, j * Ly / Ny), 3 * id(i, j));
  const shells = [];
  for (let j = 0; j < Ny; j++) for (let i = 0; i < Nx; i++) shells.push({ id: shells.length, n: [id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1)], E, nu, t, rho: 0, tag: "s", ...extra });
  return { nodes, frames: [], shells, springs: [], supports: [], loadCases: [], combinations: [], fixed: new Uint8Array(6 * n), id, Nx, Ny };
}
const normalPressure = (m, p) => ({ id: "p", shell: m.shells.map((s, i) => ({ el: i, kind: "normal", p })) });
// edge conditions of a rectangular plate: 'ss' (hard simple support: w = 0, tangential rotation = 0) or 'clamped'; membrane rigid-body dofs fixed
function plateBC(m, kind) {
  const { Nx, Ny, id, fixed } = m;
  for (let j = 0; j <= Ny; j++) for (let i = 0; i <= Nx; i++) {
    const k = id(i, j), onx = i === 0 || i === Nx, ony = j === 0 || j === Ny;
    if (!(onx || ony)) continue;
    fixed[6 * k + 2] = 1;
    if (kind === "clamped") { fixed[6 * k + 3] = 1; fixed[6 * k + 4] = 1; } else { if (onx) fixed[6 * k + 3] = 1; if (ony) fixed[6 * k + 4] = 1; }
  }
  fixed[6 * id(0, 0)] = 1; fixed[6 * id(0, 0) + 1] = 1; fixed[6 * id(Nx, 0) + 1] = 1;
}
// Navier series for a simply supported square under uniform q (w, mx, my at (x, y)); shearKGt: Mindlin term q/(kappa G t lambda^2)
function navier(L, q, D, nu, x, y, shearKGt = 0) {
  let w = 0, mx = 0, my = 0;
  for (let a = 1; a < 160; a += 2) for (let b = 1; b < 160; b += 2) {
    const l2 = (a * a + b * b) * Math.PI ** 2 / (L * L), s = Math.sin(a * Math.PI * x / L) * Math.sin(b * Math.PI * y / L), cof = 16 * q / (Math.PI ** 2 * a * b);
    w += cof * s * (1 / (D * l2 * l2) + (shearKGt ? 1 / (shearKGt * l2) : 0));
    mx += cof * s * (a * a + nu * b * b) * (Math.PI ** 2 / L ** 2) / (l2 * l2);
    my += cof * s * (b * b + nu * a * a) * (Math.PI ** 2 / L ** 2) / (l2 * l2);
  }
  return { w, mx, my };
}
const applyR = (R, v) => [0, 1, 2].map((i) => R[i][0] * v[0] + R[i][1] * v[1] + R[i][2] * v[2]);
const rotM = (() => { const a = 0.7, b = 0.4, c = -1.1, cz = Math.cos(a), sz = Math.sin(a), cy = Math.cos(b), sy = Math.sin(b), cx = Math.cos(c), sx = Math.sin(c); const Rz = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]], Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], Rx = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]]; const mul = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j])); return mul(Rz, mul(Ry, Rx)); })();

(function shells() {
  // ---- element level: symmetry and rigid-body modes
  {
    const sec = rectSection(0.3, 0.5), fe = frameElement({ E, G, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, Asy: 5 / 6 * sec.A, Asz: 5 / 6 * sec.A }, [0, 0, 0], [3, 1, 2], [0.2, 0.1, 1], null);
    const kg = blockRotate(fe.K, fe.R, 4);
    const rbm = (nodes) => { const modes = [], nb = nodes.length; for (let k = 0; k < 6; k++) { const v = new Float64Array(6 * nb); for (let n = 0; n < nb; n++) { const [x, y, z] = nodes[n]; if (k < 3) v[6 * n + k] = 1; else { const ax = [0, 0, 0]; ax[k - 3] = 1; v[6 * n] = ax[1] * z - ax[2] * y; v[6 * n + 1] = ax[2] * x - ax[0] * z; v[6 * n + 2] = ax[0] * y - ax[1] * x; v[6 * n + 3 + k - 3] = 1; } } modes.push(v); } return modes; };
    const worst = (K, nodes) => { let w = 0, kn = 0; const n = 6 * nodes.length; for (let i = 0; i < n * n; i++) kn = Math.max(kn, Math.abs(K[i])); for (const v of rbm(nodes)) for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < n; j++) s += K[i * n + j] * v[j]; w = Math.max(w, Math.abs(s)); } let asym = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) asym = Math.max(asym, Math.abs(K[i * n + j] - K[j * n + i])); return { rb: w / kn, asym: asym / kn }; };
    const wf = worst(kg, [[0, 0, 0], [3, 1, 2]]);
    check("frame element: max |K - K^T| / max |K| (global axes)", wf.asym, 0, 1e-13, 1);
    check("frame element: K times the six rigid-body modes (relative to max |K|)", wf.rb, 0, 1e-12, 1);
    const pz = (x, y) => 0.3 * x + 0.2 * y - 0.1, sq = [[0.1, 0.2], [1.3, 0.1], [1.5, 1.2], [0.0, 1.4]], sp = sq.flatMap(([x, y]) => [x, y, pz(x, y)]);
    const se = shellElement(Float64Array.from(sp), { E, nu: 0.3, t: 0.15 }), kgs = blockRotate(se.K, se.R, 8);
    const ws = worst(kgs, [0, 1, 2, 3].map((i) => [sp[3 * i], sp[3 * i + 1], sp[3 * i + 2]]));
    check("shell element (distorted quad in a tilted plane, 3D): max |K - K^T| / max |K| (global axes)", ws.asym, 0, 1e-12, 1);
    check("shell element: K times the six rigid-body modes (relative to max |K|)", ws.rb, 0, 1e-10, 1);
  }
  // ---- patch tests on a distorted patch (MacNeal-Harder style: 4 trapezoids around an inner quad), in the plane and rotated in 3D
  const patchXY = [[0, 0], [0.24, 0], [0.24, 0.12], [0, 0.12], [0.04, 0.02], [0.18, 0.03], [0.16, 0.08], [0.08, 0.08]];
  const patchEl = [[0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7], [4, 5, 6, 7]];
  for (const rotated of [false, true]) {
    const R3 = rotated ? rotM : [[1, 0, 0], [0, 1, 0], [0, 0, 1]], tt = 0.02, nu = 0.3, org = rotated ? [1, -2, 3] : [0, 0, 0];
    const toG = (p) => { const g = applyR(R3, [p[0], p[1], 0]); return [g[0] + org[0], g[1] + org[1], g[2] + org[2]]; };
    const ex = 1e-3, ey = -4e-4, gam = 7e-4, rot = 2e-4;                                  // strains and a rigid rotation
    const uf = (x, y) => [ex * x + (gam / 2 - rot) * y, ey * y + (gam / 2 + rot) * x];   // u, v
    const bm = { nodes: new Float64Array(24), frames: [], shells: patchEl.map((n, i) => ({ id: i, n, E, nu, t: tt, rho: 0 })), springs: [], supports: [], combinations: [] };
    patchXY.forEach((p, i) => bm.nodes.set(toG(p), 3 * i));
    bm.supports = [0, 1, 2, 3].map((n) => { const [u, v] = uf(...patchXY[n]), g = applyR(R3, [u, v, 0]), th = applyR(R3, [0, 0, rot]); return { node: n, dofs: ALL, values: [g[0], g[1], g[2], th[0], th[1], th[2]] }; });
    bm.loadCases = [{ id: "u" }]; bm.__name = "membrane patch" + (rotated ? " rotated" : "");
    let r = run(bm), c = r.cases[0], worstE = 0;
    for (let n = 4; n < 8; n++) { const [u, v] = uf(...patchXY[n]), g = applyR(R3, [u, v, 0]); for (let k = 0; k < 3; k++) worstE = Math.max(worstE, Math.abs(c.u[6 * n + k] - g[k])); }
    check("membrane patch" + (rotated ? " (rotated in 3D)" : "") + ": interior displacements reproduce the linear field (max error / 2.5e-4 m)", worstE / 2.5e-4, 0, 1e-8, 1);
    const Dm = E / (1 - nu * nu), nx = tt * Dm * (ex + nu * ey), ny = tt * Dm * (nu * ex + ey), nxy = tt * Dm * (1 - nu) / 2 * gam;
    // in the plane the local axes are x, y; rotated in 3D the element picks its own axes, so compare the invariants (trace, determinant)
    let nerr = 0; for (let e = 0; e < 5; e++) { const v = c.shells.centre.subarray(8 * e, 8 * e + 8); if (!rotated) nerr = Math.max(nerr, Math.abs(v[5] - nx) / nx, Math.abs(v[6] - ny) / Math.abs(ny), Math.abs(v[7] - nxy) / nxy); else nerr = Math.max(nerr, Math.abs(v[5] + v[6] - nx - ny) / Math.abs(nx + ny), Math.abs(v[5] * v[6] - v[7] * v[7] - (nx * ny - nxy * nxy)) / Math.abs(nx * ny - nxy * nxy)); }
    check("membrane patch" + (rotated ? " (rotated)" : "") + ": constant membrane forces nx, ny, nxy at every element centre" + (rotated ? " (invariants)" : ""), nerr, 0, 1e-8, 1);
    // bending: w = (c1 x^2 + c2 y^2 + c3 x y)/2 on the boundary, theta from the gradient
    const c1 = 0.02, c2 = -0.011, c3 = 0.013, wf = (x, y) => 0.5 * (c1 * x * x + c2 * y * y + c3 * x * y), thx = (x, y) => c2 * y + 0.5 * c3 * x, thy = (x, y) => -(c1 * x + 0.5 * c3 * y);
    const bb = { ...bm, supports: [0, 1, 2, 3].map((n) => { const [x, y] = patchXY[n], g = applyR(R3, [0, 0, wf(x, y)]), th = applyR(R3, [thx(x, y), thy(x, y), 0]); return { node: n, dofs: ALL, values: [g[0], g[1], g[2], th[0], th[1], th[2]] }; }), loadCases: [{ id: "w" }] };
    bb.__name = "bending patch" + (rotated ? " rotated" : "");
    r = run(bb); c = r.cases[0]; worstE = 0;
    for (let n = 4; n < 8; n++) { const [x, y] = patchXY[n], g = applyR(R3, [0, 0, wf(x, y)]), th = applyR(R3, [thx(x, y), thy(x, y), 0]); for (let k = 0; k < 3; k++) worstE = Math.max(worstE, Math.abs(c.u[6 * n + k] - g[k]) / 3e-5, Math.abs(c.u[6 * n + 3 + k] - th[k]) / 2e-3); }
    check("bending patch" + (rotated ? " (rotated in 3D)" : "") + ": interior w and rotations reproduce the quadratic field (scaled error)", worstE, 0, 1e-8, 1);
    const Dp = E * tt ** 3 / (12 * (1 - nu * nu)), mx = -Dp * (c1 + nu * c2), my = -Dp * (nu * c1 + c2), mxy = -Dp * (1 - nu) * c3 / 2;
    let merr = 0, qerr = 0; for (let e = 0; e < 5; e++) { const v = c.shells.centre.subarray(8 * e, 8 * e + 8); if (!rotated) merr = Math.max(merr, Math.abs(v[0] - mx) / Math.abs(mx), Math.abs(v[1] - my) / Math.abs(my), Math.abs(v[2] - mxy) / Math.abs(mxy)); else merr = Math.max(merr, Math.abs(v[0] + v[1] - mx - my) / Math.abs(mx + my), Math.abs(v[0] * v[1] - v[2] * v[2] - (mx * my - mxy * mxy)) / Math.abs(mx * my - mxy * mxy)); qerr = Math.max(qerr, Math.abs(v[3]), Math.abs(v[4])); }
    check("bending patch" + (rotated ? " (rotated)" : "") + ": constant moments mx, my, mxy at every element centre" + (rotated ? " (invariants)" : ""), merr, 0, 1e-8, 1);
    check("bending patch" + (rotated ? " (rotated)" : "") + ": transverse shear is zero (relative to D kappa)", qerr / (Dp * c1), 0, 1e-8, 1);
  }

  // ---- simply supported square plate vs Navier (Kirchhoff) / Mindlin series, convergence over 4 meshes, locking test
  const L = 4, q = -1000, nu = 0.3;
  for (const lt of [1000, 100, 10]) {
    const t = L / lt, D = E * t ** 3 / (12 * (1 - nu * nu)), kGt = 5 / 6 * E / (2 * (1 + nu)) * t, ex = navier(L, q, D, nu, L / 2, L / 2, lt <= 10 ? kGt : 0), errs = [];
    for (const N of [4, 8, 16, 32]) {
      const m = plateMesh(N, N, L, L, t, nu); plateBC(m, "ss"); m.loadCases = [normalPressure(m, q)]; m.__name = `SS plate L/t=${lt} ${N}x${N}`;
      const r = run(m), c = r.cases[0], k = m.id(N / 2, N / 2), w = c.u[6 * k + 2];
      const mxN = shellNodalAverage(m, c, "mx")[k], myN = shellNodalAverage(m, c, "my")[k];
      let mxc = 0, exc = 0; for (const [di, dj] of [[-1, -1], [0, -1], [0, 0], [-1, 0]]) { const e = (N / 2 + dj) * N + (N / 2 + di); mxc += c.shells.centre[8 * e] / 4; const x = (N / 2 + di + 0.5) * L / N, y = (N / 2 + dj + 0.5) * L / N; exc += navier(L, q, D, nu, x, y).mx / 4; }
      errs.push(Math.abs(w / ex.w - 1));
      check(`SS plate L/t=${lt}, ${N}x${N}: centre deflection vs ${lt <= 10 ? "Mindlin" : "Navier"} series`, w, ex.w, N === 4 ? 0.1 : N === 8 ? 0.05 : N === 16 ? 0.01 : 0.005);
      if (N >= 8) {
        check(`SS plate L/t=${lt}, ${N}x${N}: centre moment mx (centre node, corner values averaged) vs series`, mxN, ex.mx, N === 8 ? 0.05 : N === 16 ? 0.01 : 0.005);
        check(`SS plate L/t=${lt}, ${N}x${N}: my = mx by symmetry (centre node)`, myN, mxN, 1e-9);
      }
      check(`SS plate L/t=${lt}, ${N}x${N}: element-centre mx around the centre vs the exact field at the same points`, mxc, exc, N === 4 ? 0.1 : N === 8 ? 0.05 : N === 16 ? 0.01 : 0.005);
    }
    const ord = (a, b) => Math.log2(a / b);
    notes["SSplate_Lt" + lt] = { errors: errs, observedOrder: [ord(errs[0], errs[1]), ord(errs[1], errs[2]), ord(errs[2], errs[3])] };
    checkBool(`SS plate L/t=${lt}: observed order of the deflection error (8->16, 16->32) is about 2 (>= 1.5)`, ord(errs[1], errs[2]) > 1.5 && ord(errs[2], errs[3]) > 1.5, errs.map((e) => e.toExponential(2)).join(" "));
  }
  // ---- clamped square plate: centre deflection 0.00126 q L^4 / D (Timoshenko, nu = 0.3)
  {
    const t = L / 100, D = E * t ** 3 / (12 * (1 - nu * nu));
    for (const N of [16, 32]) {
      const m = plateMesh(N, N, L, L, t, nu); plateBC(m, "clamped"); m.loadCases = [normalPressure(m, q)]; m.__name = `clamped plate ${N}x${N}`;
      const r = run(m), k = m.id(N / 2, N / 2);
      check(`clamped plate ${N}x${N}: centre deflection / (q L^4 / D) vs 0.00126 (three digits; exact 0.001265)`, -r.cases[0].u[6 * k + 2] * D / (-q * L ** 4), 0.00126, N === 16 ? 0.012 : 0.008);
    }
  }
  // ---- cantilever strip of shells, nu = 0, against Timoshenko beam theory (bending + shear with kappa = 5/6)
  {
    const Ls = 4, bw = 1, t = 0.4, Gs = E / 2, I = bw * t ** 3 / 12, A = bw * t, Pt = 1e5;
    for (const [Nx, Ny] of [[16, 2], [32, 4]]) {
      const m = plateMesh(Nx, Ny, Ls, bw, t, 0); const { id } = m;
      for (let j = 0; j <= Ny; j++) for (let c = 0; c < 6; c++) m.fixed[6 * id(0, j) + c] = 1;
      const nodal = []; for (let j = 0; j <= Ny; j++) nodal.push({ node: id(Nx, j), f: [0, 0, -Pt * (j === 0 || j === Ny ? 0.5 : 1) / Ny, 0, 0, 0] });
      m.loadCases = [{ id: "P", nodal }]; m.__name = "shell strip cantilever"; const r = run(m);
      const wt = r.cases[0].u[6 * id(Nx, Ny / 2) + 2];
      check(`shell strip cantilever ${Nx}x${Ny} (nu = 0, L/t = 10): tip deflection vs Timoshenko beam`, -wt, Pt * Ls ** 3 / (3 * E * I) + Pt * Ls / (5 / 6 * Gs * A), 0.01);
      if (Nx === 32) check("shell strip cantilever: root moment (mx at the first element centre, tension on +n) vs P (L - dx/2) / b", r.cases[0].shells.centre[0], Pt * (Ls - Ls / Nx / 2) / bw, 0.01);
    }
  }
  // ---- wall panel in its plane (membrane), cantilever vs beam theory with shear
  {
    const Lw = 6, hw = 1, tw = 0.2, Pw = 1e5, Aw = tw * hw, Iw = tw * hw ** 3 / 12;
    for (const [Nx, Ny] of [[24, 4], [48, 8]]) {
      const m = plateMesh(Nx, Ny, Lw, hw, tw, 0.2, (x, y) => [x, 0, y]), { id } = m;
      for (let j = 0; j <= Ny; j++) for (let c = 0; c < 6; c++) m.fixed[6 * id(0, j) + c] = 1;
      const nodal = []; for (let j = 0; j <= Ny; j++) nodal.push({ node: id(Nx, j), f: [0, 0, -Pw * (j === 0 || j === Ny ? 0.5 : 1) / Ny, 0, 0, 0] });
      m.loadCases = [{ id: "P", nodal }]; m.__name = "wall panel"; const r = run(m), c = r.cases[0];
      const tip = (c.u[6 * id(Nx, 0) + 2] + c.u[6 * id(Nx, Ny) + 2]) / 2, Gw = E / (2 * 1.2);
      check(`wall panel in plane ${Nx}x${Ny} (L/h = 6): tip deflection vs Timoshenko beam (kappa 5/6)`, -tip, Pw * Lw ** 3 / (3 * E * Iw) + Pw * Lw / (5 / 6 * Gw * Aw), 0.03);
    }
  }
  // ---- plate rotated arbitrarily in 3D: clamped plate, normal pressure: same answer as the horizontal one
  {
    const t = L / 100, N = 8, base = plateMesh(N, N, L, L, t, nu); plateBC(base, "clamped"); base.loadCases = [normalPressure(base, q)]; const w0 = run(base).cases[0].u[6 * base.id(N / 2, N / 2) + 2];
    for (const [name, R3, org] of [["rotated (0.7, 0.4, -1.1)", rotM, [3, -2, 5]], ["vertical wall (normal along Y)", [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [0, 0, 0]], ["tilted roof 30 deg", [[1, 0, 0], [0, Math.cos(Math.PI / 6), -Math.sin(Math.PI / 6)], [0, Math.sin(Math.PI / 6), Math.cos(Math.PI / 6)]], [0, 0, 3]]]) {
      const m = plateMesh(N, N, L, L, t, nu, (x, y) => { const g = applyR(R3, [x, y, 0]); return [g[0] + org[0], g[1] + org[1], g[2] + org[2]]; });
      for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) if (i === 0 || j === 0 || i === N || j === N) for (let c = 0; c < 6; c++) m.fixed[6 * m.id(i, j) + c] = 1;
      m.loadCases = [normalPressure(m, q)]; m.__name = "rotated plate " + name;
      const r = run(m), k = m.id(N / 2, N / 2), u = r.cases[0].u, nrm = applyR(R3, [0, 0, 1]);
      check("plate " + name + ": centre deflection along the normal = horizontal plate", u[6 * k] * nrm[0] + u[6 * k + 1] * nrm[1] + u[6 * k + 2] * nrm[2], w0, 1e-9);
    }
  }
  // ---- slab with a frame beam along one edge: compatibility of frame and shell dofs. Beam rigid in bending, soft in torsion: the plate must
  // come out as a plate simply supported on all four edges.
  {
    const t = L / 100, D = E * t ** 3 / (12 * (1 - nu * nu)), N = 16, sec = rectSection(0.4, 0.6);
    const build = (sc, gsc) => {
      const m = plateMesh(N, N, L, L, t, nu);
      for (let j = 0; j <= N; j++) for (let i = 1; i <= N; i++) { const k = m.id(i, j); if (i === N || j === 0 || j === N) { m.fixed[6 * k + 2] = 1; if (i === N) m.fixed[6 * k + 3] = 1; if (j === 0 || j === N) m.fixed[6 * k + 4] = 1; } }
      m.fixed[6 * m.id(N, 0)] = 1; m.fixed[6 * m.id(N, 0) + 1] = 1; m.fixed[6 * m.id(N, N) + 1] = 1;
      for (let j = 0; j < N; j++) m.frames.push({ id: j, n1: m.id(0, j), n2: m.id(0, j + 1), E: E * sc, G: G * gsc, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, Asy: 0, Asz: 0, zAxis: [0, 0, 1], releases: null, rho: 0, tag: "beam" });
      m.fixed[6 * m.id(0, 0) + 2] = 1; m.fixed[6 * m.id(0, N) + 2] = 1; m.fixed[6 * m.id(0, 0) + 1] = 1;     // the beam ends carry the vertical load
      m.loadCases = [normalPressure(m, q)]; return m;
    };
    const m = build(1e5, 1e-6), r = run(m), c = r.cases[0], k = m.id(N / 2, N / 2);
    m.__name = "slab on rigid beam";
    const ref = plateMesh(N, N, L, L, t, nu); plateBC(ref, "ss"); ref.loadCases = [normalPressure(ref, q)]; const w0 = run(ref).cases[0].u[6 * ref.id(N / 2, N / 2) + 2];
    check("slab on a rigid, torsion-free beam edge: centre deflection = plate simply supported on four edges (same mesh)", c.u[6 * k + 2], w0, 1e-3);
    check("slab on beam: beam mid deflection is negligible (rigid)", c.u[6 * m.id(0, N / 2) + 2], 0, 1e-3, Math.abs(w0));
    check("slab on beam: vertical reactions sum to the load", c.sumReactions[2], -q * L * L, 1e-9);
    const me = build(1, 1), re = run(me).cases[0], wb = re.u[6 * me.id(0, N / 2) + 2], wslab = re.u[6 * me.id(N / 2, N / 2) + 2];
    checkBool("slab on an elastic beam: the beam sags little, the slab centre sags less than on simple supports (the beam torsion restrains the edge)", wb < 0 && Math.abs(wslab) > 10 * Math.abs(wb) && Math.abs(wslab) < Math.abs(w0), `edge ${fmt(wb)} centre ${fmt(wslab)} (simple supports ${fmt(w0)})`);
    check("slab on an elastic beam: vertical reactions sum to the load", re.sumReactions[2], -q * L * L, 1e-9);
    void D;
  }
})();

// ---------------------------------------------------------------------------------------------------------------------------------------
// ASSEMBLY, SOLVER, SPRINGS
// ---------------------------------------------------------------------------------------------------------------------------------------
(function solvers() {
  const sec = rectSection(0.3, 0.3), nu = 0.3;
  {
    const nodes = [], n = 12; for (let i = 0; i <= n; i++) nodes.push(i * 0.5, 0.1 * Math.sin(i), 0);
    const m = chain(nodes, frameProps(sec)); m.supports = [sup(0, ALL), sup(n, ALL)];
    m.loadCases = [{ id: "a", nodal: [{ node: 6, f: [100, 2000, -3000, 0, 0, 0] }] }, { id: "b", frame: [{ el: 3, kind: "global", q: [0, -800, -400] }] }]; m.__name = "chain direct/pcg";
    const rd = run(m), rp = solve(m, { method: "pcg", pcgTol: 1e-14 });
    let d = 0, s = 0; for (const [a, b] of [[0, 0], [1, 1]]) for (let i = 0; i < rd.cases[a].u.length; i++) { d = Math.max(d, Math.abs(rd.cases[a].u[i] - rp.cases[b].u[i])); s = Math.max(s, Math.abs(rd.cases[a].u[i])); }
    check("direct solve = PCG on a bent frame chain (max |du| / max |u|)", d / s, 0, 1e-8, 1);
    notes.pcgFrameIterations = rp.stats.pcgIterations;
  }
  {
    const t = 0.3, m = plateMesh(6, 6, 3, 3, t, nu); plateBC(m, "ss"); m.loadCases = [normalPressure(m, -2000)]; m.__name = "plate direct/pcg";
    const rd = run(m), rp = solve(m, { method: "pcg", pcgTol: 1e-14 });
    let d = 0, s = 0; for (let i = 0; i < rd.cases[0].u.length; i++) { d = Math.max(d, Math.abs(rd.cases[0].u[i] - rp.cases[0].u[i])); s = Math.max(s, Math.abs(rd.cases[0].u[i])); }
    check("direct solve = PCG on a thick plate (max |du| / max |u|)", d / s, 0, 1e-8, 1);
    notes.pcgPlateIterations = rp.stats.pcgIterations;
    checkBool("stiffness after supports is positive definite (min pivot > 0)", rd.stats.positiveDefinite && rd.stats.minPivot > 0, "min pivot " + fmt(rd.stats.minPivot) + " max " + fmt(rd.stats.maxPivot));
    // sparse module on its own: random SPD, factor reused for many right-hand sides
    const n = 400, B = new SymBuilder(n); let seed = 1; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < n; i++) { B.add(i, i, 10 + rnd()); for (let k = 0; k < 3; k++) { const j = Math.floor(rnd() * n); if (j !== i) B.add(i, j, rnd() - 0.5); } }
    B.add(3, 7, 0.25); B.add(7, 3, 0.25);   // duplicates are summed
    const K = B.toCSR(), F = factor(K); let worst = 0;
    for (let k = 0; k < 5; k++) { const b = new Float64Array(n).map(() => rnd()); worst = Math.max(worst, residualNorm(K, F.solve(b), b)); }
    check("sparse: factor once, 5 right-hand sides, relative residual", worst, 0, 1e-12, 1);
    const b = new Float64Array(n).fill(1), pr = pcg(K, b, { tol: 1e-13 }), xd = F.solve(b); let dd = 0, ss = 0; for (let i = 0; i < n; i++) { dd = Math.max(dd, Math.abs(pr.x[i] - xd[i])); ss = Math.max(ss, Math.abs(xd[i])); }
    check("sparse: PCG = direct on the random SPD matrix", dd / ss, 0, 1e-10, 1);
    const dense = new Float64Array(n * n); for (let j = 0; j < n; j++) { const e = new Float64Array(n); e[j] = 1; const col = mulSym(K, e); for (let i = 0; i < n; i++) dense[i * n + j] = col[i]; }
    let asym = 0; for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) asym = Math.max(asym, Math.abs(dense[i * n + j] - dense[j * n + i])); check("sparse: assembled matrix max |K - K^T| (through mulSym of the unit vectors)", asym, 0, 1e-15, 1);
  }
  // a mechanism is an error that names a node
  {
    const m = chain([0, 0, 0, 3, 0, 0, 6, 0, 0], frameProps(sec)); m.supports = [sup(0, [1, 1, 1, 1, 0, 0]), sup(2, [0, 1, 1, 0, 0, 0])];
    m.frames[0].releases = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]; m.frames[1].releases = [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
    m.loadCases = [{ id: "a", nodal: [{ node: 1, f: [0, 0, -1000, 0, 0, 0] }] }];
    let msg = ""; try { solve(m); } catch (e) { msg = e.message; }
    checkBool("mechanism (two hinges at a free node, no support there) throws an error naming a node", /mechanism|unstable/.test(msg) && /node \d+/.test(msg), msg.slice(0, 160));
    const m2 = chain([0, 0, 0, 3, 0, 0], frameProps(sec)); m2.supports = [sup(0, [1, 1, 1, 0, 0, 0])]; m2.loadCases = [{ id: "a", nodal: [{ node: 1, f: [0, 0, -1, 0, 0, 0] }] }];
    let mech = false; try { solve(m2); } catch (e) { mech = !!e.mechanism; } checkBool("a beam pinned at one end (rigid-body rotation free) is reported as a mechanism", mech);
  }
  // springs: ground spring k1 on node 1, spring k2 between node 1 and 2, force F on node 2 (all along X); the other dofs have no stiffness: reported
  {
    const k1 = 2e6, k2 = 5e5, F = 1e4, m = { nodes: Float64Array.from([0, 0, 0, 1, 0, 0]), frames: [], shells: [], supports: [], combinations: [], links: [],
      springs: [{ id: "g", n1: 0, n2: -1, kind: "translation", dir: [1, 0, 0], k: k1, tag: "ground" }, { id: "s", n1: 0, n2: 1, dof: 0, k: k2, tag: "link" }],
      loadCases: [{ id: "F", nodal: [{ node: 1, f: [F, 0, 0, 0, 0, 0] }] }] };
    m.__name = "springs"; const r = run(m), c = r.cases[0];
    check("springs in series: u1 = F / k1", c.u[0], F / k1, 1e-12);
    check("springs in series: u2 = F/k1 + F/k2", c.u[6], F / k1 + F / k2, 1e-12);
    check("springs: force in the node-to-node spring (tension)", c.springForce[1], F, 1e-12);
    check("springs: ground reaction on the structure along X (= -F)", c.springReaction[0], -F, 1e-12);
    check("springs: equilibrium (applied + ground spring force)", c.equilibriumError, 0, 1e-12, 1);
    checkBool("springs: dofs with no stiffness are reported with node, coordinates and name", r.stats.inactive.length === 10 && /node 1 \(1\.000, 0\.000, 0\.000\) uy/.test(r.stats.warnings.join("|")), r.stats.warnings.slice(0, 2).join(" | "));
    checkBool("springs: element tags come back", r.meta.tags.springs.join() === "ground,link");
  }
  // two plates coupled by springs: the SUM of the two deflection fields equals the single plate (exact for any spring stiffness)
  {
    const t = 0.3, N = 6, a = plateMesh(N, N, 3, 3, t, nu); plateBC(a, "ss");
    const single = { ...a, loadCases: [normalPressure(a, -5000)] }; single.__name = "single plate"; const rs = run(single).cases[0];
    const nn = a.nodes.length / 3, nodes = new Float64Array(2 * a.nodes.length); nodes.set(a.nodes); for (let i = 0; i < nn; i++) { nodes[3 * (nn + i)] = a.nodes[3 * i]; nodes[3 * (nn + i) + 1] = a.nodes[3 * i + 1]; nodes[3 * (nn + i) + 2] = 0.5; }
    const shells = a.shells.concat(a.shells.map((s, i) => ({ ...s, id: a.shells.length + i, n: s.n.map((v) => v + nn) })));
    const fixed = new Uint8Array(12 * nn); fixed.set(a.fixed); fixed.set(a.fixed, 6 * nn);
    const springs = []; for (let i = 0; i < nn; i++) springs.push({ id: i, n1: i, n2: nn + i, dof: 2, k: 3e7, tag: "tie" });
    const m = { nodes, frames: [], shells, springs, supports: [], fixed, combinations: [], loadCases: [{ id: "p", shell: a.shells.map((s, i) => ({ el: i, kind: "normal", p: -5000 })) }] }; m.__name = "two plates + springs";
    const r = run(m), c = r.cases[0]; let d = 0, s = 0; for (let i = 0; i < nn; i++) { d = Math.max(d, Math.abs(c.u[6 * i + 2] + c.u[6 * (nn + i) + 2] - rs.u[6 * i + 2])); s = Math.max(s, Math.abs(rs.u[6 * i + 2])); }
    check("two plates tied by springs: w_A + w_B = w of one plate under the same load (max over nodes)", d / s, 0, 1e-9, 1);
    check("two plates tied by springs: vertical reactions sum to the load", c.sumReactions[2], 5000 * 9, 1e-9);
  }
  // beam on a Winkler bed vs the closed form of the infinite beam under a point load
  {
    const bsec = rectSection(0.3, 0.3), kf = 4e6, Pc = 50e3, EI = E * bsec.Iy, beta = Math.pow(kf / (4 * EI), 0.25), Lh = 22 / beta, n = 1200, dx = Lh / (n / 2), pts = [];
    for (let i = 0; i <= n; i++) pts.push(-Lh + i * dx, 0, 0);
    const m = chain(pts, frameProps(bsec)); m.__name = "winkler beam"; const h = n / 2;
    for (let i = 0; i <= n; i++) m.springs.push({ id: i, n1: i, n2: -1, kind: "translation", dir: [0, 0, 1], k: kf * dx * (i === 0 || i === n ? 0.5 : 1), tag: "bed" });
    m.fixed = new Uint8Array(6 * (n + 1)); for (let i = 0; i <= n; i++) { m.fixed[6 * i] = 1; m.fixed[6 * i + 1] = 1; m.fixed[6 * i + 3] = 1; m.fixed[6 * i + 5] = 1; }
    m.loadCases = [{ id: "P", nodal: [{ node: h, f: [0, 0, -Pc, 0, 0, 0] }] }];
    const r = run(m), c = r.cases[0], st = frameStationsOf(m, c, h, 3);
    check("beam on Winkler bed (lumped springs, dx = " + dx.toFixed(3) + " m): w(0) = P beta / (2 k) of the infinite beam", -c.u[6 * h + 2], Pc * beta / (2 * kf), 2e-3);
    check("beam on Winkler bed: M(0) = P / (4 beta)", Math.abs(st.ends.i.My), Pc / (4 * beta), 2e-3);
    check("beam on Winkler bed: ground spring forces sum to P", c.sumReactions[2], Pc, 1e-9);
    notes.winkler = { beta, halfLength: Lh, elements: n };
  }
  // link: a bearing between two nodes at one place with a twist spring about X, a bar loaded in torque
  {
    const kr = 3e5, T = 4000, Lb = 2, m = { nodes: Float64Array.from([0, 0, 0, 0, 0, 0, Lb, 0, 0]), frames: [{ id: 0, n1: 1, n2: 2, ...frameProps(sec), tag: "bar" }], shells: [], springs: [], combinations: [],
      links: [{ id: "L", n1: 0, n2: 1, kt: 1e11, twistAxis: [1, 0, 0], kr, tag: "bearing" }], supports: [sup(0, ALL), sup(2, [0, 1, 1, 0, 0, 0])], loadCases: [{ id: "T", nodal: [{ node: 2, f: [0, 0, 0, T, 0, 0] }] }] };
    m.__name = "link"; const r = run(m), c = r.cases[0];
    check("link: twist at the bar end = T / kr + T L / (G J)", c.u[12 + 3], T / kr + T * Lb / (G * sec.J), 1e-9);
    check("link: transmitted moment about the axis = T", Math.abs(c.linkForce[3]), T, 1e-9);
    check("link: transmitted force is zero", Math.hypot(c.linkForce[0], c.linkForce[1], c.linkForce[2]), 0, 1e-9, 1);
  }
  // model with the fixed mask equals the same model with a supports list
  {
    const a = plateMesh(4, 4, 2, 2, 0.2, nu); plateBC(a, "ss"); a.loadCases = [normalPressure(a, -1000)];
    const b = { ...a, fixed: null, supports: [] }; for (let n = 0; n < a.nodes.length / 3; n++) { const d = Array.from(a.fixed.subarray(6 * n, 6 * n + 6)); if (d.some(Boolean)) b.supports.push({ node: n, dofs: d }); }
    const ra = run(a).cases[0], rb = run(b).cases[0]; let d = 0, s = 0; for (let i = 0; i < ra.u.length; i++) { d = Math.max(d, Math.abs(ra.u[i] - rb.u[i])); s = Math.max(s, Math.abs(ra.u[i])); }
    check("supports list = fixed mask (max |du| / max |u|)", d / s, 0, 1e-14, 1);
    checkBool("support reactions are returned per support entry", rb.reactions.length === 6 * b.supports.length && Math.abs(rb.reactions.reduce((p, v, i) => p + (i % 6 === 2 ? v : 0), 0) - 4000) < 1e-6);
  }
})();

// ---------------------------------------------------------------------------------------------------------------------------------------
// PERFORMANCE
// ---------------------------------------------------------------------------------------------------------------------------------------
function perfCase(h) {
  const t = 0.2, Nx = Math.round(12 / h), Ny = Math.round(10 / h), m = plateMesh(Nx, Ny, 12, 10, t, 0.2);
  for (let j = 0; j <= Ny; j++) for (let i = 0; i <= Nx; i++) if (i === 0 || j === 0 || i === Nx || j === Ny) for (let c = 0; c < 6; c++) m.fixed[6 * m.id(i, j) + c] = 1;
  m.loadCases = [{ id: "p", shell: m.shells.map((s, i) => ({ el: i, kind: "global", p: [0, 0, -5000] })) }];
  const t0 = Date.now(), r = solve(m), c = r.cases[0], ms = Date.now() - t0, rss = process.resourceUsage().maxRSS / 1024;
  const w = c.u[6 * m.id(Nx / 2, Ny / 2) + 2], D = E * t ** 3 / (12 * (1 - 0.04));
  return { h, dofs: r.stats.dofs, free: r.stats.freeDofs, factorMs: r.stats.ms.factor, solveMs: r.stats.ms.solve, assembleMs: r.stats.ms.assemble, recoverMs: r.stats.ms.recover, orderMs: r.stats.ms.order, totalMs: ms, rssMB: rss, nnzFactor: r.stats.nnzFactor, ordering: r.stats.ordering, w, wD: -w * D / (5000 * 10 ** 4), eq: c.equilibriumError, res: c.residual };
}
(function perf() {
  const a = perfCase(0.2);
  notes.perf_0_2 = a;
  checkBool(`performance: 12 x 10 m plate at 0.2 m (${a.dofs} dofs): factor ${(a.factorMs / 1000).toFixed(2)} s, solve ${(a.solveMs / 1000).toFixed(2)} s, total ${(a.totalMs / 1000).toFixed(1)} s < 20 s`, a.totalMs < 20000, "");
  checkBool(`performance: 0.2 m case peak RSS ${a.rssMB.toFixed(0)} MB < 600 MB`, a.rssMB < 600, "");
  checkBool("performance: 0.2 m case equilibrium and residual", a.eq < 1e-9 && a.res < 1e-8, `eq ${a.eq.toExponential(1)} res ${a.res.toExponential(1)}`);
  if (!process.env.FEA_SKIP_FINE) { const b = perfCase(0.125); notes.perf_0_125 = b; checkBool(`performance (reported, no limit): 0.125 m (${b.dofs} dofs): factor ${(b.factorMs / 1000).toFixed(1)} s, solve ${(b.solveMs / 1000).toFixed(2)} s, total ${(b.totalMs / 1000).toFixed(1)} s, peak RSS ${b.rssMB.toFixed(0)} MB`, b.eq < 1e-9, ""); }
})();

// ---------------------------------------------------------------------------------------------------------------------------------------
// HEAT
// ---------------------------------------------------------------------------------------------------------------------------------------
// layered wall across x (thicknesses d[], conductivities lam[]), height H in y, `sub` cells per layer; films on the left and right sides
function wallInput(d, lam, sub, hi, he, Ti, Te, H = 1, ny = 1) {
  const xs = [0]; const kx = []; d.forEach((dd, i) => { for (let s = 1; s <= sub; s++) { xs.push(xs[xs.length - 1] + dd / sub); kx.push(lam[i]); } });
  const ys = []; for (let j = 0; j <= ny; j++) ys.push(H * j / ny);
  const ncx = xs.length - 1, k = new Float64Array(ncx * ny), edges = new Int16Array(4 * ncx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < ncx; i++) { k[j * ncx + i] = kx[i]; if (i === 0) edges[4 * (j * ncx + i) + 3] = 1; if (i === ncx - 1) edges[4 * (j * ncx + i) + 1] = 2; }
  return { xs: Float64Array.from(xs), ys: Float64Array.from(ys), k, edges, boundaries: [{ id: "int", kind: "robin", h: hi, T: Ti }, { id: "ext", kind: "robin", h: he, T: Te }] };
}
const heatChecks = [];
(function heat() {
  const d = [0.015, 0.1, 0.175, 0.01], lam = [0.7, 0.035, 0.5, 0.51], hi = 1 / 0.13, he = 1 / 0.04, Ti = 20, Te = -5;
  const Rt = 0.13 + d.reduce((s, v, i) => s + v / lam[i], 0) + 0.04, U = 1 / Rt;
  const inp = wallInput(d, lam, 2, hi, he, Ti, Te), r = solveSteady(inp); heatChecks.push(r);
  check("heat 1D wall: heat flow per K (-flow / (Ti - Te)) = U = 1/(Rsi + sum d/lambda + Rse)", -r.flow[0] / (Ti - Te), U, 1e-9);
  check("heat 1D wall: outflow at the other side equals the inflow (flow > 0 = leaving the domain)", r.flow[1], -r.flow[0], 1e-9);
  const q = U * (Ti - Te); let worst = 0, acc = Ti - q * 0.13, xi = 0;
  const Tan = [[0, acc]]; d.forEach((dd, i) => { acc -= q * dd / lam[i]; xi += dd; Tan.push([xi, acc]); });
  for (const [x, Ta] of Tan) { const idx = inp.xs.findIndex((v) => Math.abs(v - x) < 1e-12); worst = Math.max(worst, Math.abs(r.T[idx] - Ta)); }
  check("heat 1D wall: interface temperatures (max error K / (Ti - Te))", worst / (Ti - Te), 0, 1e-9, 1);
  check("heat 1D wall: flux qx at a cell = U (Ti - Te)", r.qx[3], q, 1e-9);
  check("heat 1D wall: minimum surface temperature on the interior side = Ti - q Rsi", r.surface[0].minT, Ti - q * 0.13, 1e-9);
  // aspect ratio 200:1 cells (0.5 mm layers next to 0.1 m tall cells)
  const d2 = [0.0005, 0.12, 0.0005, 0.175], lam2 = [0.2, 0.035, 0.2, 0.5], Rt2 = 0.13 + d2.reduce((s, v, i) => s + v / lam2[i], 0) + 0.04, inp2 = wallInput(d2, lam2, 1, hi, he, Ti, Te, 0.1, 1), r2 = solveSteady(inp2);
  heatChecks.push(r2);
  check("heat aspect 200:1 cells (0.5 mm x 0.1 m): U of the wall (flow per metre of height 0.1 m)", -r2.flow[0] / (Ti - Te) / 0.1, 1 / Rt2, 1e-9);
  // symmetric problem: mirror symmetry of T and of the flux
  {
    const nxc = 24, nyc = 12, xs = [], ys = []; for (let i = 0; i <= nxc; i++) xs.push(0.4 * i / nxc); for (let j = 0; j <= nyc; j++) ys.push(0.3 * j / nyc);
    const k = new Float64Array(nxc * nyc), edges = new Int16Array(4 * nxc * nyc);
    for (let j = 0; j < nyc; j++) for (let i = 0; i < nxc; i++) { const c = j * nxc + i, im = Math.min(i, nxc - 1 - i); k[c] = (im >= 10 && j >= 3 && j < 9) ? 30 : (j < 6 ? 0.04 : 0.8); if (j === 0) edges[4 * c] = 1; if (j === nyc - 1) edges[4 * c + 2] = 2; }
    const rs = solveSteady({ xs: Float64Array.from(xs), ys: Float64Array.from(ys), k, edges, boundaries: [{ id: "in", kind: "robin", h: 7.69, T: 20 }, { id: "out", kind: "robin", h: 25, T: -5 }] });
    let asym = 0; const nxn = nxc + 1; for (let j = 0; j <= nyc; j++) for (let i = 0; i <= nxc; i++) asym = Math.max(asym, Math.abs(rs.T[j * nxn + i] - rs.T[j * nxn + nxc - i]));
    check("heat symmetric problem: max |T(x) - T(a - x)| / (Ti - Te)", asym / 25, 0, 1e-12, 1); heatChecks.push(rs);
    let qa = 0; for (let j = 0; j < nyc; j++) for (let i = 0; i < nxc; i++) qa = Math.max(qa, Math.abs(rs.qy[j * nxc + i] - rs.qy[j * nxc + nxc - 1 - i]));
    check("heat symmetric problem: mirror symmetry of the vertical flux", qa / Math.max(...Array.from(rs.qy).map(Math.abs)), 0, 1e-10, 1);
  }
  // 2D analytic: rectangle a x b, T = 0 on left, right, bottom; T = T0 on top. Fourier series. Corner nodes take the temperature of the boundary listed last.
  {
    const a = 1, b = 1, T0 = 100, ana = (x, y) => { let s = 0; for (let n = 1; n < 400; n += 2) { const z = n * Math.PI / a, sh = Math.exp(z * (y - b)) * (1 - Math.exp(-2 * z * y)) / (1 - Math.exp(-2 * z * b)); s += 4 * T0 / (n * Math.PI) * Math.sin(z * x) * sh; } return s; };
    const errs = [], centre = [];
    for (const N of [8, 16, 32, 64]) {
      const xs = Float64Array.from({ length: N + 1 }, (_, i) => a * i / N), ys = Float64Array.from({ length: N + 1 }, (_, j) => b * j / N), k = new Float64Array(N * N).fill(1.3), edges = new Int16Array(4 * N * N);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const c = j * N + i; if (j === N - 1) edges[4 * c + 2] = 1; if (i === 0) edges[4 * c + 3] = 2; if (i === N - 1) edges[4 * c + 1] = 2; if (j === 0) edges[4 * c] = 2; }
      const rr = solveSteady({ xs, ys, k, edges, boundaries: [{ id: "top", kind: "dirichlet", T: T0 }, { id: "rest", kind: "dirichlet", T: 0 }] });
      let e2 = 0, cnt = 0; for (let j = 1; j < N; j++) for (let i = 1; i < N; i++) if (i > N / 4 && i < 3 * N / 4 && j > N / 4 && j < 3 * N / 4) { e2 += (rr.T[j * (N + 1) + i] - ana(i * a / N, j * b / N)) ** 2; cnt++; }
      errs.push(Math.sqrt(e2 / cnt)); centre.push(rr.T[(N / 2) * (N + 1) + N / 2]); heatChecks.push(rr);
    }
    const ord = [Math.log2(errs[0] / errs[1]), Math.log2(errs[1] / errs[2]), Math.log2(errs[2] / errs[3])];
    notes.heatFourier = { errorsRMS_K: errs, observedOrder: ord, centre };
    check("heat Fourier rectangle: centre temperature at 64x64 vs the series", centre[3], ana(0.5, 0.5), 1e-4);
    checkBool("heat Fourier rectangle: observed order of the RMS error over the inner region is about 2 (>= 1.8 at 16->32 and 32->64)", ord[1] > 1.8 && ord[2] > 1.8, errs.map((e) => e.toExponential(2)).join(" ") + " orders " + ord.map((v) => v.toFixed(2)).join(" "));
  }
  // two-material L-shaped corner (void in the notch): total flow converges with the mesh; reference = finest mesh
  {
    const flows = [], cons = [];
    for (const N of [8, 16, 32, 64]) {
      const xs = Float64Array.from({ length: N + 1 }, (_, i) => i / N), ys = Float64Array.from({ length: N + 1 }, (_, j) => j / N), k = new Float64Array(N * N), edges = new Int16Array(4 * N * N);
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const xm = (i + 0.5) / N, ym = (j + 0.5) / N; if (xm > 0.5 && ym > 0.5) continue; k[j * N + i] = (xm < 0.25 || ym < 0.25) ? 0.04 : 1.2; }
      const has = (i, j) => i >= 0 && j >= 0 && i < N && j < N && k[j * N + i] > 0;
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const c = j * N + i; if (!(k[c] > 0)) continue; if (i === 0) edges[4 * c + 3] = 1; if (j === 0) edges[4 * c] = 1; if (i + 1 < N && !has(i + 1, j)) edges[4 * c + 1] = 2; if (j + 1 < N && !has(i, j + 1)) edges[4 * c + 2] = 2; if (i + 1 === N) edges[4 * c + 1] = 2; if (j + 1 === N) edges[4 * c + 2] = 2; }
      const rr = solveSteady({ xs, ys, k, edges, boundaries: [{ id: "warm", kind: "robin", h: 8, T: 20 }, { id: "cold", kind: "robin", h: 25, T: -5 }] });
      flows.push(-rr.flow[0]); cons.push(rr.conservationError); heatChecks.push(rr);
    }
    const dif = [Math.abs(flows[0] - flows[3]), Math.abs(flows[1] - flows[3]), Math.abs(flows[2] - flows[3])];
    notes.heatCorner = { flows, conservation: cons, differencesToFinest: dif };
    checkBool("heat two-material L corner: flow converges monotonically with the mesh (8, 16, 32 vs 64), the differences fall by more than 2 each time", dif[0] / dif[1] > 2 && dif[1] / dif[2] > 2, flows.map((f) => f.toFixed(5)).join(" "));
    check("heat two-material L corner: conservation on the finest mesh", cons[3], 0, 1e-9, 1);
  }
  // thermal bridge with a thin membrane (0.5 mm): the y cells are halved 0.1 -> 0.05 -> 0.025 -> 0.0125 m, so the aspect of the membrane cells goes 200, 100, 50, 25.
  // The corners of the steel strip are singular points (conductivity jump 1000:1), so the order of this flow is below 2 whatever the mesh; the test is that the thin
  // layer does not make it worse: the same sequence without the membrane (brick up to the insulation) converges at the same rate.
  {
    const build = (ny0, thin) => {
      const xs = [0], ys = [0], rep = (arr, a, b, n) => { for (let s2 = 1; s2 <= n; s2++) arr.push(a + (b - a) * s2 / n); };
      rep(xs, 0, 0.1, 8); if (thin) { rep(xs, 0.1, 0.1005, 1); rep(xs, 0.1005, 0.3, 16); } else rep(xs, 0.1, 0.3, 16);
      rep(ys, 0, 0.2, 2 * ny0); rep(ys, 0.2, 0.3, ny0); rep(ys, 0.3, 0.5, 2 * ny0);
      const ncx = xs.length - 1, ncy = ys.length - 1, k = new Float64Array(ncx * ncy), edges = new Int16Array(4 * ncx * ncy);
      for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) { const xm = (xs[i] + xs[i + 1]) / 2, ym = (ys[j] + ys[j + 1]) / 2; let kk = xm < 0.1 ? 0.04 : (thin && xm < 0.1005) ? 0.2 : 0.8; if (ym > 0.2 && ym < 0.3 && xm < 0.1) kk = 40; k[j * ncx + i] = kk; if (i === 0) edges[4 * (j * ncx + i) + 3] = 1; if (i === ncx - 1) edges[4 * (j * ncx + i) + 1] = 2; }
      return solveSteady({ xs: Float64Array.from(xs), ys: Float64Array.from(ys), k, edges, boundaries: [{ id: "i", kind: "robin", h: 7.69, T: 20 }, { id: "e", kind: "robin", h: 25, T: -5 }] });
    };
    const seq = (thin) => [1, 2, 4, 8].map((n) => { const r = build(n, thin); heatChecks.push(r); return -r.flow[0]; });
    const ratios = (fl) => { const d = [Math.abs(fl[0] - fl[1]), Math.abs(fl[1] - fl[2]), Math.abs(fl[2] - fl[3])]; return [d[0] / d[1], d[1] / d[2]]; };
    const ft = seq(true), fn = seq(false), rt = ratios(ft), rn = ratios(fn);
    notes.heatBridge = { flowsThin: ft, flowsNoMembrane: fn, ratiosThin: rt, ratiosNoMembrane: rn, membraneAspect: [200, 100, 50, 25] };
    checkBool("heat thermal bridge with a 0.5 mm layer (cell aspect 200 .. 25): the flow converges (successive differences fall by >= 2) at the rate of the same mesh sequence without the layer", rt[0] > 2 && rt[1] > 2 && rt[1] > 0.8 * rn[1] && rt[0] > 0.8 * rn[0], `thin ${ft.map((f) => f.toFixed(4)).join(" ")} ratios ${rt.map((v) => v.toFixed(2)).join(" ")}; without ${rn.map((v) => v.toFixed(2)).join(" ")}`);
  }
  // transient: a huge step equals the steady state; late time reaches the new steady state
  {
    const inp = wallInput([0.2], [1.0], 8, 8, 25, 20, 0, 1, 1), rc = new Float64Array(inp.k.length).fill(2e6), st = solveSteady(inp);
    const s1 = createTransient(inp, rc, 1e14, 20); stepTransient(s1);
    let dd = 0; for (let i = 0; i < st.T.length; i++) dd = Math.max(dd, Math.abs(s1.T[i] - st.T[i])); check("heat transient: one huge implicit step = steady solution (max dT / 20 K)", dd / 20, 0, 1e-6, 1);
    const s2 = createTransient(inp, rc, 600, 20); s2.setBoundary("int", 0); let first = 0; for (let n = 0; n < 4000; n++) { s2.step(); if (n === 0) first = s2.T[4]; }
    check("heat transient: late time -> the steady state of the new boundary temperatures (0 C both sides): max |T|", Math.max(...Array.from(s2.T).map(Math.abs)), 0, 1e-6, 1);
    checkBool("heat transient: the first step changes the middle only a little", first < 20 && first > 19.9, String(first));
  }
  const cmax = Math.max(...heatChecks.map((h) => h.conservationError));
  check("heat: flux conservation (sum of boundary flows / largest flow), worst over all heat problems", cmax, 0, 1e-9, 1);
})();

// ---------------------------------------------------------------------------------------------------------------------------------------
// WORKER PROTOCOL
// ---------------------------------------------------------------------------------------------------------------------------------------
async function worker() {
  const prepare = { module: pathToFileURL(join(HERE, "_fea_dummy_prepare.mjs")).href, fn: "buildFeModel" };
  const spec = { span: 3, n: 3, P: 1200 }, sec = rectSection(0.2, 0.4), tipExpected = -1200 * 27 / (3 * E * 1.0667e-3);
  const main = createFeaClient(null, { mainThread: true });
  checkBool("client without Workers runs in 'main' mode", main.mode === "main");
  const fr = []; const res = await main.solve("structure", spec, { prepare, onProgress: (f, s) => fr.push([f, s]) });
  check("client main-thread fallback + prepare hook (dummy mesh module): cantilever tip deflection", res.cases[0].u[6 * 3 + 2], tipExpected, 1e-9);
  checkBool("client fallback reports progress 0 -> 1 in order", fr.length > 3 && fr.every((v, i) => i === 0 || v[0] >= fr[i - 1][0] - 1e-12) && fr[fr.length - 1][0] === 1, `${fr.length} reports`);
  // cancel on the main thread
  const big = plateMesh(40, 40, 8, 8, 0.2, 0.2); for (let j = 0; j <= 40; j++) for (let i = 0; i <= 40; i++) if (i === 0 || j === 0 || i === 40 || j === 40) for (let c = 0; c < 6; c++) big.fixed[6 * big.id(i, j) + c] = 1;
  const bigModel = { nodes: big.nodes, frames: [], shells: big.shells, springs: [], supports: [], fixed: big.fixed, loadCases: [normalPressure(big, -1000)], combinations: [] };
  const p = main.solve("structure", bigModel, { onProgress: (f) => { if (f > 0.14) p.cancel(); } });
  let err = null; try { await p; } catch (e) { err = e; } checkBool("client fallback: cancel() rejects with cancelled = true", err && err.cancelled === true, err ? err.message : "resolved");
  const hres = await main.solve("heat", wallInput([0.2], [1.0], 4, 8, 25, 20, 0), {}); check("client heat job: flow", -hres.flow[0], 20 / (1 / 8 + 0.2 + 1 / 25), 1e-9);
  // a Worker in a worker_thread: shim of the browser Worker class
  const workerUrl = pathToFileURL(join(FEA, "worker.js")).href, shim = join(HERE, "_fea_worker_shim.mjs");
  globalThis.Worker = class { constructor(url) { this.w = new NodeWorker(shim, { workerData: { worker: url } }); this.w.on("message", (d) => { if (d && d.type === "ready") return; if (this.onmessage) this.onmessage({ data: d }); }); this.w.on("error", (e) => { if (this.onerror) this.onerror({ message: String(e) }); }); } postMessage(m, t) { this.w.postMessage(m, t); } terminate() { this.w.terminate(); } };
  const cl = createFeaClient(workerUrl);
  checkBool("client with a Worker runs in 'worker' mode", cl.mode === "worker");
  const prog = []; const t0 = Date.now(); const wr = await cl.solve("structure", spec, { prepare, onProgress: (f, s) => prog.push([f, s]) });
  check("worker: result of the cantilever (typed arrays arrive, prepare hook ran in the worker)", wr.cases[0].u[6 * 3 + 2], tipExpected, 1e-9);
  checkBool("worker: u is a Float64Array and progress messages arrived", wr.cases[0].u instanceof Float64Array && prog.length >= 1, `${prog.length} progress messages, ${Date.now() - t0} ms`);
  // cancel latency in the worker on a model that takes seconds
  const perf = plateMesh(60, 50, 12, 10, 0.2, 0.2); for (let j = 0; j <= 50; j++) for (let i = 0; i <= 60; i++) if (i === 0 || j === 0 || i === 60 || j === 50) for (let c = 0; c < 6; c++) perf.fixed[6 * perf.id(i, j) + c] = 1;
  const bigW = { nodes: perf.nodes, frames: [], shells: perf.shells, springs: [], supports: [], fixed: perf.fixed, loadCases: [normalPressure(perf, -1000)], combinations: [] };
  let tc = 0, tFirst = 0;
  const pc = cl.solve("structure", bigW, { onProgress: (f, s) => { if (!tFirst && s === "factor" && f > 0.2) { tFirst = Date.now(); tc = Date.now(); pc.cancel(); } } });
  err = null; try { await pc; } catch (e) { err = e; } const latency = Date.now() - tc;
  checkBool(`worker: cancel during the factorisation is seen (cancelled = true) within 250 ms (measured ${latency} ms)`, tc > 0 && err && err.cancelled === true && latency < 250, err ? err.message : "resolved");
  notes.cancelLatencyMs = latency;
  const mech = { nodes: Float64Array.from([0, 0, 0, 3, 0, 0]), frames: [{ id: 0, n1: 0, n2: 1, E, G, A: sec.A, Iy: sec.Iy, Iz: sec.Iz, J: sec.J, Asy: 0, Asz: 0, zAxis: null, releases: null, rho: 0, tag: "a" }], shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 0, 0, 0] }], loadCases: [{ id: "a", nodal: [{ node: 1, f: [0, 0, -1, 0, 0, 0] }] }], combinations: [] };
  err = null; try { await cl.solve("structure", mech); } catch (e) { err = e; } checkBool("worker: a mechanism comes back as an error with mechanism = true and a node", err && err.mechanism === true && Number.isInteger(err.node), err ? err.message.slice(0, 100) : "resolved");
  cl.terminate();
  delete globalThis.Worker;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
const finish = async () => {
  try { await worker(); } catch (e) { fails.push("worker section threw: " + String(e && e.stack || e).slice(0, 400)); }
  let eq = 0, rs = 0, bk = 0, en = 0, nsets = 0, worstName = "", rsName = "";
  for (const { r, name } of solved) for (const s of [...r.cases, ...r.combos]) { nsets++; if (s.equilibriumError > eq) { eq = s.equilibriumError; worstName = name; } if (s.residual > rs) { rs = s.residual; rsName = name; } bk = Math.max(bk, s.backwardError); if (s.energy > 0) en = Math.max(en, s.energyError); }
  check(`all ${solved.length} solved models (${nsets} load cases and combinations): worst equilibrium error [${worstName}]`, eq, 0, 1e-9, 1);
  check("all solved models: worst normwise backward error |K u - f| / (|K||u| + |f|)", bk, 0, 1e-12, 1);
  check(`all solved models: worst relative residual |K u - f| / |f| [${rsName}] (limit 1e-8: |K||u| >> |f| for L/t = 1000 plates)`, rs, 0, 1e-8, 1);
  check("all solved models: worst |strain energy - 0.5 u.f| / energy", en, 0, 1e-9, 1);
  const w = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(w("check", 112) + w("computed", 14) + w("exact", 14) + w("rel.err", 10) + w("tol", 9) + "pass");
  for (const r of rows) console.log(w(r.name, 112) + w(typeof r.c === "number" ? fmt(r.c) : "", 14) + w(typeof r.e === "number" ? fmt(r.e) : "", 14) + w(typeof r.err === "number" ? r.err.toExponential(2) : "", 10) + w(typeof r.tol === "number" ? r.tol : "", 9) + (r.pass ? "ok" : "FAIL") + (typeof r.c === "string" && r.c ? "   " + r.c : ""));
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", checks: rows.length, passed: rows.filter((r) => r.pass).length, notes, fails }, null, 2));
  process.exit(pass ? 0 : 1);
};
finish().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
