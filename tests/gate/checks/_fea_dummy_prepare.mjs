// Test helper of check_building_fea_kernel.mjs: a tiny stand-in for the mesh module (options.prepare = {module, fn}).
// buildFeModel({span, n, P}) -> the model of a cantilever along X with a tip load, so the hook is seen to run before the solve.
export function buildFeModel(spec) {
  const n = spec.n, L = spec.span, nodes = new Float64Array(3 * (n + 1)), frames = [];
  for (let i = 0; i <= n; i++) nodes[3 * i] = L * i / n;
  for (let i = 0; i < n; i++) frames.push({ id: i, n1: i, n2: i + 1, E: 30e9, G: 12.5e9, A: 0.08, Iy: 1.0667e-3, Iz: 2.6667e-4, J: 7.3e-4, Asy: 0, Asz: 0, zAxis: null, releases: null, rho: 0, tag: 'beam' });
  const f = new Array(6).fill(0); f[2] = -spec.P;
  return { nodes, frames, shells: [], springs: [], supports: [{ node: 0, dofs: [1, 1, 1, 1, 1, 1] }], loadCases: [{ id: 'P', nodal: [{ node: n, f }] }], combinations: [] };
}
