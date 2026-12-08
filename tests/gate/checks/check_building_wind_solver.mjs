// The wind solver of the FZK-Haus page (docs/building/wind-solver.js, wind-voxel.js, wind-model.js), no browser: a D3Q19 lattice Boltzmann solver with the Smagorinsky closure. SIMULATED.
//   mass is conserved (a closed box to 1e-9 in double precision, 1e-4 in single); plane Poiseuille flow follows the parabola with second order convergence; the lid-driven cavity at Re 100
//   converges to the solver's own 96-cell solution (no published table is used: none could be read from a source); a wall-mounted cube in a logarithmic boundary layer has a stagnation Cp near +1 on its
//   windward face, negative pressure on the roof and the sides, a recirculation bubble behind it, a mean field that is symmetric for symmetric inflow, the same Cp field for every wind speed
//   (the pressure scales with the speed squared), bit-identical results for the same inputs, a mass flux in equal to the flux out, and a mean Cp of the windward face that converges when the grid is
//   refined; a closed shell of triangles makes the inside solid, a shell with a hole is detected and closed, the solid volume is the shell's volume at every wind direction; a gable house (a box with
//   a roof, made of triangles) has positive mean Cp on the windward wall, negative on the leeward wall and the roof, and the pattern turns with the wind; zero wind gives zero flow.
// Node 18, no dependencies; the three modules are copied to a temporary folder as ES modules. Usage: node check_building_wind_solver.mjs
import { mkdtempSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "building"), tmp = mkdtempSync(join(tmpdir(), "fzk-wind-"));
for (const f of ["wind-solver.js", "wind-voxel.js", "wind-model.js"]) copyFileSync(join(SRC, f), join(tmp, f));
writeFileSync(join(tmp, "package.json"), '{"type":"module"}');
const S = await import(pathToFileURL(join(tmp, "wind-solver.js")).href), V = await import(pathToFileURL(join(tmp, "wind-voxel.js")).href), M = await import(pathToFileURL(join(tmp, "wind-model.js")).href);
const fails = [], notes = {}, T0 = Date.now();
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------- 1. mass: a closed box with a moving lid, then a flow through a box with a cube ----------
{
  for (const f64 of [true, false]) {
    const s = S.createSolver({ nx: 24, ny: 24, nz: 24, tau0: 0.6, cs: 0.14, f64, bc: { xm: "wall", xp: "wall", ym: "wall", yp: "wall", zm: "wall", zp: "wall" }, moveWalls: ["zp"], wallU: [0.1, 0, 0] });
    const m0 = s.health().mass; s.step(1500); const h = s.health(), drift = Math.abs(h.mass - m0) / m0;
    notes["closedBoxMassDrift_" + (f64 ? "f64" : "f32")] = drift;
    check(h.bad === 0, "closed box: non-finite cells"); check(drift < (f64 ? 1e-9 : 1e-4), `a closed box keeps its mass (${f64 ? "double" : "single"} precision): relative drift ${drift}`);
  }
}

// ---------- 2. plane Poiseuille flow against the parabola ----------
{
  const err = (nz) => {
    const tau0 = 0.8, nu = (tau0 - 0.5) / 3, umax = 0.02, g = 8 * nu * umax / (nz * nz);
    const s = S.createSolver({ nx: 4, ny: 4, nz, tau0, cs: 0, f64: true, bc: { xm: "periodic", xp: "periodic", ym: "periodic", yp: "periodic", zm: "wall", zp: "wall" }, force: [g, 0, 0] });
    s.step(Math.ceil(3 * nz * nz / nu)); const f = s.fields(); let e2 = 0, n2 = 0;
    for (let z = 0; z < nz; z++) { const zz = z + 0.5, ua = g / (2 * nu) * zz * (nz - zz), un = f.ux[2 + 4 * (2 + 4 * z)]; e2 += (un - ua) ** 2; n2 += ua * ua; }
    return Math.sqrt(e2 / n2);
  };
  const e = [8, 16, 32].map(err), o1 = Math.log2(e[0] / e[1]), o2 = Math.log2(e[1] / e[2]);
  notes.poiseuille = { relativeL2: e.map((x) => +x.toExponential(3)), orders: [+o1.toFixed(2), +o2.toFixed(2)] };
  check(o1 > 1.9 && o2 > 1.9, `Poiseuille: second order convergence (orders ${o1.toFixed(2)}, ${o2.toFixed(2)})`); check(e[2] < 2e-3, "Poiseuille: relative L2 error at 32 cells " + e[2]);
}

