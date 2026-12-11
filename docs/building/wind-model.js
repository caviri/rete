// The wind run: the units of the lattice solver, the inflow profile, the schedule of a run (spin-up, then the averaging window), and the readings of a finished field
// (a value at a point, the pressure coefficient on a surface). Pure arithmetic: no DOM, no three.js (a Web Worker, the page and node use it).
// SIMULATED. A coarse, illustrative large-eddy-style run at a much lower effective Reynolds number than real wind: it gives the pattern of the flow and relative pressures, not a wind-engineering assessment.
//
// Units. The solver works in lattice units (cell size 1, time step 1, density 1). The physical size of a cell is h (m); the wind at the reference height (10 m, the weather's) is U10 (m/s) and
// is ULAT in the lattice, so one lattice velocity is vs = U10 / ULAT m/s, one time step is dt = h / vs seconds and one lattice pressure (rho - 1) / 3 is ps = rhoAir vs^2 Pa. Nothing else of the
// flow depends on U10: the flow is computed at one effective Reynolds number whatever the wind speed is (the lattice viscosity is fixed), so the pressure coefficient is the same field
// for every speed and the pressures scale with U10 squared. The page keeps one run for every speed of a direction (a change of speed rescales the results, it does not restart).
import { createSolver } from './wind-solver.js';
import { makeGrid, voxelise, toGrid, toWorld, vecToWorld } from './wind-voxel.js';

export const ULAT = 0.07;               // lattice velocity at 10 m: Mach about 0.12 at 10 m, 0.15 at the top of the box
export const RHO_AIR = 1.2;             // kg/m3, the value air.js uses
export const U_REF_HEIGHT = 10;         // m, where the weather's wind speed is measured
export const Z0_DEFAULT = 0.3;          // m, aerodynamic roughness length: a garden with scattered trees and houses (Davenport class 4, "roughly open"): ASSUMPTION
export const TAU0 = 0.508;              // molecular relaxation time (lattice viscosity 0.0027): the Smagorinsky closure adds the rest
export const CS_SMAG = 0.14;            // Smagorinsky constant
export const QUALITY = { low: { h: 0.8 }, medium: { h: 0.5 }, high: { h: 0.4 } };
export const SPIN_T = 10, AVG_T = 10;   // the schedule in convective times T* = Hb / U(Hb): spin-up, then the averaging window

// the inflow: the logarithmic law of the wall (neutral atmosphere) u(z) = u* / kappa ln((z + z0) / z0), as a profile over the cells' heights above the ground
export const logLaw = (z, z0) => Math.log((Math.max(z, 0) + z0) / z0);
export function inflowProfile(G, z0, uRef = ULAT) { const k = uRef / logLaw(U_REF_HEIGHT, z0); return Float32Array.from({ length: G.nz }, (_, i) => k * logLaw((i + 0.5) * G.h, z0)); }

// the way the wind blows, as a horizontal unit vector in the page's model frame, from the true bearing it comes FROM (degrees clockwise from north) and the site's north azimuth
export function windVector(fromDeg, northDeg = 0) { const th = (fromDeg + 180 + northDeg) * Math.PI / 180; return [Math.sin(th), Math.cos(th)]; }
export const bearingOf = (vx, vy, northDeg = 0) => (((Math.atan2(vx, vy) * 180 / Math.PI - northDeg) % 360) + 360) % 360;   // the true bearing of a model vector

export function unitsOf(G, U10, z0) {
  const vs = U10 / ULAT, dt = G.h / vs, ps = RHO_AIR * vs * vs;
  const uH = ULAT * logLaw(G.Hb, z0) / logLaw(U_REF_HEIGHT, z0), UH = uH * vs;   // the wind at the height of the house
  return { vs, dt, ps, uH, UH, qH: 0.5 * RHO_AIR * UH * UH, q10: 0.5 * RHO_AIR * U10 * U10, Tstar: G.Hb / Math.max(UH, 1e-9), stepsPerT: (G.Hb / G.h) / uH };
}

/**
 * opts: { scene, box: { min, max } (the house), speed (U10, m/s), dir ([dx, dy] the way the wind blows), h | quality, z0, tau0, cs, spinT, avgT, zFloor, maxCells, extent }
 */
