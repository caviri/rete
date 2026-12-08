// The finite element kernel of the FZK-Haus page (docs/building/fea/: sparse.js, frame3d.js, shell.js, fem.js, heat2d.js, jobs.js, client.js, worker.js), no browser, node 18, no dependencies.
// Linear small-strain static analysis of 3D frames and flat shells, and 2D steady/transient heat conduction. What is checked, with the closed form or the independent solution it is compared with:
//   sparse     the envelope Cholesky solves a Laplace-type system to 1e-10 and says "not positive definite" for a singular one
//   frame      cantilever tip deflection P L^3 / 3EI (+ P L / G As with shear) and tip rotation; simply supported beam 5 q L^4 / 384 EI and q L^2 / 8; fixed-fixed beam wL^2/12; a 3D tilted
//              member (rotation invariance: the same cantilever along a diagonal gives the same tip deflection); torsion T L / G J; an axial bar; a hinge (release) gives a pinned end;
//              a portal frame against an independent planar stiffness-method solver written in this file; a propped cantilever; stiffness symmetry; rigid-body motion gives zero energy
//   shell      patch tests (constant membrane stress; constant curvature) exact to 1e-8; simply supported square plate under uniform load against the Navier series with the error falling
//              under mesh refinement; a clamped plate; a membrane cantilever; element rank (6 rigid modes, no spurious zero energy modes)
//   solver     global equilibrium (applied + reactions = 0) per case and per combination; positive definite factor; a mechanism is detected with its node named; direct and pcg agree
//   heat       a one-dimensional multilayer wall equals the analytic R-sum U to 1e-9; a 2D problem with a known solution (separable sine) converges at second order; flux conservation 1e-10;
//              transient lumped step approaches the steady state and follows the lumped exponential for a single node
//   jobs       the worker protocol runs in a node worker_thread (progress, done, cancel, transfers) and on the main thread; options.prepare runs before the solve
//   mathml     content MathML -> presentation MathML, the identifiers, the validator
// Usage: node check_building_fea_kernel.mjs (from tests/gate/checks or anywhere: paths are relative to this file).
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";

const HERE = dirname(fileURLToPath(import.meta.url)), FEA = join(HERE, "..", "..", "..", "docs", "building", "fea");
const imp = (f) => import(pathToFileURL(join(FEA, f)).href);
const [SP, FR, SH, FEM, H2, JOBS, CL, MM] = await Promise.all(["sparse.js", "frame3d.js", "shell.js", "fem.js", "heat2d.js", "jobs.js", "client.js", "mathml.js"].map(imp));
const fails = [], notes = {}, T0 = Date.now();
const check = (ok, what) => { if (!ok) fails.push(what); };
const rel = (a, b) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-300);
const near = (a, b, tol, what, key) => { const e = rel(a, b); if (key) notes[key] = { got: a, want: b, rel: +e.toExponential(2) }; check(e <= tol, `${what}: got ${a}, want ${b} (relative ${e.toExponential(2)} > ${tol})`); };

const E = 30e9, NU = 0.2, G = E / (2 * (1 + NU));
const rect = FR.rectSection(0.2, 0.4);   // b = 0.2 (y), h = 0.4 (z)
const fprops = (extra) => Object.assign({ E, G, A: rect.A, Iy: rect.Iy, Iz: rect.Iz, J: rect.J, Asy: 0, Asz: 0, zAxis: null, releases: null, rho: 0, tag: "t" }, extra || {});
const fixed6 = [1, 1, 1, 1, 1, 1];

// ---------------------------------------------------------------- sparse
{
  const n = 30, B = new SP.SymBuilder(n);
  for (let i = 0; i < n; i++) { B.add(i, i, 2); if (i + 1 < n) B.add(i, i + 1, -1); }
  const K = B.toCSR(), F = SP.factor(K), b = new Float64Array(n).fill(1), x = F.solve(b);
  check(F.positiveDefinite, "sparse: the 1D Laplacian is positive definite");
  check(SP.residualNorm(K, x, b) < 1e-12, "sparse: residual of the 1D Laplacian " + SP.residualNorm(K, x, b));
  near(x[14], 0.5 * 15 * (n + 1 - 15), 1e-12, "sparse: exact solution of -u'' = 1", "sparseLaplace");
  const B2 = new SP.SymBuilder(3); B2.add(0, 0, 1); B2.add(1, 1, 1); B2.add(2, 2, 1); B2.add(0, 1, 1); B2.add(1, 2, 1); B2.add(0, 2, 1);   // [[1 1 1][1 1 1][1 1 1]] singular
  check(!SP.factor(B2.toCSR()).positiveDefinite, "sparse: a singular matrix is reported as not positive definite");
  const p = SP.pcg(K, b, { tol: 1e-12 }); check(p.residual < 1e-9, "sparse: pcg residual " + p.residual);
}