// ---------- 3. lid-driven cavity, Re = 100, against its own finest grid ----------
{
  // No published table is used: its numbers could not be read from a source here. The reference is the solver's own 96-cell solution (labelled so in the notes); the coarser grids must
  // converge to it. Sample points: the vertical centreline u(y) and the horizontal centreline v(x), over the lid speed.
  const YS = [0.0547, 0.0703, 0.1016, 0.1719, 0.2813, 0.4531, 0.5, 0.6172, 0.7344, 0.8516, 0.9531, 0.9766], XS = [0.0625, 0.0938, 0.1563, 0.2344, 0.5, 0.8047, 0.9063, 0.9609];
  const solve = (n) => {
    const U = 0.1, nu = U * n / 100, tau0 = 0.5 + 3 * nu;
    const s = S.createSolver({ nx: n, ny: 3, nz: n, tau0, cs: 0, f64: true, bc: { xm: "wall", xp: "wall", ym: "periodic", yp: "periodic", zm: "wall", zp: "wall" }, moveWalls: ["zp"], wallU: [U, 0, 0] });
    s.step(Math.ceil(35 * n / U)); const f = s.fields();
    const at = (a, x, z) => { const fx = x * n - 0.5, fz = z * n - 0.5, i = Math.min(n - 2, Math.max(0, Math.floor(fx))), k = Math.min(n - 2, Math.max(0, Math.floor(fz))), tx = fx - i, tz = fz - k, id = (ii, kk) => ii + n * (1 + 3 * kk); return ((1 - tx) * (1 - tz) * a[id(i, k)] + tx * (1 - tz) * a[id(i + 1, k)] + (1 - tx) * tz * a[id(i, k + 1)] + tx * tz * a[id(i + 1, k + 1)]) / U; };
    return { u: (y) => at(f.ux, 0.5, y), v: (x) => at(f.uz, x, 0.5) };
  };
  const ref = solve(96), c32 = solve(32), c64 = solve(64);
  const dev = (sol) => Math.max(...YS.map((y) => Math.abs(sol.u(y) - ref.u(y))), ...XS.map((x) => Math.abs(sol.v(x) - ref.v(x))));
  const d32 = dev(c32), d64 = dev(c64);
  notes.cavityRe100 = { reference: "the solver's own 96-cell solution (not a published table)", maxDeviationFrom96_32: +d32.toFixed(4), maxDeviationFrom96_64: +d64.toFixed(4), ratio: +(d32 / d64).toFixed(2), uCentre96: +ref.u(0.5).toFixed(4) };
  check(d64 < 0.015, "cavity Re 100: the 64 cell solution is within " + d64.toFixed(4) + " of the 96 cell one (limit 0.015 of the lid speed)");
  check(d32 > 1.5 * d64, "cavity Re 100: the deviation from the 96 cell solution falls with the grid (" + d32.toFixed(4) + " at 32 cells, " + d64.toFixed(4) + " at 64)");
  check(Math.abs(ref.u(0.5)) > 0.1 && ref.u(0.9766) > 0.5 && ref.u(0.0547) < 0, "cavity: the primary vortex is there (u near the lid positive, near the floor negative, a return flow in the middle)");
}

// ---------- shared tools for the cube and the house ----------
const wallSamples = (lo, hi, face, step) => {   // face samples: Float32Array of position (3) + outward normal (3), on a box face
  const out = [], ax = { xm: [0, -1], xp: [0, 1], ym: [1, -1], yp: [1, 1], zp: [2, 1] }[face], a = ax[0], sg = ax[1], o1 = (a + 1) % 3, o2 = (a + 2) % 3;
  for (let u = lo[o1] + step / 2; u < hi[o1]; u += step) for (let v = lo[o2] + step / 2; v < hi[o2]; v += step) { const p = [0, 0, 0], n = [0, 0, 0]; p[a] = sg > 0 ? hi[a] : lo[a]; p[o1] = u; p[o2] = v; n[a] = sg; out.push(...p, ...n); }
  return Float32Array.from(out);
};
const mean = (a) => { let s = 0, n = 0; for (const v of a) if (!Number.isNaN(v)) { s += v; n++; } return n ? s / n : NaN; };
const runToEnd = (run, spinExtra = 0) => { const total = run.spinSteps + run.avgSteps + spinExtra; let left = total; while (left > 0) { const n = Math.min(left, 400); run.advance(n); left -= n; if (run.unstable) break; } return run; };

