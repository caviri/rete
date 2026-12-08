// Post-processing of the structural results: the small formulas the page evaluates on top of the solver's forces and displacements, and the reduction of a result set to
// one record per member, plate and support group. Pure ESM, no DOM, no three.js: runs in node, a page and a Worker. SI units (N, m, Pa).
// Every formula here has an equation node in fea/equations.ttl whose `an:implementedIn` names the function.
//   utilisation(sigma, fk)               eqn:utilisation-ratio       largest stress / characteristic strength (an indicator, NOT a code check)
//   crackingIndicator(sigmaT, fctm)      eqn:cracking-indicator      tensile bending stress of the uncracked section / mean tensile strength
//   relativeDeflection(deltaMax, L)      eqn:relative-deflection     largest deflection / member length
//   bedPressure(kBed, w)                 eqn:winkler-pressure        p = k w on an elastic bed (springs take tension too)
//   summariseMembers(desc, built, results, setId) -> [{id, role, label, elements, material, length, N, Vy, Vz, T, My, Mz (extremes with where), sigma, utilisation, deflection, relDeflection, ...}]
//   summarisePlates(desc, built, results, setId)  -> [{id, label, material, t, w (max |displacement| and where), mx, my, mxy (min and max), vm, utilisation, cracking ...}]
//   summariseSupports(desc, built, results, setId)-> {reactionN, appliedN, balance, groups: [{id, kind, fz, count}]}
// `built` is what mesh.js buildFeModel returns ({model, map, stats}); `results` the kernel's results; setId a load case or combination id.
export const utilisation = (sigma, fk) => (fk > 0 ? Math.abs(sigma) / fk : NaN);
export const crackingIndicator = (sigmaT, fctm) => (fctm > 0 ? Math.max(0, sigmaT) / fctm : NaN);
export const relativeDeflection = (deltaMax, L) => (L > 0 ? Math.abs(deltaMax) / L : NaN);
export const bedPressure = (kBed, w) => kBed * w;

const NAMES = ['N', 'Vy', 'Vz', 'T', 'My', 'Mz'];
export const setOf = (results, id) => [...results.cases, ...results.combos].find((s) => String(s.id) === String(id)) || null;

// chord deflection of a member: the largest distance of its deformed stations from the straight line between its deformed end nodes (the part that bends; rigid movement and end rotation of the whole member excluded)
function memberDeflection(model, set, rec) {
  const ids = rec.nodes; let worst = 0, at = 0, total = 0;
  const P = (n, c) => model.nodes[3 * n + c] + set.u[6 * n + c];
  const a = [0, 1, 2].map((c) => P(ids[0], c)), b = [0, 1, 2].map((c) => P(ids[ids.length - 1], c)), d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], L2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2] || 1;
  ids.forEach((n, i) => {
    const p = [0, 1, 2].map((c) => P(n, c)), r = [p[0] - a[0], p[1] - a[1], p[2] - a[2]], t = (r[0] * d[0] + r[1] * d[1] + r[2] * d[2]) / L2;
    const q = [r[0] - t * d[0], r[1] - t * d[1], r[2] - t * d[2]], dist = Math.hypot(q[0], q[1], q[2]);
    if (dist > worst) { worst = dist; at = rec.s ? rec.s[i] : i; }
    const u = Math.hypot(set.u[6 * n], set.u[6 * n + 1], set.u[6 * n + 2]); if (u > total) total = u;
  });
  return { chord: worst, at, total };
}

export function summariseMembers(desc, built, results, setId) {
  const set = setOf(results, setId); if (!set) throw new Error('no result set ' + setId);
  const { model, map } = built, out = [];
  for (const m of desc.members) {
    const rec = map.members[m.id]; if (!rec || !rec.frames.length) continue;
    const mat = desc.materials[m.material] || {}, o = { id: m.id, role: m.role, label: m.label, elements: m.elements, material: m.material, section: m.section, length: rec.length, frames: rec.frames.length };
    for (const nm of NAMES) o[nm] = { min: Infinity, max: -Infinity, absMax: 0, at: null };
    let sigma = 0, sigmaAt = null, tau = 0;
    for (const f of rec.frames) {
      for (let c = 0; c < NAMES.length; c++) {
        const lo = set.frames.ext[24 * f + 4 * c], xlo = set.frames.ext[24 * f + 4 * c + 1], hi = set.frames.ext[24 * f + 4 * c + 2], xhi = set.frames.ext[24 * f + 4 * c + 3], r = o[NAMES[c]];
        if (lo < r.min) r.min = lo; if (hi > r.max) r.max = hi;
        const a = Math.max(Math.abs(lo), Math.abs(hi)); if (a > r.absMax) { r.absMax = a; r.at = { frame: f, x: Math.abs(lo) >= Math.abs(hi) ? xlo : xhi }; }
      }
      const s = set.frames.sigma[f]; if (Number.isFinite(s) && s > sigma) { sigma = s; sigmaAt = f; }
      if (set.frames.tau[f] > tau) tau = set.frames.tau[f];
    }
    o.sigma = sigma; o.sigmaFrame = sigmaAt; o.tau = tau;
    const fk = mat.strength && mat.strength.value;
    o.strengthKind = mat.strength ? mat.strength.kind : null; o.strength = fk || null; o.utilisation = fk ? utilisation(sigma, fk) : NaN;
    const dfl = memberDeflection(model, set, rec); o.deflection = dfl.chord; o.deflectionAt = dfl.at; o.maxDisplacement = dfl.total; o.relDeflection = relativeDeflection(dfl.chord, rec.length);
    out.push(o);
  }
  return out;
}