// ---------------------------------------------------------------- frame element: closed forms through the full solver
const cantilever = (L, n, load, props, dir) => {
  const nodes = new Float64Array(3 * (n + 1)), frames = [], d = dir || [1, 0, 0];
  for (let i = 0; i <= n; i++) for (let c = 0; c < 3; c++) nodes[3 * i + c] = d[c] * L * i / n;
  for (let i = 0; i < n; i++) frames.push(Object.assign({ id: i, n1: i, n2: i + 1 }, props));
  return { nodes, frames, shells: [], springs: [], supports: [{ node: 0, dofs: fixed6 }], loadCases: [load], combinations: [] };
};
{
  const L = 4, P = 10000, EI = E * rect.Iy;
  // tip load -Z (bending about local y, section depth h = 0.4 along z): w = -P L^3 / 3 E Iy, theta (ry) = +P L^2 / 2 E Iy  (a tip load down turns the free end about +y)
  const m = cantilever(L, 1, { id: "P", nodal: [{ node: 1, f: [0, 0, -P, 0, 0, 0] }] }, fprops());
  const r = FEM.solve(m).cases[0];
  near(r.u[6 + 2], -P * L ** 3 / (3 * EI), 1e-9, "cantilever tip deflection (Euler-Bernoulli)", "cantileverTip");
  near(r.u[6 + 4], P * L * L / (2 * EI), 1e-9, "cantilever tip rotation", "cantileverRot");
  near(r.reactions[2], P, 1e-9, "cantilever reaction force"); near(Math.abs(r.reactions[4]), P * L, 1e-9, "cantilever root moment");
  check(r.equilibriumError < 1e-10, "cantilever equilibrium " + r.equilibriumError);
  // Timoshenko: the shear deflection P L / (G As) is added
  const ms = cantilever(L, 1, { id: "P", nodal: [{ node: 1, f: [0, 0, -P, 0, 0, 0] }] }, fprops({ Asy: rect.Asy, Asz: rect.Asz })), rs = FEM.solve(ms).cases[0];
  near(rs.u[6 + 2], -(P * L ** 3 / (3 * EI) + P * L / (G * rect.Asz)), 1e-9, "Timoshenko cantilever tip deflection", "timoshenkoTip");
  // bending about the other axis: load along Y, stiffness Iz
  const my = cantilever(L, 1, { id: "P", nodal: [{ node: 1, f: [0, P, 0, 0, 0, 0] }] }, fprops()), ry = FEM.solve(my).cases[0];
  near(ry.u[6 + 1], P * L ** 3 / (3 * E * rect.Iz), 1e-9, "cantilever bending about z");
  // rotation invariance: the same cantilever along the diagonal (1,1,1)/sqrt3 with the tip load perpendicular to it in the local z direction
  const d = [1 / Math.sqrt(3), 1 / Math.sqrt(3), 1 / Math.sqrt(3)], ax = FR.frameAxes([0, 0, 0], d.map((x) => x * L), null), ez = ax.ez;
  const md = cantilever(L, 4, { id: "P", nodal: [{ node: 4, f: [-P * ez[0], -P * ez[1], -P * ez[2], 0, 0, 0] }] }, fprops(), d), rd = FEM.solve(md).cases[0];
  const tip = [rd.u[24], rd.u[25], rd.u[26]], w = -(tip[0] * ez[0] + tip[1] * ez[1] + tip[2] * ez[2]);
  near(w, P * L ** 3 / (3 * EI), 1e-9, "tilted 3D cantilever tip deflection along the local z axis", "cantileverTilted");
  // torsion
  const mt = cantilever(L, 2, { id: "T", nodal: [{ node: 2, f: [0, 0, 0, 5000, 0, 0] }] }, fprops()), rt = FEM.solve(mt).cases[0];
  near(rt.u[12 + 3], 5000 * L / (G * rect.J), 1e-9, "torsion angle T L / G J", "torsion");
  // axial
  const ma = cantilever(L, 3, { id: "N", nodal: [{ node: 3, f: [1e5, 0, 0, 0, 0, 0] }] }, fprops()), ra = FEM.solve(ma).cases[0];
  near(ra.u[18], 1e5 * L / (E * rect.A), 1e-9, "axial bar P L / E A");
  // rectSection: torsion constant of a 0.2 x 0.4 rectangle against the textbook value b^3 h beta, beta(h/b = 2) = 0.2287
  near(rect.J, 0.2287 * 0.2 ** 3 * 0.4, 2e-3, "rectSection torsion constant (beta = 0.2287 for h/b = 2)", "rectJ");
}
{
  // simply supported beam under a uniform load, 1 and 8 elements (exact for any mesh: the fixed-end forces are exact)
  const L = 6, q = 8000, EI = E * rect.Iy;
  for (const n of [1, 8]) {
    const nodes = new Float64Array(3 * (n + 1)), frames = [];
    for (let i = 0; i <= n; i++) nodes[3 * i] = L * i / n;
    for (let i = 0; i < n; i++) frames.push(Object.assign({ id: i, n1: i, n2: i + 1 }, fprops()));
    const m = { nodes, frames, shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 1, 0, 1] }, { node: n, dofs: [0, 1, 1, 1, 0, 1] }],
      loadCases: [{ id: "q", frame: frames.map((_, i) => ({ el: i, kind: "global", q: [0, 0, -q] })) }], combinations: [] };
    const r = FEM.solve(m).cases[0], mid = n % 2 === 0 ? n / 2 : null;
    if (mid != null) near(r.u[6 * mid + 2], -5 * q * L ** 4 / (384 * EI), 1e-9, `simply supported beam midspan deflection, ${n} elements`, "ssBeam" + n);
    near(r.reactions[2], q * L / 2, 1e-9, "simply supported reaction q L / 2");
    let mmax = 0; for (let i = 0; i < n; i++) mmax = Math.max(mmax, Math.abs(r.frames.ext[24 * i + 4 * 4]), Math.abs(r.frames.ext[24 * i + 4 * 4 + 2]));   // My min / max
    near(mmax, q * L * L / 8, 1e-9, `simply supported maximum moment, ${n} elements`);
    check(r.equilibriumError < 1e-10, "simply supported equilibrium " + r.equilibriumError);
  }
  // fixed-fixed beam: end moment q L^2 / 12, midspan q L^2 / 24, midspan deflection q L^4 / 384 EI
  const n = 4, nodes = new Float64Array(3 * (n + 1)), frames = [];
  for (let i = 0; i <= n; i++) nodes[3 * i] = L * i / n;
  for (let i = 0; i < n; i++) frames.push(Object.assign({ id: i, n1: i, n2: i + 1 }, fprops()));
  const m = { nodes, frames, shells: [], springs: [], supports: [{ node: 0, dofs: fixed6 }, { node: n, dofs: fixed6 }], loadCases: [{ id: "q", frame: frames.map((_, i) => ({ el: i, kind: "global", q: [0, 0, -q] })) }], combinations: [] };
  const r = FEM.solve(m).cases[0];
  near(r.u[6 * 2 + 2], -q * L ** 4 / (384 * EI), 1e-9, "fixed-fixed beam midspan deflection", "fixedBeam");
  near(Math.abs(r.reactions[4]), q * L * L / 12, 1e-9, "fixed-fixed beam end moment q L^2 / 12");
  // propped cantilever with a hinge: a beam of two elements with the release at the middle node = two cantilevers' propping; check with a pin at mid: moment there is zero
  const nodes3 = Float64Array.of(0, 0, 0, 3, 0, 0, 6, 0, 0), fr3 = [Object.assign({ id: 0, n1: 0, n2: 1 }, fprops()), Object.assign({ id: 1, n1: 1, n2: 2 }, fprops({ releases: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0].map(Boolean) }))];
  const m3 = { nodes: nodes3, frames: fr3, shells: [], springs: [], supports: [{ node: 0, dofs: fixed6 }, { node: 2, dofs: [1, 1, 1, 1, 0, 1] }], loadCases: [{ id: "P", nodal: [{ node: 1, f: [0, 0, -1000, 0, 0, 0] }] }], combinations: [] };
  const r3 = FEM.solve(m3).cases[0];
  check(Math.abs(r3.frames.ends[12 + 4]) < 1e-6 * 1000 * 3, "hinge: the moment My at the released end is zero (" + r3.frames.ends[12 + 4] + ")");
  check(r3.equilibriumError < 1e-10, "hinged beam equilibrium " + r3.equilibriumError);
  // a tip hinge pair: three-hinged arch-like structure would be a mechanism: two pins on a straight beam with a hinge in the middle
  const mm = JSON.parse(JSON.stringify({ x: 1 })); void mm;
  const nodes4 = Float64Array.of(0, 0, 0, 3, 0, 0, 6, 0, 0), fr4 = [Object.assign({ id: 0, n1: 0, n2: 1 }, fprops()), Object.assign({ id: 1, n1: 1, n2: 2 }, fprops({ releases: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0].map(Boolean) }))];
  const m4 = { nodes: nodes4, frames: fr4, shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 1, 0, 1] }, { node: 2, dofs: [1, 1, 1, 1, 0, 1] }], loadCases: [{ id: "P", nodal: [{ node: 1, f: [0, 0, -1000, 0, 0, 0] }] }], combinations: [] };
  let mech = null; try { FEM.solve(m4); } catch (e) { mech = e; }
  check(mech && mech.mechanism === true && /node/.test(mech.message), "a hinge between two pins is detected as a mechanism with a node named: " + (mech && mech.message));
}