export function createRun(opts) {
  const h = opts.h ?? QUALITY[opts.quality || 'medium'].h, z0 = opts.z0 ?? Z0_DEFAULT, U10 = opts.speed;
  const G = makeGrid({ box: opts.box, dir: opts.dir, h, zFloor: opts.zFloor, zTop: opts.zTop, ...(opts.extent || {}) });
  const cells = G.nx * G.ny * G.nz;
  if (opts.maxCells && cells > opts.maxCells) throw new Error('The wind grid would have ' + cells + ' cells, more than the ' + opts.maxCells + ' this device allows. Use a coarser resolution.');
  const vox = voxelise(G, opts.scene);
  const U = unitsOf(G, U10, z0), spinT = opts.spinT ?? SPIN_T, avgT = opts.avgT ?? AVG_T, calm = !(U10 > 0.05);
  const spinSteps = Math.round(spinT * U.stepsPerT), avgSteps = Math.round(avgT * U.stepsPerT);
  const prof = inflowProfile(G, z0), tau0 = opts.tau0 ?? TAU0, cs = opts.cs ?? CS_SMAG;
  const solver = calm ? null : createSolver({ nx: G.nx, ny: G.ny, nz: G.nz, solid: vox.solid, drag: vox.drag, tau0, cs, bc: { xm: 'inlet', xp: 'outlet', ym: 'slip', yp: 'slip', zm: 'slip', zp: 'slip' }, inflow: { ux: prof } });
  const run = {
    G, units: U, U10, z0, tau0, cs, calm, voxel: vox.stats, solid: vox.solid, profile: prof, spinSteps, avgSteps, spinT, avgT, h,
    memoryBytes: solver ? solver.memoryBytes + cells * 5 : 0,
    status: calm ? 'calm' : 'ready', steps: 0, unstable: false,
    // a number of steps; the averaging starts when the spin-up is over; stops by itself at spin + avg steps but can be advanced further (the mean keeps growing)
    advance(n) {
      if (!solver) return run.steps;
      let left = n;
      while (left > 0) {
        if (run.steps < spinSteps && run.steps + left > spinSteps) { const part = spinSteps - run.steps; solver.step(part); run.steps += part; left -= part; }
        else { if (run.steps >= spinSteps) solver.startAverage(); solver.step(left); run.steps += left; left = 0; }
        if (run.steps === spinSteps) solver.startAverage();
      }
      const hl = solver.health();
      if (hl.bad > 0 || hl.vmax > 0.45 || hl.rmin < 0.5) { run.unstable = true; run.status = 'unstable'; }
      else run.status = run.steps < spinSteps ? 'spinup' : run.steps < spinSteps + avgSteps ? 'averaging' : 'done';
      return run.steps;
    },
    health: () => (solver ? solver.health() : { mass: 0, vmax: 0, rmin: 1, rmax: 1, bad: 0, cells: 0, steps: 0, meanTau: tau0 }),
    averaged: () => (solver ? solver.averageCount() : 0),
    fields(mean) { return solver ? solver.fields(mean) : zeroFields(cells); },
    progress() { const total = spinSteps + avgSteps; return { steps: run.steps, spinSteps, avgSteps, fraction: calm ? 1 : Math.min(1, run.steps / total), phase: run.status, tStar: run.steps / U.stepsPerT, seconds: run.steps * U.dt, avgSteps: solver ? solver.averageCount() : 0 }; },
  };
  return run;
}
const zeroFields = n => ({ rho: new Float32Array(n).fill(1), ux: new Float32Array(n), uy: new Float32Array(n), uz: new Float32Array(n), count: 0 });