export function summarisePlates(desc, built, results, setId) {
  const set = setOf(results, setId); if (!set) throw new Error('no result set ' + setId);
  const { model, map } = built, out = [];
  for (const p of desc.plates) {
    const pm = map.plates[p.id]; if (!pm) continue;
    const mat = desc.materials[p.material] || {}, o = { id: p.id, label: p.label, elements: p.elements, material: p.material, t: p.t, z: p.z, cells: pm.shellCount, w: { value: 0, node: -1 }, mx: { min: Infinity, max: -Infinity }, my: { min: Infinity, max: -Infinity }, mxy: { min: Infinity, max: -Infinity }, vm: 0, sigmaT: 0 };
    for (let k = 0; k < pm.node.length; k++) { const n = pm.node[k]; if (n < 0) continue; const w = Math.abs(set.u[6 * n + 2]); if (w > o.w.value) o.w = { value: w, node: n, x: model.nodes[3 * n], y: model.nodes[3 * n + 1] }; }
    for (let e = pm.shellStart; e < pm.shellStart + pm.shellCount; e++) {
      const c = set.shells.centre; for (const [k, i] of [['mx', 0], ['my', 1], ['mxy', 2]]) { const v = c[8 * e + i]; if (v < o[k].min) o[k].min = v; if (v > o[k].max) o[k].max = v; }
      for (let corner = 0; corner < 4; corner++) { const v = set.shells.nodal.subarray(32 * e + 8 * corner, 32 * e + 8 * corner + 8), nx = v[5] / p.t, tb = [nx + 6 * v[0] / (p.t * p.t), nx - 6 * v[0] / (p.t * p.t)], ny = v[6] / p.t, tb2 = [ny + 6 * v[1] / (p.t * p.t), ny - 6 * v[1] / (p.t * p.t)], txy = v[7] / p.t + 6 * v[2] / (p.t * p.t);
        for (let s = 0; s < 2; s++) { const a = tb[s], b = tb2[s], vm = Math.sqrt(a * a - a * b + b * b + 3 * txy * txy); if (vm > o.vm) o.vm = vm; const pr = (a + b) / 2 + Math.hypot((a - b) / 2, txy); if (pr > o.sigmaT) o.sigmaT = pr; } }
    }
    const fk = mat.strength && mat.strength.value, ft = mat.tensile && mat.tensile.value;
    o.strength = fk || null; o.utilisation = fk ? utilisation(o.vm, fk) : NaN; o.cracking = ft ? crackingIndicator(o.sigmaT, ft) : NaN; o.relDeflection = NaN;
    out.push(o);
  }
  return out;
}

export function summariseSupports(desc, built, results, setId) {
  const set = setOf(results, setId); if (!set) throw new Error('no result set ' + setId);
  const { model, map } = built, groups = [];
  const sum = (idx) => idx.reduce((s, n) => s + set.reactionVec[6 * n + 2], 0);
  const fixedNodes = []; for (let n = 0; n < model.nodes.length / 3; n++) if (model.fixed && (model.fixed[6 * n] || model.fixed[6 * n + 1] || model.fixed[6 * n + 2])) fixedNodes.push(n);
  if (fixedNodes.length) groups.push({ id: 'fixed-nodes', kind: 'fixed', fz: sum(fixedNodes), count: fixedNodes.length });
  const bySpring = (name, a, b) => { let fz = 0, k = 0; for (let i = a; i < b; i++) { const sp = model.springs[i]; if (sp.n2 !== -1 && sp.n2 != null) continue; fz += set.springReaction[6 * i + 2]; k++; } return { fz, count: k }; };
  if (map.soil) { const r = bySpring('soil', map.soil.springStart, map.soil.springStart + map.soil.count); groups.push({ id: 'soil', kind: 'soil', fz: r.fz, count: map.soil.count }); }
  const fz = set.sumReactions[2], applied = -set.sumApplied[2];
  return { reactionN: fz, appliedN: applied, balance: applied > 0 ? Math.abs(fz - applied) / applied : NaN, groups, equilibriumError: set.equilibriumError };
}

// the force each wall line carries at its foot: the sum of the axial forces of its foot springs (compression negative as the kernel gives springForce), per metre of wall length
export function summariseWalls(desc, built, results, setId) {
  const set = setOf(results, setId); if (!set) throw new Error('no result set ' + setId);
  const { map } = built, out = [];
  for (const w of desc.walls) {
    const rec = map.walls && map.walls[w.id]; if (!rec || !rec.springs || !rec.springs.length) continue;
    let total = 0; for (const sp of rec.springs) total += set.springForce[sp.idx] || 0;
    const L = Math.abs(w.s1 - w.s0) || 1; out.push({ id: w.id, label: w.label, totalN: Math.abs(total), perMetreN: Math.abs(total) / L, length: L });
  }
  return out;
}