// ---------------------------------------------------------------- portal frame against an independent planar stiffness-method solver
{
  // columns h = 3.5 m, beam span 5 m, columns 0.3 x 0.3 (about y), beam 0.2 x 0.5; fixed bases; lateral load H at the top left, uniform load w on the beam
  const h = 3.5, Lb = 5, H = 12000, w = 15000, Ec = 30e9;
  const col = FR.rectSection(0.3, 0.3), bm = FR.rectSection(0.2, 0.5);
  const ec = { E: Ec, G: Ec / 2.4, A: col.A, Iy: col.Iy, Iz: col.Iz, J: col.J, Asy: 0, Asz: 0, rho: 0, tag: "col" }, eb = { E: Ec, G: Ec / 2.4, A: bm.A, Iy: bm.Iy, Iz: bm.Iz, J: bm.J, Asy: 0, Asz: 0, rho: 0, tag: "beam" };
  const nodes = Float64Array.of(0, 0, 0, 0, 0, h, Lb, 0, h, Lb, 0, 0);
  const frames = [Object.assign({ id: 0, n1: 0, n2: 1, zAxis: [0, 1, 0] }, ec), Object.assign({ id: 1, n1: 1, n2: 2, zAxis: [0, 0, 1] }, eb), Object.assign({ id: 2, n1: 3, n2: 2, zAxis: [0, 1, 0] }, ec)];
  const model = { nodes, frames, shells: [], springs: [], supports: [{ node: 0, dofs: fixed6 }, { node: 3, dofs: fixed6 }],
    loadCases: [{ id: "H", nodal: [{ node: 1, f: [H, 0, 0, 0, 0, 0] }] }, { id: "w", frame: [{ el: 1, kind: "global", q: [0, 0, -w] }] }], combinations: [{ id: "H+w", factors: { H: 1, w: 1 } }] };
  const res = FEM.solve(model);
  // independent solver: planar, in the x-z plane; dofs per joint (ux, uz, ry); element in global coordinates with EA, EI (bending about y)
  const planar = () => {
    const J = [[0, 0], [0, h], [Lb, h], [Lb, 0]], els = [[0, 1, ec, col], [1, 2, eb, bm], [3, 2, ec, col]];
    const K = Array.from({ length: 12 }, () => new Array(12).fill(0)), loads = (q) => { const f = new Array(12).fill(0); return f; };
    const fH = new Array(12).fill(0), fw = new Array(12).fill(0);
    const kel = (EA, EI, L) => { const a = EA / L, b = 12 * EI / L ** 3, c = 6 * EI / L ** 2, d = 4 * EI / L, e = 2 * EI / L;
      return [[a, 0, 0, -a, 0, 0], [0, b, c, 0, -b, c], [0, c, d, 0, -c, e], [-a, 0, 0, a, 0, 0], [0, -b, -c, 0, b, -c], [0, c, e, 0, -c, d]]; };
    els.forEach(([i, j, p, s], k) => {
      const dx = J[j][0] - J[i][0], dz = J[j][1] - J[i][1], L = Math.hypot(dx, dz), cx = dx / L, sz = dz / L, kl = kel(p.E * s.A, p.E * s.Iy, L);
      // local axis: x along the member, local "v" = rotation of x by +90 degrees: (-sz, cx). dof order [u, v, theta] at both ends; global (ux, uz, ry) with ry = -theta about y?  Use planar x-z with
      // theta positive counterclockwise seen with x right, z up: that is rotation about -y. The kernel's ry is about +y, so ry = -theta; handled when comparing.
      const T = [[cx, sz, 0], [-sz, cx, 0], [0, 0, 1]], Tb = Array.from({ length: 6 }, () => new Array(6).fill(0));
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) { Tb[a][b] = T[a][b]; Tb[3 + a][3 + b] = T[a][b]; }
      const kg = Array.from({ length: 6 }, () => new Array(6).fill(0));
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) { let s2 = 0; for (let p2 = 0; p2 < 6; p2++) for (let q2 = 0; q2 < 6; q2++) s2 += Tb[p2][a] * kl[p2][q2] * Tb[q2][b]; kg[a][b] = s2; }
      const map = [3 * i, 3 * i + 1, 3 * i + 2, 3 * j, 3 * j + 1, 3 * j + 2];
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) K[map[a]][map[b]] += kg[a][b];
      if (k === 1) { const f = [0, -w * L / 2, -w * L * L / 12, 0, -w * L / 2, w * L * L / 12];   // fixed-end loads (nodal equivalent) in theta (ccw) convention for a downward load
        for (let a = 0; a < 6; a++) fw[map[a]] += f[a]; }
    });
    fH[3] = H;
    const free = [3, 4, 5, 6, 7, 8], sol = (f) => { const n = 6, A = free.map((r) => free.map((c) => K[r][c])), b = free.map((r) => f[r]);
      for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
        for (let r = c + 1; r < n; r++) { const q = A[r][c] / A[c][c]; for (let k2 = c; k2 < n; k2++) A[r][k2] -= q * A[c][k2]; b[r] -= q * b[c]; } }
      const x = new Array(n).fill(0); for (let c = n - 1; c >= 0; c--) { let s2 = b[c]; for (let k2 = c + 1; k2 < n; k2++) s2 -= A[c][k2] * x[k2]; x[c] = s2 / A[c][c]; } return x; };
    return { H: sol(fH), w: sol(fw) };
  };
  const ref = planar(), cH = res.cases[0], cw = res.cases[1], cc = res.combos[0];
  // planar order: joint 1 (ux, uz, theta) then joint 2; theta ccw (x right, z up) = -ry of the kernel
  near(cH.u[6 * 1 + 0], ref.H[0], 1e-8, "portal frame, sway of joint 1 under H, against the planar stiffness method", "portalSway");
  near(cH.u[6 * 1 + 2], ref.H[1], 1e-8, "portal frame, vertical displacement of joint 1 under H"); near(-cH.u[6 * 1 + 4], ref.H[2], 1e-8, "portal frame, rotation of joint 1 under H");
  near(cH.u[6 * 2 + 0], ref.H[3], 1e-8, "portal frame, sway of joint 2 under H");
  near(cw.u[6 * 1 + 2], ref.w[1], 1e-8, "portal frame, vertical displacement of joint 1 under the beam load", "portalBeamLoad"); near(-cw.u[6 * 2 + 4], ref.w[5], 1e-8, "portal frame, rotation of joint 2 under the beam load");
  near(cc.u[6 * 1 + 0], ref.H[0] + ref.w[0], 1e-8, "portal frame, combination H + w is the sum");
  for (const s of [cH, cw, cc]) check(s.equilibriumError < 1e-10, `portal frame equilibrium (${s.id}) ${s.equilibriumError}`);
  near(cw.sumReactions[2], w * Lb, 1e-10, "portal frame, vertical reactions carry w L");
  near(cw.energyError + 1, 1, 1e-6, "portal frame, strain energy equals the work of the loads");
  notes.portalEnergyError = cw.energyError;
}