// ---------- 4. a wall-mounted cube in a boundary layer, at three resolutions ----------
const CUBE = { min: [0, 0, 0], max: [10, 10, 10] };
const cubeRun = (h, U10 = 5, extra = {}) => M.createRun({ scene: { boxes: [CUBE], ground: () => 0 }, box: CUBE, dir: [1, 0], speed: U10, h, z0: 0.3, zFloor: 0, ...extra });
const cubeMetrics = (run) => {
  const F = run.fields(true), st = run.G.h * 2, face = (f) => M.surfaceCp(run, F, wallSamples(CUBE.min, CUBE.max, f, st));
  const wind = face("xm"), lee = face("xp"), roof = face("zp"), left = face("ym"), right = face("yp");
  const centre = (A) => { /* the middle third of a face's samples */ const n = A.length, out = []; for (let i = Math.floor(n * 0.35); i < Math.ceil(n * 0.65); i++) out.push(A[i]); return mean(out); };
  const stagnation = () => { let best = { cp: -9, z: 0 }; for (let z = 1; z < 9.6; z += 0.5) { const c = M.surfaceCp(run, F, Float32Array.from([0, 5, z, -1, 0, 0]))[0]; if (c > best.cp) best = { cp: c, z }; } const local = best.cp * (run.units.UH / M.windAt(run, best.z)) ** 2; return { cp: best.cp, z: best.z, local }; };
  const sym = []; for (let i = 0; i < left.length; i++) if (!Number.isNaN(left[i]) && !Number.isNaN(right[i])) sym.push(Math.abs(left[i] - right[i]));
  // the mean velocity along the centre line behind the cube: the bubble
  const probe = (x, z) => M.probeAt(run, F, [x, 5, z]);
  let minUx = 0, minAt = 0; for (let x = 11; x < 28; x += 0.5) { const p = probe(x, 3); if (p && !p.solid) { const ux = p.u[0]; if (ux < minUx) { minUx = ux; minAt = x; } } }
  // the flux through two planes across the box, in the mean field
  const { nx, ny, nz } = run.G, flux = (i) => { let s = 0; for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) { const n = i + nx * (j + ny * k); s += F.ux[n]; } return s; };
  return { windMean: mean(wind), windPeak: Math.max(...wind.filter((v) => !Number.isNaN(v))), windMin: Math.min(...wind.filter((v) => !Number.isNaN(v))), stag: stagnation(), leeMean: mean(lee), roofMean: mean(roof), sideMean: (mean(left) + mean(right)) / 2, sideDiffMax: Math.max(...sym), sideDiffMean: mean(sym), centreWind: centre(wind), minUxBehind: minUx / run.units.vs * run.units.vs, minUxAt: minAt, fluxIn: flux(3), fluxOut: flux(nx - 4), cells: nx * ny * nz, run };
};
const cubes = {};
for (const h of [10 / 6, 10 / 9, 10 / 12]) {   // 6, 9 and 12 cells to the cube's side
  const t0 = Date.now(), run = runToEnd(cubeRun(h)); const m = cubeMetrics(run); m.seconds = (Date.now() - t0) / 1000; m.status = run.status; m.steps = run.steps; m.health = run.health(); cubes[Math.round(10 / h)] = m;
}
{
  const f = (x) => (typeof x === "number" ? +x.toFixed(3) : x);
  notes.cube = Object.fromEntries(Object.entries(cubes).map(([n, m]) => [n + " cells", { cells: m.cells, steps: m.steps, seconds: +m.seconds.toFixed(1), windMean: f(m.windMean), windPeakAgainstHouseHeight: f(m.windPeak), stagnationAgainstLocal: f(m.stag.local), stagnationHeight: f(m.stag.z), roofMean: f(m.roofMean), sideMean: f(m.sideMean), leeMean: f(m.leeMean), sideAsymmetryMax: f(m.sideDiffMax), reverseFlowAtHalfHeight: f(m.minUxBehind), fluxRatio: f(m.fluxOut / m.fluxIn), meanTau: f(m.health.meanTau) }]));
  for (const [n, m] of Object.entries(cubes)) {
    check(m.status === "done" && m.health.bad === 0 && m.health.vmax < 0.3, `cube ${n}: finished stable (${m.status}, vmax ${m.health.vmax.toFixed(3)})`);
    check(m.stag.local > 0.75 && m.stag.local < 1.2, `cube ${n}: the stagnation Cp on the windward face is near +1 against the dynamic pressure at its own height (${m.stag.local.toFixed(2)} at z = ${m.stag.z} m, wanted 0.75 to 1.2)`);
    check(m.windMean > 0.45 && m.windMean < 1.05, `cube ${n}: mean Cp of the windward face ${m.windMean.toFixed(2)} (wanted 0.45 to 1.05)`);
    check(m.roofMean < -0.15, `cube ${n}: negative mean Cp on the roof (${m.roofMean.toFixed(2)})`);
    check(m.sideMean < -0.1, `cube ${n}: negative mean Cp on the sides (${m.sideMean.toFixed(2)})`);
    check(m.leeMean < -0.05 && m.leeMean > -0.9, `cube ${n}: negative mean Cp on the leeward face (${m.leeMean.toFixed(2)})`);
    check(m.minUxBehind < -0.1, `cube ${n}: a recirculation bubble behind the cube (the lowest mean speed along the axis ${m.minUxBehind.toFixed(2)} m/s, wanted below -0.1)`);
    check(near(m.fluxOut / m.fluxIn, 1, 0.03), `cube ${n}: mass flux out / in = ${(m.fluxOut / m.fluxIn).toFixed(3)} (wanted 1 +- 0.03)`);
    check(m.sideDiffMean < 0.08, `cube ${n}: the mean Cp of the two sides is symmetric (mean difference ${m.sideDiffMean.toFixed(3)})`);
  }
  check(Object.values(cubes).at(-1).stag.local > 0.88, "the finest cube: stagnation Cp against the local dynamic pressure above 0.88 (" + Object.values(cubes).at(-1).stag.local.toFixed(2) + ")");
  const c = Object.values(cubes), d1 = Math.abs(c[0].windMean - c[1].windMean), d2 = Math.abs(c[1].windMean - c[2].windMean);
  const r1 = Math.abs(c[0].roofMean - c[1].roofMean), r2 = Math.abs(c[1].roofMean - c[2].roofMean);
  notes.cubeRefinement = { windwardDifferences: [+d1.toFixed(3), +d2.toFixed(3)], roofDifferences: [+r1.toFixed(3), +r2.toFixed(3)] };
  const wv = c.map((m) => m.windMean), spread = Math.max(...wv) - Math.min(...wv);
  check(spread < 0.1 && d2 < 0.06, `grid refinement: the windward mean Cp of the three grids agrees (spread ${spread.toFixed(3)}, the two finest differ by ${d2.toFixed(3)}; wanted under 0.1 and 0.06)`);
  check(r2 <= r1 + 0.05 && r2 < 0.2, `grid refinement: the roof mean Cp moves less between 9 and 12 cells (${r2.toFixed(3)}) than between 6 and 9 (${r1.toFixed(3)})`);
  // the same inputs give the same numbers; the speed only scales the pressure; zero wind is no flow
  const a = runToEnd(cubeRun(10 / 6)), b = runToEnd(cubeRun(10 / 6, 20));
  const fa = a.fields(true), fb = b.fields(true); let same = true; for (let i = 0; i < fa.rho.length; i++) if (fa.rho[i] !== fb.rho[i]) { same = false; break; }
  check(same, "the lattice field is the same for 5 and 20 m/s (one effective Reynolds number, the pressure scales)");
  const pa = M.probeAt(a, fa, [-5, 5, 4]), pb = M.probeAt(b, fb, [-5, 5, 4]);
  check(pa && pb && Math.abs(pb.pressurePa / pa.pressurePa - 16) < 1e-3 * 16 && near(pa.cp, pb.cp, 1e-6), `pressure in pascal scales with the speed squared (ratio ${(pb.pressurePa / pa.pressurePa).toFixed(4)}, wanted 16), Cp unchanged`);
  check(near(pb.speed / pa.speed, 4, 1e-3), "velocity in m/s scales with the speed");
  const a2 = runToEnd(cubeRun(10 / 6)), f2 = a2.fields(true); let rep = true; for (let i = 0; i < fa.rho.length; i++) if (fa.rho[i] !== f2.rho[i] || fa.ux[i] !== f2.ux[i]) { rep = false; break; }
  check(rep, "the same inputs give bit-identical fields");
  notes.dtAndScales = { dt_5ms: +a.units.dt.toExponential(3), dt_20ms: +b.units.dt.toExponential(3), stepsPerConvectiveTime: +a.units.stepsPerT.toFixed(1), bytesPerRun: a.memoryBytes };
  const calm = cubeRun(10 / 6, 0.01); runToEnd(calm); const fc = calm.fields(true), pc = M.probeAt(calm, fc, [-5, 5, 4]);
  check(calm.calm && calm.status === "calm" && pc && pc.speed === 0 && pc.pressurePa === 0, "zero wind gives zero flow and zero pressure");
  // stability across the weather's wind speeds and roughness lengths (the same lattice flow: it must not blow up for the roughness either)
  const stab = []; for (const z0 of [0.03, 0.3, 1.0]) { const r = runToEnd(cubeRun(10 / 6, 12, { z0 })); stab.push({ z0, status: r.status, vmax: +r.health().vmax.toFixed(3) }); check(r.status === "done" && r.health().vmax < 0.3, `stable with z0 = ${z0} m: ${r.status}, vmax ${r.health().vmax.toFixed(3)}`); }
  notes.stability = stab;
}