// ---------- readings of a field ----------
// the trilinear value of a field at a grid point (gx, gy, gz in metres), over the fluid cells only (weights of solid cells are dropped); NaN inside a solid
export function sampleField(G, solid, f, gx, gy, gz) {
  const { nx, ny, nz, h } = G, x = gx / h - 0.5, y = gy / h - 0.5, z = gz / h - 0.5, i0 = Math.floor(x), j0 = Math.floor(y), k0 = Math.floor(z), fx = x - i0, fy = y - j0, fz = z - k0;
  let s = 0, w = 0;
  for (let dk = 0; dk < 2; dk++) for (let dj = 0; dj < 2; dj++) for (let di = 0; di < 2; di++) {
    const i = Math.min(nx - 1, Math.max(0, i0 + di)), j = Math.min(ny - 1, Math.max(0, j0 + dj)), k = Math.min(nz - 1, Math.max(0, k0 + dk)), n = i + nx * (j + ny * k);
    if (solid[n]) continue;
    const wt = (di ? fx : 1 - fx) * (dj ? fy : 1 - fy) * (dk ? fz : 1 - fz); s += wt * f[n]; w += wt;
  }
  return w > 1e-6 ? s / w : NaN;
}
export const isSolidAt = (G, solid, gx, gy, gz) => { const i = Math.floor(gx / G.h), j = Math.floor(gy / G.h), k = Math.floor(gz / G.h); if (i < 0 || j < 0 || k < 0 || i >= G.nx || j >= G.ny || k >= G.nz) return false; return solid[i + G.nx * (j + G.ny * k)] === 1; };

// the pressure (Pa, relative to the free stream) and the coefficient at a world point, and the velocity there, from a field set {rho, ux, uy, uz}
export function probeAt(run, F, p) {
  const { G, units: U } = run, g = toGrid(G, p[0], p[1], p[2]);
  const inside = g[0] < 0 || g[1] < 0 || g[2] < 0 || g[0] > G.sizeM[0] || g[1] > G.sizeM[1] || g[2] > G.sizeM[2];
  if (inside) return null;
  const r = sampleField(G, run.solid, F.rho, g[0], g[1], g[2]);
  if (Number.isNaN(r)) return { solid: true };
  const a = sampleField(G, run.solid, F.ux, g[0], g[1], g[2]) * U.vs, b = sampleField(G, run.solid, F.uy, g[0], g[1], g[2]) * U.vs, z = sampleField(G, run.solid, F.uz, g[0], g[1], g[2]) * U.vs;
  const w = vecToWorld(G, a, b, z), pa = U.ps * (r - 1) / 3;
  return { solid: false, u: w, speed: Math.hypot(a, b, z), pressurePa: pa, cp: pa / U.qH };
}
export const cpOfRho = (run, rho) => (rho - 1) / 3 * run.units.ps / run.units.qH;
export const pressureOfRho = (run, rho) => (rho - 1) / 3 * run.units.ps;

/**
 * The pressure on surface samples: samples = Float32Array of 6 numbers each (world position, outward normal). The pressure is read `off` metres outside the surface (a cell and a bit: the first
 * cell of fluid), stepping out until a fluid cell is found. Returns Float32Array of Cp (NaN where no fluid was found within 4 cells).
 */
export function surfaceCp(run, F, samples, off) {
  const { G, solid } = run, out = new Float32Array(samples.length / 6), o0 = off ?? 1.0 * G.h;
  for (let s = 0; s < out.length; s++) {
    const b = s * 6; let v = NaN;
    for (let t = 0; t < 5 && Number.isNaN(v); t++) {
      const d = o0 + t * 0.5 * G.h, g = toGrid(G, samples[b] + samples[b + 3] * d, samples[b + 1] + samples[b + 4] * d, samples[b + 2] + samples[b + 5] * d);
      if (g[0] < 0 || g[1] < 0 || g[2] < 0 || g[0] > G.sizeM[0] || g[1] > G.sizeM[1] || g[2] > G.sizeM[2]) break;
      v = sampleField(G, solid, F.rho, g[0], g[1], g[2]);
    }
    out[s] = Number.isNaN(v) ? NaN : cpOfRho(run, v);
  }
  return out;
}

// the undisturbed wind at a height above the ground (m/s) and the speed-up ratio of a speed at that height
export const windAt = (run, zAboveGround) => run.U10 * logLaw(zAboveGround, run.z0) / logLaw(U_REF_HEIGHT, run.z0);

export { makeGrid, voxelise, toGrid, toWorld, vecToWorld, createSolver };