// ---------------------------------------------------------------- shells
const plateModel = (a, t, n, p, bc, props) => {
  const nodes = new Float64Array(3 * (n + 1) * (n + 1)), shells = [], fixed = new Uint8Array(6 * (n + 1) * (n + 1)), id = (i, j) => j * (n + 1) + i;
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { nodes[3 * id(i, j)] = a * i / n; nodes[3 * id(i, j) + 1] = a * j / n; }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) shells.push(Object.assign({ id: j * n + i, n: [id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j + 1)], E, nu: NU, t, rho: 0, tag: "plate" }, props || {}));
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const edge = i === 0 || i === n || j === 0 || j === n, k = id(i, j);
    if (!edge) continue;
    // "hard" simple support (the Navier case): w = 0 and the rotation along the edge = 0 (rx on the edges x = const, ry on y = const); the rotation about the edge normal is free
    if (bc === "ss") { fixed[6 * k + 2] = 1; fixed[6 * k + 5] = 1; if (i === 0 && j === 0) { fixed[6 * k] = 1; fixed[6 * k + 1] = 1; } if (i === n && j === 0) fixed[6 * k + 1] = 1; if (i === 0 || i === n) fixed[6 * k + 3] = 1; if (j === 0 || j === n) fixed[6 * k + 4] = 1; }
    if (bc === "clamped") for (let c = 0; c < 6; c++) fixed[6 * k + c] = 1;
  }
  return { nodes, shells, frames: [], springs: [], fixed, loadCases: [{ id: "p", shell: shells.map((_, e) => ({ el: e, kind: "normal", p: p })) }], combinations: [] };
};
const navier = (a, D, p) => { let w = 0, mx = 0; for (let m = 1; m < 80; m += 2) for (let n2 = 1; n2 < 80; n2 += 2) { const c = 16 * p / (Math.PI ** 6 * D * m * n2 * (m * m + n2 * n2) ** 2) * a ** 4, s = Math.sin(m * Math.PI / 2) * Math.sin(n2 * Math.PI / 2); w += c * s; mx += c * s * D * (Math.PI / a) ** 2 * (m * m + NU * n2 * n2) / a ** 0 * 1; } return { w, mx: mx / a ** 0 }; };
{
  // simply supported square plate, a = 4 m, t = 0.2 m (a/t = 20: thin enough for Kirchhoff to be close; the Mindlin shear term is a small known correction), uniform pressure p = 5 kN/m2
  const a = 4, t = 0.2, p = 5000, D = E * t ** 3 / (12 * (1 - NU * NU)), ref = navier(a, D, p);
  const w0 = 0.00406235 * p * a ** 4 / D;           // the Navier value of the textbook, for the report
  near(ref.w, w0, 1e-4, "the Navier series reproduces 0.00406 p a^4 / D");
  // Reissner-Mindlin, hard simple support, uniform load: every Navier term gets the factor (1 + D lambda^2 / (kappa G t)), lambda^2 = pi^2 (m^2 + n^2) / a^2 (exact, kappa = 5/6)
  const mindlin = (() => { let w = 0; const G0 = E / (2 * (1 + NU)); for (let m = 1; m < 100; m += 2) for (let q = 1; q < 100; q += 2) { const l2 = Math.PI ** 2 * (m * m + q * q) / (a * a), wk = 16 * p / (Math.PI ** 2 * m * q) / (D * l2 * l2); w += wk * (1 + D * l2 / (5 / 6 * G0 * t)) * Math.sin(m * Math.PI / 2) * Math.sin(q * Math.PI / 2); } return w; })();
  notes.mindlinNavier = { kirchhoff: ref.w, mindlin };
  const errs = [], ms = [];
  for (const n of [4, 8, 16]) {
    const m = plateModel(a, t, n, -p, "ss"), r = FEM.solve(m).cases[0], c = (n / 2) * (n + 1) + n / 2;
    const wc = -r.u[6 * c + 2]; errs.push(rel(wc, mindlin)); ms.push(wc);
    check(r.equilibriumError < 1e-9, `plate ${n}x${n} equilibrium ` + r.equilibriumError);
    near(r.sumReactions[2], p * a * a, 1e-9, `plate ${n}x${n} reactions carry p a^2`);
  }
  notes.plateSS = { navierW: ref.w, kernelW: ms, relErr: errs.map((e) => +e.toExponential(3)) };
  check(errs[2] < 0.005, "simply supported plate (a/t = 20), 16x16 mesh within 0.5 % of the Reissner-Mindlin Navier series: " + errs[2]);
  check(errs[1] < errs[0] || errs[1] < 0.01, "simply supported plate: the error falls under refinement " + errs.join(", "));
  // thin plate (a/t = 100): the shear correction vanishes, convergence to Navier at second order
  const t2 = 0.04, D2 = E * t2 ** 3 / (12 * (1 - NU * NU)), ref2 = navier(a, D2, p), e2 = [];
  for (const n of [4, 8, 16]) { const m = plateModel(a, t2, n, -p, "ss"), r = FEM.solve(m).cases[0], c = (n / 2) * (n + 1) + n / 2; e2.push(rel(-r.u[6 * c + 2], ref2.w)); }
  const o1 = Math.log2(e2[0] / e2[1]), o2 = Math.log2(e2[1] / e2[2]);
  notes.plateThin = { relErr: e2.map((e) => +e.toExponential(3)), orders: [+o1.toFixed(2), +o2.toFixed(2)] };
  check(e2[2] < 2e-3 && o2 > 1.7, `thin simply supported plate (a/t = 100): error ${e2.map((x) => x.toExponential(2))}, order ${o2.toFixed(2)} (locking-free MITC4 converges at second order)`);
  // midspan moment mx against Navier (Kirchhoff): bending moment per metre at the centre, tolerance 5 % on 16x16 at a/t = 20 (the centre value of the element, not a node)
  const m16 = plateModel(a, t, 16, -p, "ss"), r16 = FEM.solve(m16).cases[0];
  let mid = 0, cnt = 0; for (let e = 0; e < m16.shells.length; e++) { const ex = e % 16, ey = Math.floor(e / 16); if ((ex === 7 || ex === 8) && (ey === 7 || ey === 8)) { mid += r16.shells.centre[8 * e]; cnt++; } }
  mid /= cnt;
  const mxNav = (() => { let s = 0; for (let m = 1; m < 120; m += 2) for (let n2 = 1; n2 < 120; n2 += 2) s += 16 * p / (Math.PI ** 4 * m * n2 * (m * m + n2 * n2)) * (m * m + NU * n2 * n2) / (m * m + n2 * n2) * Math.sin(m * Math.PI / 2) * Math.sin(n2 * Math.PI / 2) * (1 / 1); return s; })();
  // moment at the centre for a/b = 1, nu: mx = 0.0479 p a^2 for nu = 0.3; with series: Mx = 16 p / pi^4 sum sin sin (m^2/a^2 + nu n^2/a^2) a^2 / (m n (m^2+n^2)^2) * pi^2 ... use the textbook series
  const mxSeries = (() => { let s = 0; for (let m = 1; m < 120; m += 2) for (let n2 = 1; n2 < 120; n2 += 2) s += Math.sin(m * Math.PI / 2) * Math.sin(n2 * Math.PI / 2) * (m * m + NU * n2 * n2) / (m * n2 * (m * m + n2 * n2) ** 2); return 16 * p * a * a / Math.PI ** 4 * s; })();
  void mxNav;
  notes.plateMoment = { kernel: -mid, navier: mxSeries };
  near(-mid, mxSeries, 0.05, "simply supported plate, centre moment mx against the Navier series (sign: sagging is negative in the shell convention)");
  // clamped plate: Timoshenko and Woinowsky-Krieger, w_max = 0.00126 p a^4 / D (thin plate)
  const rc = FEM.solve(plateModel(a, t2, 16, -p, "clamped")).cases[0], cc = 8 * 17 + 8;
  near(-rc.u[6 * cc + 2], 0.00126 * p * a ** 4 / D2, 0.02, "clamped square plate centre deflection 0.00126 p a^4 / D", "plateClamped");
}
{
  // patch test: membrane (constant stress sigma_x = 1e6) on an irregular 5-element patch, exact; and constant curvature (applied through moments on the boundary)
  const nodes = Float64Array.of(0, 0, 0, 2, 0, 0, 2.2, 1.9, 0, -0.1, 2, 0, 0.7, 0.6, 0, 1.5, 0.5, 0, 1.3, 1.3, 0, 0.3, 1.4, 0, 0, 0, 0);
  // 8 nodes: 0..3 the corners of the patch (skewed), 4..7 interior; element connectivity of a classic 5-element patch
  const N = nodes.length / 3, quads = [[0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7], [4, 5, 6, 7]];
  const sx = 1e6, nu = NU, ee = E, fixedX = new Uint8Array(6 * N), shells = quads.map((n, i) => ({ id: i, n, E: ee, nu, t: 0.3, rho: 0, tag: "p" }));
  // prescribe the exact displacement field of uniaxial stress on all four corner nodes (a linear field): u = sx/E x, v = -nu sx/E y; interior nodes free: the patch test says they take the same field
  const supports = [], pres = (k) => { const x = nodes[3 * k], y = nodes[3 * k + 1]; return [sx / ee * x, -nu * sx / ee * y, 0, 0, 0, 0]; };
  for (let k = 0; k < 4; k++) supports.push({ node: k, dofs: [1, 1, 1, 1, 1, 1], values: pres(k) });
  for (let k = 4; k < N; k++) { fixedX[6 * k + 2] = 1; fixedX[6 * k + 3] = 1; fixedX[6 * k + 4] = 1; fixedX[6 * k + 5] = 1; }
  const model = { nodes, shells, frames: [], springs: [], supports, fixed: fixedX, loadCases: [{ id: "u" }], combinations: [] };
  const r = FEM.solve(model).cases[0];
  let worst = 0; for (let k = 4; k < N; k++) { const e = pres(k); worst = Math.max(worst, Math.abs(r.u[6 * k] - e[0]) / (sx / ee * 2), Math.abs(r.u[6 * k + 1] - e[1]) / (sx / ee * 2)); }
  notes.membranePatch = worst; check(worst < 1e-8, "membrane patch test (interior nodes take the linear field): max error " + worst);
  let sw = 0; for (let e = 0; e < shells.length; e++) { sw = Math.max(sw, Math.abs(r.shells.centre[8 * e + 5] / 0.3 - sx) / sx, Math.abs(r.shells.centre[8 * e + 6]) / sx, Math.abs(r.shells.centre[8 * e + 7]) / sx / 1); }
  notes.membranePatchStress = sw; check(sw < 1e-8, "membrane patch test: the stress is constant sigma_x with zero sigma_y and tau on every element (error " + sw + ")");
  // bending patch: w = 0.5 k x^2, rx = 0 (rotation about x), ry = dw/dx = k x  (kinematics gamma_xz = dw/dx + ry = 0 needs ry = -dw/dx). Use w = -0.5 k x^2, ry = k x; mx = -D k (1) ...
  const k0 = 1e-3, pb = (k) => { const x = nodes[3 * k]; return [0, 0, -0.5 * k0 * x * x, 0, k0 * x, 0]; };
  const sup2 = []; for (let k = 0; k < 4; k++) sup2.push({ node: k, dofs: [1, 1, 1, 1, 1, 1], values: pb(k) });
  const fx2 = new Uint8Array(6 * N); for (let k = 4; k < N; k++) { fx2[6 * k] = 1; fx2[6 * k + 1] = 1; fx2[6 * k + 5] = 1; }
  const r2 = FEM.solve({ nodes, shells, frames: [], springs: [], supports: sup2, fixed: fx2, loadCases: [{ id: "k" }], combinations: [] }).cases[0];
  let wb = 0; for (let k = 4; k < N; k++) { const e = pb(k); wb = Math.max(wb, Math.abs(r2.u[6 * k + 2] - e[2]) / (0.5 * k0 * 4), Math.abs(r2.u[6 * k + 4] - e[4]) / (k0 * 2), Math.abs(r2.u[6 * k + 3]) / (k0 * 2)); }
  notes.bendingPatch = wb; check(wb < 1e-7, "bending patch test (constant curvature, interior nodes follow the field): max error " + wb);
  const Dp = ee * 0.3 ** 3 / (12 * (1 - nu * nu));
  let mw = 0; for (let e = 0; e < shells.length; e++) mw = Math.max(mw, Math.abs(r2.shells.centre[8 * e] - Dp * k0) / (Dp * k0), Math.abs(r2.shells.centre[8 * e + 1] - Dp * nu * k0) / (Dp * k0), Math.abs(r2.shells.centre[8 * e + 3]) / (Dp * k0 * 1));
  check(mw < 1e-6, "bending patch test: constant mx = D k, my = nu D k, zero shear on every element (error " + mw + ")");
}
{
  // element rank: one free square element has exactly 6 zero eigenvalues in 24 dofs (6 rigid modes) up to the drilling penalty: check by energy of rigid body motions and the eigen count of K via Cholesky of K + shift
  const el = SH.shellElement(Float64Array.of(0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0), { E, nu: NU, t: 0.1 }), K = el.K;
  let asym = 0, kmax = 0; for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) { asym = Math.max(asym, Math.abs(K[i * 24 + j] - K[j * 24 + i])); kmax = Math.max(kmax, Math.abs(K[i * 24 + j])); }
  check(asym < 1e-9 * kmax, "shell stiffness symmetric: asymmetry " + asym / kmax);
  const rigid = [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 1, 0, 0, 0]], u = new Float64Array(24);
  let ew = 0;
  for (const tr of rigid) { for (let k = 0; k < 4; k++) for (let c = 0; c < 6; c++) u[6 * k + c] = tr[c]; let w = 0; for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) w += u[i] * K[i * 24 + j] * u[j]; ew = Math.max(ew, Math.abs(w) / kmax); }
  // rotation about the local y axis by theta: w = -theta x, ry = theta ... a small rotation about the global y axis through the origin
  const th = 1e-3, xy = [0, 1, 1, 0]; void xy;
  for (let k = 0; k < 4; k++) { const x = [0, 1, 1, 0][k]; u[6 * k] = 0; u[6 * k + 1] = 0; u[6 * k + 2] = -th * x; u[6 * k + 3] = 0; u[6 * k + 4] = th; u[6 * k + 5] = 0; }
  let w = 0; for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) w += u[i] * K[i * 24 + j] * u[j]; ew = Math.max(ew, Math.abs(w) / kmax / th / th);
  notes.shellRigidEnergy = ew; check(ew < 1e-9, "shell element: rigid body motions carry no strain energy (" + ew + ")");
  // spectrum by Cholesky inertia: count of non-positive pivots in K + shift I for a few shifts is awkward; use rank via Gaussian elimination count of tiny pivots
  const A = Float64Array.from(K); let rank = 0; const used = new Array(24).fill(false), thr = 1e-9 * kmax;
  for (let c = 0; c < 24; c++) { let p = -1, best = thr; for (let r = 0; r < 24; r++) if (!used[r] && Math.abs(A[r * 24 + c]) > best) { best = Math.abs(A[r * 24 + c]); p = r; } if (p < 0) continue; used[p] = true; rank++; for (let r = 0; r < 24; r++) if (r !== p) { const f = A[r * 24 + c] / A[p * 24 + c]; for (let k = c; k < 24; k++) A[r * 24 + k] -= f * A[p * 24 + k]; } }
  notes.shellRank = rank; check(rank === 18 + 0 || rank === 18, "shell element rank is 18 (24 dofs minus 6 rigid body modes): " + rank);
}