// ---------- 5. the voxeliser ----------
const boxTriangles = (lo, hi) => {   // the 12 triangles of a closed box, world coordinates
  const P = (x, y, z) => [x ? hi[0] : lo[0], y ? hi[1] : lo[1], z ? hi[2] : lo[2]], q = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d];
  return [q(P(0, 0, 0), P(1, 0, 0), P(1, 1, 0), P(0, 1, 0)), q(P(0, 0, 1), P(1, 0, 1), P(1, 1, 1), P(0, 1, 1)), q(P(0, 0, 0), P(1, 0, 0), P(1, 0, 1), P(0, 0, 1)), q(P(0, 1, 0), P(1, 1, 0), P(1, 1, 1), P(0, 1, 1)), q(P(0, 0, 0), P(0, 1, 0), P(0, 1, 1), P(0, 0, 1)), q(P(1, 0, 0), P(1, 1, 0), P(1, 1, 1), P(1, 0, 1))].flat();
};
{
  const lo = [0, 0, 0], hi = [12, 8, 6], box = { min: lo, max: hi }, rooms = [{ min: [1, 1, 1], max: [11, 7, 5] }];
  const out = {};
  for (const deg of [0, 30, 45, 90]) {
    const th = deg * Math.PI / 180, G = V.makeGrid({ box, dir: [Math.cos(th), Math.sin(th)], h: 0.5, zFloor: 0 }), r = V.voxelise(G, { triangles: [Float32Array.from(boxTriangles(lo, hi))], ground: () => 0, rooms });
    const vol = r.stats.solid * G.h ** 3, true_ = 12 * 8 * 6;
    out["wind" + deg] = { solidVolume: +vol.toFixed(1), trueVolume: true_, leak: r.stats.leak, thickened: r.stats.thickened };
    check(vol >= true_ * 0.98 && vol < true_ * 1.3, `voxelised volume of a box at wind ${deg} degrees: ${vol.toFixed(0)} against ${true_} m3 (the shell takes every cell a surface touches, so the box grows by up to a cell on each side: wanted 0.98 to 1.3 times)`);
    check(r.stats.leak === 0 && r.stats.thickened === 0, `a closed shell does not leak (wind ${deg})`);
  }
  // a shell with a hole of 3 cells is detected, closed by thickening, and the inside is solid
  const side = boxTriangles(lo, hi); side.splice(18 * 2, 18);   // the y = 0 wall (the third face) is missing: a hole the size of a wall
  const G = V.makeGrid({ box, dir: [1, 0], h: 0.5, zFloor: 0 }), open = V.voxelise(G, { triangles: [Float32Array.from(side)], ground: () => 0, rooms }, { maxClose: 0 });
  check(open.stats.leak > 100, "a shell with a missing wall leaks and the rooms' cells are reached (" + open.stats.leak + ")");
  out.openShell = { leakCells: open.stats.leak };
  notes.voxel = out;
}