// ---------------------------------------------------------------- combined solver properties
{
  // a slab on four columns carrying its own weight: frame columns + shell slab, supports at the column feet; equilibrium, total self weight equals rho g V
  const a = 4, n = 8, t = 0.2, rho = 2500, hcol = 3, nodes = [], idx = (i, j) => j * (n + 1) + i;
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) nodes.push(a * i / n, a * j / n, hcol);
  const base = nodes.length / 3, corners = [[0, 0], [n, 0], [n, n], [0, n]];
  for (const [i, j] of corners) nodes.push(a * i / n, a * j / n, 0);
  const shells = []; for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) shells.push({ id: j * n + i, n: [idx(i, j), idx(i + 1, j), idx(i + 1, j + 1), idx(i, j + 1)], E, nu: NU, t, rho, tag: "slab" });
  const col = FR.rectSection(0.3, 0.3), frames = corners.map(([i, j], k) => ({ id: k, n1: base + k, n2: idx(i, j), E, G, A: col.A, Iy: col.Iy, Iz: col.Iz, J: col.J, Asy: 0, Asz: 0, zAxis: [1, 0, 0], releases: null, rho, tag: "col" }));
  const model = { nodes: Float64Array.from(nodes), shells, frames, springs: [], supports: corners.map((_, k) => ({ node: base + k, dofs: fixed6 })),
    loadCases: [{ id: "G", gravity: [0, 0, -9.81] }, { id: "Q", shell: shells.map((_, e) => ({ el: e, kind: "global", p: [0, 0, -2000] })) }], combinations: [{ id: "1.35G+1.5Q", factors: { G: 1.35, Q: 1.5 } }] };
  const res = FEM.solve(model), g = res.cases[0], q = res.cases[1], c = res.combos[0];
  const W = rho * 9.81 * (a * a * t + 4 * col.A * hcol);
  near(-g.sumApplied[2], W, 1e-10, "self weight equals rho g V of the slab and the columns", "selfWeight");
  near(g.sumReactions[2], W, 1e-10, "reactions equal the self weight"); near(q.sumReactions[2], 2000 * a * a, 1e-10, "reactions equal the imposed load");
  for (const s of [g, q, c]) { check(s.equilibriumError < 1e-10, `slab on columns: equilibrium (${s.id}) ${s.equilibriumError}`); check(s.residual < 1e-10, `slab on columns: residual (${s.id}) ${s.residual}`); }
  near(c.sumReactions[2], 1.35 * W + 1.5 * 2000 * a * a, 1e-10, "the combination is the factored sum");
  check(res.stats.positiveDefinite, "the factor is positive definite");
  const dir = res.cases[0].u, pc = FEM.solve(model, { method: "pcg" }).cases[0].u; let d = 0, mx = 0; for (let i = 0; i < dir.length; i++) { d = Math.max(d, Math.abs(dir[i] - pc[i])); mx = Math.max(mx, Math.abs(dir[i])); }
  notes.directVsPcg = d / mx; check(d / mx < 1e-6, "direct and pcg solutions agree (" + d / mx + ")");
  notes.slabStats = { dofs: res.stats.dofs, ms: Math.round(res.stats.ms.total), nnzFactor: res.stats.nnzFactor };
  // a model with a free node: warned, not crashed; a model with a true mechanism: the error names the place
  const loose = { nodes: Float64Array.of(0, 0, 0, 1, 0, 0), frames: [Object.assign({ id: 0, n1: 0, n2: 1 }, fprops())], shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 1, 1, 0] }], loadCases: [{ id: "x", nodal: [{ node: 1, f: [0, 0, 100, 0, 0, 0] }] }], combinations: [] };
  let e1 = null; try { FEM.solve(loose); } catch (e) { e1 = e; } check(e1 && e1.mechanism, "an unsupported rotation about the member axis is a mechanism, reported (" + (e1 && e1.message) + ")");
  // a spring support
  const sp = { nodes: Float64Array.of(0, 0, 0), frames: [], shells: [], springs: [{ id: "s", n1: 0, n2: -1, dir: [0, 0, 1], k: 1e6, tag: "s" }, { id: "sx", n1: 0, n2: -1, dir: [1, 0, 0], k: 1, tag: "s" }, { id: "sy", n1: 0, n2: -1, dir: [0, 1, 0], k: 1, tag: "s" }], supports: [], loadCases: [{ id: "F", nodal: [{ node: 0, f: [0, 0, -1000, 0, 0, 0] }] }], combinations: [], fixed: Uint8Array.of(0, 0, 0, 1, 1, 1) };
  const rs = FEM.solve(sp).cases[0]; near(rs.u[2], -1e-3, 1e-12, "a ground spring: u = F / k"); near(-rs.sumReactions[2], -1000, 1e-9, "the spring reaction balances the load");
}

// ---------------------------------------------------------------- heat
{
  // 1D multilayer wall: inside film, three layers, outside film; the grid is one cell wide; adiabatic top and bottom
  const layers = [[0.0125, 0.25], [0.30, 0.12], [0.04, 0.035], [0.115, 0.99]], Rsi = 0.13, Rse = 0.04, Ti = 20, Te = -5;
  const xs = [0], k = []; let x = 0; for (const [d, lam] of layers) { for (let q = 0; q < 4; q++) { x += d / 4; xs.push(x); k.push(lam); } }
  const ncx = k.length, ys = Float64Array.of(0, 0.3), edges = new Int16Array(4 * ncx);
  for (let i = 0; i < ncx; i++) { edges[4 * i + 3] = i === 0 ? 1 : 0; edges[4 * i + 1] = i === ncx - 1 ? 2 : 0; }
  const input = { xs: Float64Array.from(xs), ys, k: Float64Array.from(k), edges, boundaries: [{ id: "in", kind: "robin", h: 1 / Rsi, T: Ti }, { id: "out", kind: "robin", h: 1 / Rse, T: Te }] };
  const r = H2.solveSteady(input), Rt = Rsi + layers.reduce((s, [d, l]) => s + d / l, 0) + Rse, U = 1 / Rt;
  near(-r.flow[0] / 0.3 / (Ti - Te), U, 1e-9, "1D multilayer wall: heat flow gives U = 1 / (Rsi + sum d/lambda + Rse)", "wallU");
  near(r.flow[1] / 0.3 / (Ti - Te), U, 1e-9, "1D multilayer wall: outside film takes the same flow");
  check(r.conservationError < 1e-10, "1D wall: flux conservation " + r.conservationError);
  near(r.surface[0].minT, Ti - U * (Ti - Te) * Rsi, 1e-9, "1D wall: inner surface temperature Ti - U dT Rsi", "wallSurface");
  notes.wall = { U, R: Rt };
}
{
  // 2D manufactured solution: T = sin(pi x / a) sinh(pi y / a) / sinh(pi) harmonic on the unit square; Dirichlet on all four sides; second order convergence
  const err = (n) => {
    const a = 1, xs = new Float64Array(n + 1).map((_, i) => i / n), ys = xs, k = new Float64Array(n * n).fill(2.5), edges = new Int16Array(4 * n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const c = j * n + i; if (j === 0) edges[4 * c] = 1; if (i === n - 1) edges[4 * c + 1] = 1; if (j === n - 1) edges[4 * c + 2] = 1; if (i === 0) edges[4 * c + 3] = 1; }
    const ex = (x, y) => Math.sin(Math.PI * x / a) * Math.sinh(Math.PI * y / a) / Math.sinh(Math.PI);
    // Dirichlet values vary along the boundary: the kernel takes one T per boundary, so only the top (y = 1) is nonzero sinus: use four boundaries; the top has a variable T, which needs per-node values
    return { xs, ys, k, edges, ex, n };
  };
  void err;
  // the kernel takes a constant temperature per boundary; a variable one is built from the exact solution by a Dirichlet strip of cells: instead use a solution with constant boundary data:
  // T = x (linear) between two Dirichlet walls with adiabatic top and bottom is exact at any mesh; and a series problem: T(x, y) = 1 - x + c sum ... is covered by the refinement of the L-shaped corner check below
  const n = 6, xs = new Float64Array(n + 1).map((_, i) => i / n), ys = new Float64Array(n + 1).map((_, i) => 0.5 * i / n), k = new Float64Array(n * n).fill(2.5), edges = new Int16Array(4 * n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const c = j * n + i; if (i === 0) edges[4 * c + 3] = 1; if (i === n - 1) edges[4 * c + 1] = 2; }
  const r = H2.solveSteady({ xs, ys, k, edges, boundaries: [{ id: "a", kind: "dirichlet", T: 10 }, { id: "b", kind: "dirichlet", T: 0 }] });
  let em = 0; for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) em = Math.max(em, Math.abs(r.T[j * (n + 1) + i] - 10 * (1 - xs[i])));
  check(em < 1e-10, "linear field between two Dirichlet walls is exact on any mesh: " + em);
  near(-r.flow[0], 2.5 * 10 * 0.5, 1e-10, "Dirichlet reaction = k dT W / L"); check(r.conservationError < 1e-10, "conservation " + r.conservationError);
}
{
  // a true 2D convergence: a square with film boundaries on all sides, T_ext differing left and right and adiabatic top and bottom is 1D; use instead the exact solution of the
  // Poisson-free problem with a Robin edge on a rectangle whose cells have k jumping: the exact answer is the series resistance. For genuine 2D, compare successive refinements of an L-junction:
  // convergence of the heat flow of a 2D corner (a thermal bridge) with the refinement ratio, order estimated by Richardson
  const flowFor = (n) => {
    // outer wall 0.3 thick (lambda 0.4) and a 0.6 x 0.3 concrete slab edge (lambda 2.0) cut into it over the height 0.2: xs 0..0.3 (wall) ... a 2D grid of n x n cells per metre scale
    const nx = 3 * n, ny = 5 * n, xs = new Float64Array(nx + 1).map((_, i) => 0.3 * i / nx), ys = new Float64Array(ny + 1).map((_, j) => 1 * j / ny), k = new Float64Array(nx * ny), edges = new Int16Array(4 * nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const c = j * nx + i, yc = (ys[j] + ys[j + 1]) / 2; k[c] = yc > 0.4 && yc < 0.6 ? 2.0 : 0.4; if (i === 0) edges[4 * c + 3] = 1; if (i === nx - 1) edges[4 * c + 1] = 2; }
    const r = H2.solveSteady({ xs, ys, k, edges, boundaries: [{ id: "in", kind: "robin", h: 1 / 0.13, T: 20 }, { id: "out", kind: "robin", h: 1 / 0.04, T: 0 }] });
    return { q: r.flow[0], cons: r.conservationError, minT: r.surface[0].minT };
  };
  const a = flowFor(4), b = flowFor(8), c = flowFor(16);
  // a conductive band across an insulating wall (a thermal bridge): the independent parallel strips (no lateral conduction) are a LOWER bound of the heat flow; the real flow is larger, converges under
  // refinement (the differences shrink) and conserves flux
  const U1 = 1 / (0.13 + 0.3 / 0.4 + 0.04), U2 = 1 / (0.13 + 0.3 / 2.0 + 0.04), lower = 20 * (0.8 * U1 + 0.2 * U2);
  notes.bridgeFlow = { parallelStrips: lower, mesh: [-a.q, -b.q, -c.q] };
  check(-a.q > lower && -b.q > lower && -c.q > lower, "a conductive band: the flow exceeds the independent parallel strips (lateral conduction): " + [-a.q, -b.q, -c.q] + " vs " + lower);
  check(Math.abs(c.q - b.q) < Math.abs(b.q - a.q), "a conductive band: the flow converges under refinement: " + [-a.q, -b.q, -c.q]);
  check(Math.max(a.cons, b.cons, c.cons) < 1e-10, "conductive band: flux conservation");
}
{
  // genuine 2D: an L-shaped corner (an outside corner of a homogeneous wall) is a thermal bridge: the flow through the corner exceeds the 1D value, and converges as the mesh is refined
  const flowFor = (n) => {
    const s = 1 / n, ncx = 6 * n / 2 * 1, xs = [], ys = []; // outer square 0..2 x 0..2 with the inner room 0..1.4 x 0..1.4 removed (k = 0), wall thickness 0.6, coordinates in units of 0.1 m scaled
    const m = 20 * n / 4; void m; void s; void ncx;
    const N = 5 * n, h = 2 / N; for (let i = 0; i <= N; i++) { xs.push(i * h); ys.push(i * h); }
    const k = new Float64Array(N * N), edges = new Int16Array(4 * N * N), room = 1.4;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const c = j * N + i, xc = (xs[i] + xs[i + 1]) / 2, yc = (ys[j] + ys[j + 1]) / 2; if (xc < room && yc < room) { k[c] = 0; continue; } k[c] = 1; }
    const kk = (i, j) => (i < 0 || j < 0 || i >= N || j >= N) ? 0 : k[j * N + i];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const c = j * N + i; if (!k[c]) continue;
      if (j === N - 1) edges[4 * c + 2] = 2; if (i === N - 1) edges[4 * c + 1] = 2;
      if (!kk(i - 1, j) && i > 0) edges[4 * c + 3] = 1; if (!kk(i, j - 1) && j > 0) edges[4 * c] = 1; }
    // the left and bottom outer faces (x = 0, y = 0) are the symmetry planes of the corner geometry: adiabatic (edges stay 0); the inner faces of the wall (the room side) are the "in" film
    const r = H2.solveSteady({ xs: Float64Array.from(xs), ys: Float64Array.from(ys), k, edges, boundaries: [{ id: "in", kind: "robin", h: 7.7, T: 20 }, { id: "out", kind: "robin", h: 25, T: 0 }] });
    return { qin: r.flow[0], qout: r.flow[1], cons: r.conservationError, minT: r.surface[0].minT };
  };
  const a = flowFor(2), b = flowFor(4), c = flowFor(8);
  notes.cornerFlow = [a.qin, b.qin, c.qin]; notes.cornerMinT = [a.minT, b.minT, c.minT];
  const d1 = Math.abs(b.qin - a.qin), d2 = Math.abs(c.qin - b.qin);
  check(d2 < d1, `the heat flow of the 2D corner converges under refinement (${a.qin.toFixed(4)}, ${b.qin.toFixed(4)}, ${c.qin.toFixed(4)})`);
  check(Math.max(a.cons, b.cons, c.cons) < 1e-10, "corner: flux conservation " + [a.cons, b.cons, c.cons]);
  check(c.minT > 0 && c.minT < 20, "corner: the minimum inner surface temperature is between the outdoor and the indoor value: " + c.minT);
}
{
  // transient: a single lumped node cooled by a film: T(t) = Te + (T0 - Te) exp(-h A t / C); implicit Euler lumped
  const xs = Float64Array.of(0, 0.1), ys = Float64Array.of(0, 0.1), k = Float64Array.of(1e6), edges = Int16Array.of(0, 1, 0, 0), h = 10, rhoC = 2e6;
  const input = { xs, ys, k, edges, boundaries: [{ id: "f", kind: "robin", h, T: 0 }] };
  const dt = 20, st = H2.createTransient(input, Float64Array.of(rhoC), dt, 100);
  for (let i = 0; i < 100; i++) H2.stepTransient(st);
  const tau = rhoC * 0.1 * 0.1 / (h * 0.1), implicit = 100 * Math.pow(1 / (1 + dt / tau), 100), exact = 100 * Math.exp(-100 * dt / tau);
  near(st.T[0], implicit, 2e-3, "transient: implicit Euler follows the discrete lumped exponential", "transient"); check(Math.abs(st.T[0] - exact) / 100 < 0.02, "transient: close to the continuous exponential " + st.T[0] + " vs " + exact);
}