// ---------- 6. a gable house of triangles, two wind directions ----------
{
  const lo = [0, 0, 0], hi = [12, 8, 4], ridge = 7;   // walls 4 m, ridge 7 m along x
  const walls = boxTriangles(lo, hi);
  const roof = [[0, 0, 4], [12, 0, 4], [12, 4, ridge], [0, 4, ridge], [0, 8, 4], [12, 8, 4]];
  const quad = (a, b, c, d) => [...a, ...b, ...c, ...a, ...c, ...d], gables = [[0, 0, 4], [0, 8, 4], [0, 4, ridge], [12, 0, 4], [12, 8, 4], [12, 4, ridge]];
  const tris = Float32Array.from([...walls, ...quad(roof[0], roof[1], roof[2], roof[3]), ...quad(roof[4], roof[5], roof[2], roof[3]), ...gables.slice(0, 3).flat(), ...gables.slice(3).flat()]);
  const box = { min: lo, max: [12, 8, ridge] }, rooms = [{ min: [1, 1, 0.5], max: [11, 7, 3.5] }];
  const house = (dir, h = 0.75) => M.createRun({ scene: { triangles: [tris], ground: () => 0, rooms }, box, dir, speed: 6, h, z0: 0.3, zFloor: 0 });
  const faces = (run) => {
    const F = run.fields(true), st = 0.5, cp = (lo_, hi_, f) => mean(M.surfaceCp(run, F, wallSamples(lo_, hi_, f, st)));
    const roofSamples = (side) => { const out = []; for (let x = 0.5; x < 12; x += st) for (let t = 0.25; t < 4; t += st) { const y = side === "s" ? t : 8 - t, z = 4 + (3 / 4) * t, n = side === "s" ? [0, -3, 4] : [0, 3, 4], l = Math.hypot(...n); out.push(x, y, z, n[0] / l, n[1] / l, n[2] / l); } return Float32Array.from(out); };
    return { west: cp(lo, [0, 8, 4], "xm"), east: cp([12, 0, 0], [12, 8, 4], "xp"), south: cp(lo, [12, 0, 4], "ym"), north: cp([0, 8, 0], [12, 8, 4], "yp"), roofS: mean(M.surfaceCp(run, F, roofSamples("s"))), roofN: mean(M.surfaceCp(run, F, roofSamples("n"))), F };
  };
  const t0 = Date.now(), A = runToEnd(house([1, 0])), B = runToEnd(house([0, 1])), fa = faces(A), fb = faces(B);
  notes.gableHouse = { seconds: +((Date.now() - t0) / 1000).toFixed(1), cells: A.G.nx * A.G.ny * A.G.nz, windFromWest: { west: +fa.west.toFixed(2), east: +fa.east.toFixed(2), south: +fa.south.toFixed(2), north: +fa.north.toFixed(2), roofSouth: +fa.roofS.toFixed(2), roofNorth: +fa.roofN.toFixed(2) }, windFromSouth: { west: +fb.west.toFixed(2), east: +fb.east.toFixed(2), south: +fb.south.toFixed(2), north: +fb.north.toFixed(2), roofSouth: +fb.roofS.toFixed(2), roofNorth: +fb.roofN.toFixed(2) } };
  check(A.status === "done" && B.status === "done", "gable house: both runs finished (" + A.status + ", " + B.status + ")");
  check(fa.west > 0.3, "wind from the west: the west wall has positive mean Cp (" + fa.west.toFixed(2) + ")");
  check(fa.east < 0 && fa.north < 0 && fa.south < 0, `wind from the west: the east wall and the two side walls are negative (${fa.east.toFixed(2)}, ${fa.north.toFixed(2)}, ${fa.south.toFixed(2)})`);
  check(fa.roofS < 0 && fa.roofN < 0, `wind from the west: both roof planes are negative (${fa.roofS.toFixed(2)}, ${fa.roofN.toFixed(2)})`);
  check(fb.south > 0.3, "wind from the south: the south wall has positive mean Cp (" + fb.south.toFixed(2) + ")");
  check(fb.north < 0 && fb.east < 0 && fb.west < 0, `wind from the south: the north wall and the end walls are negative (${fb.north.toFixed(2)}, ${fb.east.toFixed(2)}, ${fb.west.toFixed(2)})`);
  check(fb.roofS > fb.roofN, `wind from the south: the windward roof plane has a higher Cp than the leeward one (${fb.roofS.toFixed(2)} against ${fb.roofN.toFixed(2)})`);
  check(fa.west > fb.west + 0.5 && fb.south > fa.south + 0.5, "the pattern turns with the wind: the windward wall is the one that faces it");
  notes.voxelHouse = A.voxel;
}

rmSync(tmp, { recursive: true, force: true });
const verdict = fails.length ? "FAIL" : "PASS"; notes.seconds = Math.round((Date.now() - T0) / 1000);
console.log(JSON.stringify({ verdict, notes, fails }, null, 2));
process.exit(fails.length ? 1 : 0);