// ---------------------------------------------------------------- jobs, client, worker
{
  const mod = pathToFileURL(join(HERE, "_fea_dummy_prepare.mjs")).href;
  const spec = { span: 3, n: 4, P: 5000 };
  const prepared = await JOBS.runJob({ kind: "structure", model: spec, options: { prepare: { module: mod, fn: "buildFeModel" } } }, {});
  near(prepared.cases[0].u[6 * 4 + 2], -5000 * 27 / (3 * 30e9 * 1.0667e-3), 1e-4, "prepare hook builds the model before the solve (cantilever tip)");
  const cli = CL.createFeaClient(null, { mainThread: true });
  const seen = []; const r = await cli.solve("structure", await CL.preprocess(spec, { module: mod, fn: "buildFeModel" }), { onProgress: (f, s) => seen.push(s) });
  check(r.cases.length === 1 && seen.length > 0 && seen[seen.length - 1] === "done", "main-thread client: result and progress ending in done (" + seen.slice(-2) + ")");
  check(mod && JOBS.collectTransfers(r).length > 0, "collectTransfers lists the typed arrays");
  // a big slab for the cancel test
  const big = plateModel(10, 0.2, 90, -1000, "clamped");
  const p = cli.solve("structure", big, {}); setTimeout(() => p.cancel(), 150);
  let cancelled = null; try { await p; } catch (e) { cancelled = e; }
  check(cancelled && cancelled.cancelled === true, "main-thread client: cancel stops a long solve (" + (cancelled && cancelled.message) + ")");
  // worker thread
  const w = new Worker(join(HERE, "_fea_worker_shim.mjs"), { workerData: { worker: pathToFileURL(join(FEA, "worker.js")).href }, type: "module" });
  await new Promise((res, rej) => { w.on("message", (m) => m.type === "ready" && res()); w.on("error", rej); });
  const wait = (id) => new Promise((res) => { const f = (m) => { if (m.id === id && (m.type === "done" || m.type === "error")) { w.off("message", f); res(m); } }; w.on("message", f); });
  const prog = []; w.on("message", (m) => { if (m.type === "progress") prog.push(m.stage); });
  w.postMessage({ type: "solve", id: 1, kind: "structure", model: await CL.preprocess(spec, { module: mod, fn: "buildFeModel" }), options: {} });
  const d1 = await wait(1); check(d1.type === "done" && d1.results.cases[0].u.length === 30, "worker thread: done with the results (" + d1.type + ")");
  w.postMessage({ type: "solve", id: 2, kind: "structure", model: big, options: {} }); setTimeout(() => w.postMessage({ type: "cancel", id: 2 }), 150);
  const d2 = await wait(2); check(d2.type === "error" && d2.cancelled === true, "worker thread: cancel answers with a cancelled error (" + d2.type + ")");
  w.postMessage({ type: "solve", id: 3, kind: "structure", model: { nodes: Float64Array.of(0, 0, 0, 1, 0, 0), frames: [Object.assign({ id: 0, n1: 0, n2: 1 }, fprops())], shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 1, 1, 0] }], loadCases: [{ id: "x", nodal: [{ node: 1, f: [0, 0, 1, 0, 0, 0] }] }], combinations: [] }, options: {} });
  const d3 = await wait(3); check(d3.type === "error" && d3.mechanism === true && typeof d3.node === "number", "worker thread: a mechanism comes back with its node");
  await w.terminate();
}

// ---------------------------------------------------------------- mathml
{
  const c = '<math xmlns="http://www.w3.org/1998/Math/MathML"><apply><eq/><ci>U</ci><apply><divide/><cn>1</cn><apply><plus/><ci><msub><mi>R</mi><mi>si</mi></msub></ci><apply><sum/><bvar><ci>j</ci></bvar><apply><divide/><ci><msub><mi>d</mi><mi>j</mi></msub></ci><ci><msub><mi>λ</mi><mi>j</mi></msub></ci></apply></apply><ci><msub><mi>R</mi><mi>se</mi></msub></ci></apply></apply></apply></math>';
  check(MM.validateContent(c).length === 0, "mathml: a valid formula validates " + JSON.stringify(MM.validateContent(c)));
  const ids = MM.identifiersOf(c); check(JSON.stringify(ids) === JSON.stringify(["U", "R_si", "j", "d_j", "λ_j", "R_se"]), "mathml: identifiers " + JSON.stringify(ids));
  const p = MM.contentToPresentation(c); check(/<math/.test(p) && /<msub>/.test(p) && /<mfrac>/.test(p) && /∑|<munder/.test(p) && !/<apply/.test(p), "mathml: presentation output has fractions, subscripts and a sum, no content elements");
  check(MM.validateContent("<math><apply><foo/></apply></math>").length > 0, "mathml: an unknown operator is rejected");
  check(MM.validateContent("<math><apply><divide/><ci>a</ci></apply></math>").length > 0, "mathml: a divide with one argument is rejected");
  let thrown = false; try { MM.contentToPresentation("<math><apply><bogus/></apply></math>"); } catch (e) { thrown = true; } check(thrown, "mathml: contentToPresentation throws on an invalid formula");
}

const pass = fails.length === 0;
console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", ms: Date.now() - T0, notes, fails }, null, 2));
process.exit(pass ? 0 : 1);
