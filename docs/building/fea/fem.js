// Assembler and driver of the FEA kernel: frames + shells + springs + links in one linear static model. Pure ESM, structured-cloneable
// data in and out (typed arrays, plain objects), no DOM. SI units (N, m, Pa, kg, rad). Depends on sparse.js, frame3d.js, shell.js only.
//
// MODEL (plain data, can cross to a Worker)
//   nodes: Float64Array(3n) (x, y, z; Z is up)       DOF numbering: node i has dofs 6i .. 6i+5 = [ux uy uz rx ry rz] (global axes, radians)
//   frames: [{id, n1, n2, E, G, A, Iy, Iz, J, Asy, Asz, b?, h?, Wy?, Wz?, zAxis:[x,y,z]|null, releases:[12 bool]|null, rho, tag}]
//       see frame3d.js (local axes, section, Timoshenko, releases, sign convention). b, h (or Wy, Wz) only for the stress results.
//   shells: [{id, n:[n1,n2,n3,n4], E, nu, t, rho, tag}]   counter-clockwise about the normal, see shell.js (local axes, sign convention)
//   springs: [{id, n1, n2 | -1 (ground), kind:'translation'|'rotation', dir:[x,y,z] (global, normalised here), k, tag}]
//       translation: acts on the relative displacement d.(u2 - u1) along dir, k in N/m; rotation: on the relative rotation d.(r2 - r1), k in N m/rad.
//       Shorthand: {dof: 0..5} in place of dir + kind (dofs 0..2 translation along X, Y, Z; 3..5 rotation about X, Y, Z).
//       Spring force F = k d.(u2 - u1) (tension positive; u2 = 0 for ground). It acts on node n1 as +F d and on node n2 as -F d.
//       For a ground spring the force F d on node n1 is the reaction of the ground.
//   links: [{id, n1, n2, kt (N/m on all three translations), twistAxis:[x,y,z]|null, kr (N m/rad about twistAxis), tag}]
//       a pinned bearing between two nodes at the same place: three translational springs (global X, Y, Z) plus an optional rotational one.
//       Result per link: [Fx, Fy, Fz, Mt] = kt (u2 - u1) and kr twistAxis.(r2 - r1); the force acts on n1 as +F, on n2 as -F.
//   supports: [{node, dofs:[6 bool], values?:[6 numbers] (prescribed displacement, default 0), case?: caseId (values apply only in that case)}]
//   fixed: Uint8Array(6n) alternative (or in addition): 1 = the dof is fixed at zero. Cheap for thousands of plate nodes.
//   loadCases: [{id, nodal:[{node, f:[6]}], frame:[{el, kind:'global'|'projected'|'local', q:[x,y,z] N/m}],
//       framePoint:[{el, a (0..1), f:[x,y,z]}] (global force), shell:[{el, kind:'global'|'projected'|'normal', p:[x,y,z] N/m2 or a number for 'normal'}],
//       gravity:[gx,gy,gz]|null (acceleration, e.g. [0,0,-9.81]; applies rho A to frames and rho t to shells)}]
//       el = index into model.frames / model.shells. 'global': per unit length (area) of the element, global components; 'projected':
//       per unit horizontal length (plan area), global components (snow); 'local': local axes per unit length; 'normal': pressure
//       along the element's +normal (shell.js axes).
//   combinations: [{id, factors:{caseId: factor}}]   (solved by superposition; extremes and stresses are recomputed from the combined state)
//
// API
//   solve(model, {method:'direct'|'pcg', onProgress(fraction, stage), shouldCancel(), inactive:'fix'|'error', pcgTol}) -> results
//   solveAsync(model, opts) -> Promise<results>   same, but yields to the event loop every ~20 ms (a Worker then sees cancel messages)
//   solveSteps(model, opts) generator (what both use)
//   frameDeformed(model, set, elIndex, k, scale = 1) -> Float64Array(3k) global positions of k points of the deformed member
//   frameStationsOf(model, set, elIndex, k) -> frameResults of frame3d.js for that load case or combination (set = results.cases[i] or combos[i])
//   shellNodalAverage(model, set, field) -> Float64Array(n nodes) average of an element-corner field ('mx'..'nxy' | 'vmTop' | 'vmBot' | 'm1' | 'm2')
//                      over the shells meeting at the node with the same local axes; NaN where no shell.
//   shellInterpolate(vals4, xi, eta)  (re-exported)
//
// RESULTS  results = {cases:[set], combos:[set], stats, meta}; a set (one per load case / combination) =
//   {id, kind:'case'|'combo', factors:{caseId: f}, u: Float64Array(6n), f: Float64Array(6n) (equivalent nodal loads),
//    reactionVec: Float64Array(6n) (support reactions on the structure, R = K u - f at the fixed dofs, zero elsewhere), reactions: Float64Array(6 * supports.length) (aligned to
//    model.supports), springForce: Float64Array(springs), springReaction: Float64Array(6 * springs) (force + moment the spring applies on n1),
//    linkForce: Float64Array(4 * links), sumApplied:[Fx,Fy,Fz,Mx,My,Mz about the origin], sumReactions (supports + ground springs),
//    equilibriumError (max |applied + reactions| / scale: max(1, |force|) for forces; for moments max(1, sum of the absolute moment contributions of the loads and of the reactions)), residual (relative, |K u - f| / |f|, exact arithmetic for the residual), backwardError (|K u - f|_inf / (|K|_inf |u|_inf + |f|_inf): the floor of double precision, ~1e-15 when the answer is as good as it gets; the plain residual of a thin plate can sit at 1e-9 because |K||u| >> |f|),
//    energy (sum of element strain energy), work (0.5 u.f incl. prescribed work), energyError, maxDisp:{value, node, x, y, z},
//    frames: {S: 12 per element (forces on the element, local), uLocal: 12 per element, ends: 12 per element [N Vy Vz T My Mz at node 1, at node 2],
//             ext: 24 per element, per N Vy Vz T My Mz [min, xMin, max, xMax] (x in m from node 1), sigma, tau (max over the member; NaN without b, h)},
//    shells: {centre: 8 per element, nodal: 32 per element (4 corners x 8), fields = SHELL_FIELDS [mx my mxy qx qy nx ny nxy]}}
//   meta = {tags:{frames, shells, springs, links}, ids:{...}}: the element tags are carried back so the caller can group by tag.
//   stats = {dofs, freeDofs, nnz, nnzFactor, minPivot, maxPivot, positiveDefinite, method, ordering, ms:{assemble, order, factor, solve, recover, total},
//            inactive:[{node, dof, name, x, y, z}], warnings:[string], pcgIterations}
// ERRORS   A mechanism (non positive pivot) throws an Error whose message names a node, its coordinates and the dof near the bad pivot
//          (err.node, err.dof, err.mechanism = true). A dof with no stiffness at all (nothing attached, e.g. a node used only by springs in
//          a direction they do not act in) is fixed and listed in stats.inactive and stats.warnings with node, coordinates and dof name;
//          with inactive:'error' it throws. Cancel: an Error with .cancelled = true.
import { SymBuilder, factorSteps, pcg, mulSym as mulSymLocal, residualNorm, residualVector, rcmOrder, envelopeSize, subMatrix } from './sparse.js';
import { frameElement, frameResults, frameEquivalent, blockRotate, rotateVec, frameStationValues } from './frame3d.js';
import { shellElement, shellLoadVector, shellRecover, shellDerived, shellInterpolate, shellAxes, SHELL_FIELDS } from './shell.js';
export { shellInterpolate, SHELL_FIELDS };

const DOF_NAMES = ['ux', 'uy', 'uz', 'rx', 'ry', 'rz'];
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const ctxCache = new WeakMap();

function unit3(v) {
  const l = Math.hypot(v[0], v[1], v[2]); if (!(l > 0)) throw new Error('a direction vector is zero');
  return [v[0] / l, v[1] / l, v[2] / l];
}

export function prepareModel(model) {
  if (ctxCache.has(model)) return ctxCache.get(model);
  const nodes = model.nodes instanceof Float64Array ? model.nodes : Float64Array.from(model.nodes), nn = nodes.length / 3, ndof = 6 * nn;
  const P = (i) => { if (!(i >= 0 && i < nn)) throw new Error('node index ' + i + ' is out of range'); return [nodes[3 * i], nodes[3 * i + 1], nodes[3 * i + 2]]; };
  const frames = (model.frames || []).map((f, i) => {
    const p1 = P(f.n1), p2 = P(f.n2), G = f.G || f.E / 2.4;
    const props = { E: f.E, G, A: f.A, Iy: f.Iy, Iz: f.Iz, J: f.J, Asy: f.Asy, Asz: f.Asz };
    if (f.b && f.h) { props.Wy = f.b * f.h * f.h / 6; props.Wz = f.h * f.b * f.b / 6; } else if (f.Wy && f.Wz) { props.Wy = f.Wy; props.Wz = f.Wz; }
    let el;
    try { el = frameElement(props, p1, p2, f.zAxis || null, f.releases || null); }
    catch (e) { throw new Error('frame ' + (f.id != null ? f.id : i) + ': ' + e.message); }
    const dofs = new Int32Array(12); for (let k = 0; k < 6; k++) { dofs[k] = 6 * f.n1 + k; dofs[6 + k] = 6 * f.n2 + k; }
    return { el, dofs, f, p1, p2, Kg: null };
  });
  const shells = (model.shells || []).map((s, i) => {
    const p = new Float64Array(12); for (let k = 0; k < 4; k++) { P(s.n[k]); for (let c = 0; c < 3; c++) p[3 * k + c] = nodes[3 * s.n[k] + c]; }
    let el;
    try { el = shellElement(p, { E: s.E, nu: s.nu, t: s.t }); }
    catch (e) { throw new Error('shell ' + (s.id != null ? s.id : i) + ': ' + e.message); }
    const dofs = new Int32Array(24); for (let k = 0; k < 4; k++) for (let c = 0; c < 6; c++) dofs[6 * k + c] = 6 * s.n[k] + c;
    return { el, dofs, s };
  });
  const springs = [];   // internal: one record per scalar spring
  const addSpring = (n1, n2, kind, d, k, owner, idx) => { P(n1); if (n2 >= 0) P(n2); springs.push({ n1, n2, off: kind === 'rotation' ? 3 : 0, d, k, owner, idx }); };
  (model.springs || []).forEach((s, i) => {
    let kind = s.kind || 'translation', d = s.dir;
    if (s.dof != null) { kind = s.dof < 3 ? 'translation' : 'rotation'; d = [0, 0, 0]; d[s.dof % 3] = 1; }
    addSpring(s.n1, s.n2 == null ? -1 : s.n2, kind, unit3(d), s.k, 'spring', i);
  });
  (model.links || []).forEach((l, i) => {
    if (l.kt > 0) for (const d of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) addSpring(l.n1, l.n2, 'translation', d, l.kt, 'link', i);
    if (l.kr > 0 && l.twistAxis) addSpring(l.n1, l.n2, 'rotation', unit3(l.twistAxis), l.kr, 'link', i);
  });
  const ctx = { nodes, nn, ndof, frames, shells, springs, model, caseLoads: new Map() };
  ctxCache.set(model, ctx);
  return ctx;
}

// ---- loads -----------------------------------------------------------------------------------------------------------------------------
function caseLoadsOf(ctx, lc) {
  const key = lc.id;
  if (ctx.caseLoads.has(key)) return ctx.caseLoads.get(key);
  const frame = new Map(), shell = new Map();
  const fget = (i) => { if (!(i >= 0 && i < ctx.frames.length)) throw new Error('load case ' + lc.id + ': frame index ' + i + ' out of range'); let l = frame.get(i); if (!l) { l = { q: [0, 0, 0], pts: [] }; frame.set(i, l); } return l; };
  const sget = (i) => { if (!(i >= 0 && i < ctx.shells.length)) throw new Error('load case ' + lc.id + ': shell index ' + i + ' out of range'); let l = shell.get(i); if (!l) { l = [0, 0, 0]; shell.set(i, l); } return l; };
  const rot = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
  for (const e of lc.frame || []) {
    const fr = ctx.frames[e.el], R = fr.el.R, L = fr.el.L, l = fget(e.el);
    let ql;
    if (e.kind === 'local') ql = e.q;
    else {
      let q = e.q;
      if (e.kind === 'projected') { const dx = fr.p2[0] - fr.p1[0], dy = fr.p2[1] - fr.p1[1], s = Math.hypot(dx, dy) / L; q = [q[0] * s, q[1] * s, q[2] * s]; }
      ql = rot(R, q);
    }
    for (let c = 0; c < 3; c++) l.q[c] += ql[c];
  }
  for (const e of lc.framePoint || []) fget(e.el).pts.push({ a: e.a, f: rot(ctx.frames[e.el].el.R, e.f) });
  for (const e of lc.shell || []) {
    const sh = ctx.shells[e.el], R = sh.el.R, l = sget(e.el);
    let pl;
    if (e.kind === 'normal') pl = [0, 0, typeof e.p === 'number' ? e.p : e.p[0]];
    else {
      let p = e.p;
      if (e.kind === 'projected') { const a = Math.abs(sh.el.normal[2]); p = [p[0] * a, p[1] * a, p[2] * a]; }
      pl = rot(R, p);
    }
    for (let c = 0; c < 3; c++) l[c] += pl[c];
  }
  if (lc.gravity) {
    const g = lc.gravity;
    ctx.frames.forEach((fr, i) => { const rho = fr.f.rho; if (rho > 0) { const w = rho * fr.f.A, ql = rot(fr.el.R, [w * g[0], w * g[1], w * g[2]]), l = fget(i); for (let c = 0; c < 3; c++) l.q[c] += ql[c]; } });
    ctx.shells.forEach((sh, i) => { const rho = sh.s.rho; if (rho > 0) { const w = rho * sh.s.t, pl = rot(sh.el.R, [w * g[0], w * g[1], w * g[2]]), l = sget(i); for (let c = 0; c < 3; c++) l[c] += pl[c]; } });
  }
  const out = { frame, shell };
  ctx.caseLoads.set(key, out);
  return out;
}

function combineFrameLoad(parts, ctx, caseById, elIndex) {
  const out = { q: [0, 0, 0], pts: [] };
  for (const { id, fac } of parts) {
    const l = caseLoadsOf(ctx, caseById.get(id)).frame.get(elIndex);
    if (!l) continue;
    for (let c = 0; c < 3; c++) out.q[c] += fac * l.q[c];
    for (const p of l.pts) out.pts.push({ a: p.a, f: [fac * p.f[0], fac * p.f[1], fac * p.f[2]] });
  }
  return out;
}

function nodalLoadVector(ctx, lc) {
  const f = new Float64Array(ctx.ndof), L = caseLoadsOf(ctx, lc);
  for (const e of lc.nodal || []) { if (!(e.node >= 0 && e.node < ctx.nn)) throw new Error('load case ' + lc.id + ': node ' + e.node + ' out of range'); for (let c = 0; c < 6; c++) f[6 * e.node + c] += e.f[c] || 0; }
  for (const [i, load] of L.frame) {
    const fr = ctx.frames[i], S = frameEquivalent(fr.el, load).S, g = rotateVec(S, fr.el.R, 4, false);
    for (let k = 0; k < 12; k++) f[fr.dofs[k]] -= g[k];
  }
  for (const [i, pl] of L.shell) {
    const sh = ctx.shells[i], g = rotateVec(shellLoadVector(sh.el, pl), sh.el.R, 8, false);
    for (let k = 0; k < 24; k++) f[sh.dofs[k]] += g[k];
  }
  return f;
}

// ---- element matrices in global axes ------------------------------------------------------------------------------------------------
function frameKg(fr) { return fr.Kg || (fr.Kg = blockRotate(fr.el.K, fr.el.R, 4)); }
function shellKg(sh) { return blockRotate(sh.el.K, sh.el.R, 8); }
function springBlock(sp) {
  const m = sp.n2 >= 0 ? 6 : 3, a = new Float64Array(m), K = new Float64Array(m * m), dofs = new Int32Array(m);
  for (let c = 0; c < 3; c++) { a[c] = sp.n2 >= 0 ? -sp.d[c] : sp.d[c]; dofs[c] = 6 * sp.n1 + sp.off + c; if (m === 6) { a[3 + c] = sp.d[c]; dofs[3 + c] = 6 * sp.n2 + sp.off + c; } }
  if (m === 3) for (let c = 0; c < 3; c++) a[c] = -sp.d[c];
  for (let i = 0; i < m; i++) for (let j = 0; j < m; j++) K[i * m + j] = sp.k * a[i] * a[j];
  return { dofs, K, a };
}

function cancelled() { const e = new Error('cancelled'); e.cancelled = true; return e; }

function describeDof(ctx, dof) {
  const node = Math.floor(dof / 6), d = dof % 6, x = ctx.nodes[3 * node], y = ctx.nodes[3 * node + 1], z = ctx.nodes[3 * node + 2];
  return { node, dof: d, name: DOF_NAMES[d], x, y, z, text: 'node ' + node + ' (' + x.toFixed(3) + ', ' + y.toFixed(3) + ', ' + z.toFixed(3) + ') ' + DOF_NAMES[d] };
}

export function* solveSteps(model, opts = {}) {
  const T0 = now(), ms = { assemble: 0, order: 0, factor: 0, solve: 0, recover: 0, total: 0 };
  const progress = (fr, st) => { if (opts.onProgress) opts.onProgress(fr, st); };
  let lastYield = now();
  const check = () => { if (opts.shouldCancel && opts.shouldCancel()) throw cancelled(); };
  const ctx = prepareModel(model), { nn, ndof } = ctx, method = opts.method || 'direct', warnings = [];
  progress(0, 'prepare'); check();
  // ---- supports
  const fixed = new Uint8Array(ndof);
  if (model.fixed) { if (model.fixed.length !== ndof) throw new Error('model.fixed must have 6 entries per node'); fixed.set(model.fixed); }
  const loadCases = model.loadCases || [], caseById = new Map(loadCases.map((c) => [c.id, c]));
  if (!loadCases.length) throw new Error('the model has no load case');
  const pres = loadCases.map(() => null);
  (model.supports || []).forEach((s) => {
    if (!(s.node >= 0 && s.node < nn)) throw new Error('support on node ' + s.node + ' out of range');
    for (let c = 0; c < 6; c++) if (s.dofs[c]) {
      fixed[6 * s.node + c] = 1;
      const v = s.values ? s.values[c] : 0;
      if (v) loadCases.forEach((lc, ci) => { if (s.case == null || s.case === lc.id) { if (!pres[ci]) pres[ci] = new Float64Array(ndof); pres[ci][6 * s.node + c] = v; } });
    }
  });
  const anyPres = pres.some(Boolean);
  const freeIdx = new Int32Array(ndof); let nfree = 0;
  for (let i = 0; i < ndof; i++) freeIdx[i] = fixed[i] ? -1 : nfree++;
  // ---- assemble
  let t = now();
  const B = new SymBuilder(nfree), corr = loadCases.map((_, ci) => (pres[ci] ? new Float64Array(ndof) : null));
  const mapped = new Int32Array(24);
  const addElement = (dofs, Kg) => {
    const m = dofs.length;
    for (let i = 0; i < m; i++) mapped[i] = freeIdx[dofs[i]];
    B.addBlock(mapped.subarray(0, m), Kg);
    if (anyPres) {
      for (let ci = 0; ci < pres.length; ci++) {
        const pv = pres[ci]; if (!pv) continue;
        for (let a = 0; a < m; a++) { if (fixed[dofs[a]]) continue; let s = 0; for (let b = 0; b < m; b++) if (fixed[dofs[b]]) s += Kg[a * m + b] * pv[dofs[b]]; corr[ci][dofs[a]] -= s; }
      }
    }
  };
  for (let i = 0; i < ctx.frames.length; i++) { const fr = ctx.frames[i]; addElement(fr.dofs, frameKg(fr)); if (now() - lastYield > 20) { lastYield = now(); yield 0; check(); } }
  for (let i = 0; i < ctx.shells.length; i++) { const sh = ctx.shells[i]; addElement(sh.dofs, shellKg(sh)); if (now() - lastYield > 20) { lastYield = now(); progress(0.1 * i / ctx.shells.length, 'assemble'); yield 0; check(); } }
  for (const sp of ctx.springs) { const b = springBlock(sp); addElement(b.dofs, b.K); }
  let K = B.toCSR(); B.I = B.J = B.V = null;
  const loads = loadCases.map((lc) => nodalLoadVector(ctx, lc));
  ms.assemble = now() - t; progress(0.12, 'assemble'); yield 0; check();
  // ---- dofs without any stiffness
  t = now();
  const diag = new Float64Array(nfree); let dmax = 0;
  for (let i = 0; i < nfree; i++) { const p = K.rowPtr[i]; if (p < K.rowPtr[i + 1] && K.colIdx[p] === i) diag[i] = K.val[p]; if (diag[i] > dmax) dmax = diag[i]; }
  const keep = new Uint8Array(nfree), dofOfFree0 = new Int32Array(nfree), inactive = [];
  for (let i = 0; i < ndof; i++) if (freeIdx[i] >= 0) dofOfFree0[freeIdx[i]] = i;
  let nInactive = 0;
  for (let i = 0; i < nfree; i++) {
    if (diag[i] > 1e-14 * dmax) keep[i] = 1;
    else {
      nInactive++; const d = describeDof(ctx, dofOfFree0[i]); inactive.push({ node: d.node, dof: d.name, name: d.name, x: d.x, y: d.y, z: d.z });
      // a dof without stiffness that carries a load is not "nothing attached": the structure is a mechanism there (loads on a dof nobody resists would vanish silently)
      for (let ci = 0; ci < loads.length; ci++) {
        const lv = loads[ci][dofOfFree0[i]];
        if (Math.abs(lv) > 1e-9 * Math.max(1, Math.abs(lv))) { const e = new Error('The structure is a mechanism: ' + d.text + ' carries a load in case ' + loadCases[ci].id + ' but nothing resists it there. Check supports, releases and connections around that node.'); e.mechanism = true; e.node = d.node; e.dof = d.dof; throw e; }
      }
    }
  }
  const finalIdx = Int32Array.from(freeIdx);
  if (nInactive) {
    for (const d of inactive.slice(0, 20)) warnings.push('node ' + d.node + ' (' + d.x.toFixed(3) + ', ' + d.y.toFixed(3) + ', ' + d.z.toFixed(3) + ') ' + d.dof + ' has no stiffness (nothing is attached in that direction); it is held fixed');
    if (nInactive > 20) warnings.push((nInactive - 20) + ' more dofs without stiffness');
    if (opts.inactive === 'error') throw new Error(warnings[0] + (nInactive > 1 ? ' (and ' + (nInactive - 1) + ' more)' : ''));
    const sm = subMatrix(K, keep); K = sm.K;
    for (let i = 0; i < ndof; i++) if (freeIdx[i] >= 0) finalIdx[i] = sm.map[freeIdx[i]];
  }
  const nsolve = K.n, dofOfFinal = new Int32Array(nsolve);
  for (let i = 0; i < ndof; i++) if (finalIdx[i] >= 0) dofOfFinal[finalIdx[i]] = i;
  // ---- diagonal scaling: Ks = D^-1/2 K D^-1/2 (unit diagonal) is factored; the pivots reported are those of the scaled matrix.
  // Rotation and translation dofs differ by many orders of magnitude, scaling removes most of that from the conditioning.
  const dsc = new Float64Array(nsolve), Ks = { n: K.n, rowPtr: K.rowPtr, colIdx: K.colIdx, nnz: K.nnz, val: new Float64Array(K.nnz) };
  for (let i = 0; i < nsolve; i++) { const p = K.rowPtr[i]; dsc[i] = 1 / Math.sqrt(K.val[p]); }
  for (let i = 0; i < nsolve; i++) for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) Ks.val[p] = K.val[p] * dsc[i] * dsc[K.colIdx[p]];
  // ---- factor
  let F = null, ordering = 'none', perm = null;
  if (method === 'direct') {
    progress(0.13, 'order');
    const cands = [['rcm', rcmOrder(Ks)]];
    for (let ax = 0; ax < 3; ax++) {
      const key = new Float64Array(nsolve);
      for (let i = 0; i < nsolve; i++) { const d = dofOfFinal[i], nd = Math.floor(d / 6); key[i] = ctx.nodes[3 * nd + ax] + 1e-9 * (d % 6) + 1e-12 * nd; }
      const idx = Array.from({ length: nsolve }, (_, i) => i).sort((a, b) => key[a] - key[b]);
      cands.push(['sweep-' + 'xyz'[ax], Int32Array.from(idx)]);
    }
    let best = Infinity;
    for (const [name, p] of cands) { const s = envelopeSize(Ks, p); if (s < best) { best = s; ordering = name; perm = p; } }
    ms.order = now() - t; t = now(); yield 0; check();
    const g = factorSteps(Ks, { perm, pivotTol: opts.pivotTol, shouldCancel: opts.shouldCancel, onProgress: (x) => progress(0.15 + 0.55 * x, 'factor') });
    let r; while (!(r = g.next()).done) { yield 0; check(); }
    F = r.value; ms.factor = now() - t;
    if (!F.positiveDefinite) {
      const d = describeDof(ctx, dofOfFinal[F.badIndex]);
      // the weakest mode (inverse iteration on the scaled matrix plus a small shift) says WHERE the structure can move: the nodes that move most, and the members attached to them
      let where = '', modeInfo = null;
      try {
        const Kd = { n: Ks.n, rowPtr: Ks.rowPtr, colIdx: Ks.colIdx, nnz: Ks.nnz, val: Float64Array.from(Ks.val) };
        for (let i = 0; i < nsolve; i++) for (let p = Kd.rowPtr[i]; p < Kd.rowPtr[i + 1]; p++) if (Kd.colIdx[p] === i) Kd.val[p] += 1e-10;
        const Fd = factorSteps(Kd, { perm }); let rr; while (!(rr = Fd.next()).done);
        if (rr.value.positiveDefinite) {
          let x = new Float64Array(nsolve); for (let i = 0; i < nsolve; i++) x[i] = 1 + ((i * 2654435761) % 1000) / 1000;
          for (let it = 0; it < 25; it++) { x = rr.value.solve(x); let nrm = 0; for (let i = 0; i < nsolve; i++) nrm += x[i] * x[i]; nrm = Math.sqrt(nrm); for (let i = 0; i < nsolve; i++) x[i] /= nrm; }
          const Kx = mulSymLocal(Ks, x); let lam = 0; for (let i = 0; i < nsolve; i++) lam += x[i] * Kx[i];
          const byNode = new Map(), comp = new Map(); for (let i = 0; i < nsolve; i++) { const dd = dofOfFinal[i], nd = Math.floor(dd / 6); byNode.set(nd, (byNode.get(nd) || 0) + x[i] * x[i]); if (!comp.has(nd)) comp.set(nd, [0, 0, 0, 0, 0, 0]); comp.get(nd)[dd % 6] = x[i] / (dsc[i] || 1) * 0 + x[i]; }
          const top = [...byNode.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([nd, w]) => { const tags = new Set(); ctx.frames.forEach((fr) => { if (fr.f.n1 === nd || fr.f.n2 === nd) tags.add(String(fr.f.tag || fr.f.id)); }); ctx.shells.forEach((sh) => { if (sh.s.n.includes(nd)) tags.add(String(sh.s.tag)); }); (model.links || []).forEach((l) => { if (l.n1 === nd || l.n2 === nd) tags.add(String(l.tag || l.id)); }); return { node: nd, comp: comp.get(nd).map((v) => +v.toExponential(2)), x: ctx.nodes[3 * nd], y: ctx.nodes[3 * nd + 1], z: ctx.nodes[3 * nd + 2], share: w, attached: [...tags].slice(0, 6) }; });
          modeInfo = { eigenvalue: lam, nodes: top };
          where = ' The weakest mode (scaled eigenvalue ' + lam.toExponential(2) + ') moves mostly ' + top.map((q) => 'node ' + q.node + ' (' + q.x.toFixed(2) + ', ' + q.y.toFixed(2) + ', ' + q.z.toFixed(2) + ') with ' + q.attached.join(', ') + ' [' + q.comp.join(' ') + ']').join('; ') + '.';
        }
      } catch (err) { /* the diagnosis is a help, not a requirement */ }
      const e = new Error('The structure is a mechanism or unstable (the stiffness matrix is not positive definite) near ' + d.text + '. Check supports, releases and connections around that node.' + where);
      e.mechanism = true; e.node = d.node; e.dof = d.dof; e.mode = modeInfo; throw e;
    }
  } else { ms.order = now() - t; }
  progress(0.7, 'solve'); t = now();
  // ---- solve each case
  const nC = loadCases.length, uCase = [], resid = [], backErr = [], iters = [];
  let Knorm = 0;                                   // max absolute row sum of K
  { const rs = new Float64Array(nsolve); for (let i = 0; i < nsolve; i++) for (let p = K.rowPtr[i]; p < K.rowPtr[i + 1]; p++) { const j = K.colIdx[p], a = Math.abs(K.val[p]); rs[i] += a; if (j !== i) rs[j] += a; } for (let i = 0; i < nsolve; i++) Knorm = Math.max(Knorm, rs[i]); }
  for (let ci = 0; ci < nC; ci++) {
    const rhs = new Float64Array(nsolve);
    for (let i = 0; i < ndof; i++) if (finalIdx[i] >= 0) rhs[finalIdx[i]] = loads[ci][i] + (corr[ci] ? corr[ci][i] : 0);
    let x;
    if (method === 'direct') {
      const rs = new Float64Array(nsolve); for (let i = 0; i < nsolve; i++) rs[i] = rhs[i] * dsc[i];
      const y = F.solve(rs); let prev = Infinity;
      for (let it = 0; it < 8; it++) {              // iterative refinement with an exact residual: thin plates and long beams on springs are badly conditioned
        const r = residualVector(Ks, y, rs); let rn = 0, bn = 0;
        for (let i = 0; i < nsolve; i++) { rn += r[i] * r[i]; bn += rs[i] * rs[i]; }
        if (!(rn > 1e-30 * bn) || rn > 0.25 * prev) break;
        prev = rn;
        const dx = F.solve(r); for (let i = 0; i < nsolve; i++) y[i] += dx[i];
      }
      x = new Float64Array(nsolve); for (let i = 0; i < nsolve; i++) x[i] = y[i] * dsc[i];
    }
    else { const r = pcg(K, rhs, { tol: opts.pcgTol || 1e-12, maxIter: 20 * nsolve + 1000 }); x = r.x; iters.push(r.iterations); if (r.residual > 1e-6) { const e = new Error('PCG did not converge (relative residual ' + r.residual.toExponential(2) + '): the structure may be a mechanism or badly conditioned'); throw e; } }
    {
      const r = residualVector(K, x, rhs); let rn = 0, bn = 0, rinf = 0, binf = 0, xinf = 0;
      for (let i = 0; i < nsolve; i++) { rn += r[i] * r[i]; bn += rhs[i] * rhs[i]; rinf = Math.max(rinf, Math.abs(r[i])); binf = Math.max(binf, Math.abs(rhs[i])); xinf = Math.max(xinf, Math.abs(x[i])); }
      resid.push(bn > 0 ? Math.sqrt(rn / bn) : Math.sqrt(rn));
      backErr.push(rinf / (Knorm * xinf + binf || 1));
    }
    const u = new Float64Array(ndof);
    for (let i = 0; i < ndof; i++) u[i] = finalIdx[i] >= 0 ? x[finalIdx[i]] : (pres[ci] ? pres[ci][i] : 0);
    uCase.push(u);
    progress(0.7 + 0.1 * (ci + 1) / nC, 'solve'); yield 0; check();
  }
  ms.solve = now() - t; t = now();
  // ---- result sets
  const sets = loadCases.map((lc, ci) => ({ id: lc.id, kind: 'case', factors: { [lc.id]: 1 }, parts: [{ id: lc.id, fac: 1, ci }], u: uCase[ci], f: loads[ci], residual: resid[ci], backwardError: backErr[ci] }));
  for (const cb of model.combinations || []) {
    const parts = [], factors = {}, u = new Float64Array(ndof), f = new Float64Array(ndof); let residual = 0, backwardError = 0;
    for (const id of Object.keys(cb.factors)) {
      const ci = loadCases.findIndex((c) => String(c.id) === id); if (ci < 0) throw new Error('combination ' + cb.id + ' names the unknown load case ' + id);
      const fac = cb.factors[id]; parts.push({ id: loadCases[ci].id, fac, ci }); factors[loadCases[ci].id] = fac;
      for (let i = 0; i < ndof; i++) { u[i] += fac * uCase[ci][i]; f[i] += fac * loads[ci][i]; }
      residual += Math.abs(fac) * resid[ci]; backwardError += Math.abs(fac) * backErr[ci];
    }
    sets.push({ id: cb.id, kind: 'combo', factors, parts, u, f, residual, backwardError });
  }
  const nF = ctx.frames.length, nS = ctx.shells.length, nSp = ctx.springs.length, nL = (model.links || []).length, nSpr = (model.springs || []).length, nSup = (model.supports || []).length;
  for (const s of sets) {
    s.fint = new Float64Array(ndof); s.energy = 0;
    s.frames = { S: new Float64Array(12 * nF), uLocal: new Float64Array(12 * nF), ends: new Float64Array(12 * nF), ext: new Float64Array(24 * nF), sigma: new Float64Array(nF).fill(NaN), tau: new Float64Array(nF) };
    s.shells = { centre: new Float64Array(8 * nS), nodal: new Float64Array(32 * nS) };
    s.springForce = new Float64Array(nSpr); s.springReaction = new Float64Array(6 * nSpr); s.linkForce = new Float64Array(4 * nL);
  }
  const ug = new Float64Array(24), ptsAll = Float64Array.from([0, 0, -1, -1, 1, -1, 1, 1, -1, 1]);
  const names6 = ['N', 'Vy', 'Vz', 'T', 'My', 'Mz'];
  for (let i = 0; i < nF; i++) {
    const fr = ctx.frames[i], R = fr.el.R;
    for (const s of sets) {
      for (let k = 0; k < 12; k++) ug[k] = s.u[fr.dofs[k]];
      const ul = rotateVec(ug.subarray(0, 12), R, 4, true), load = combineFrameLoad(s.parts, ctx, caseById, i);
      const r = frameResults(fr.el, ul, load, 0), o = s.frames;
      o.S.set(r.S, 12 * i); o.uLocal.set(r.u, 12 * i);
      for (let c = 0; c < 6; c++) { o.ends[12 * i + c] = r.ends.i[names6[c]]; o.ends[12 * i + 6 + c] = r.ends.j[names6[c]]; const e = r.extremes[names6[c]]; o.ext.set([e.min, e.xMin, e.max, e.xMax], 24 * i + 4 * c); }
      if (r.sigma) o.sigma[i] = r.sigma.max; o.tau[i] = r.tau.max;
      // K u only (the fixed-end part cancels against the equivalent loads in R = K u - f)
      const Ku = new Float64Array(12); let w = 0;
      for (let a = 0; a < 12; a++) { let q = 0; for (let b = 0; b < 12; b++) q += fr.el.K[a * 12 + b] * ul[b]; Ku[a] = q; w += ul[a] * q; }
      s.energy += 0.5 * w;
      const g = rotateVec(Ku, R, 4, false); for (let k = 0; k < 12; k++) s.fint[fr.dofs[k]] += g[k];
    }
    if (now() - lastYield > 20) { lastYield = now(); progress(0.8 + 0.1 * i / Math.max(1, nF), 'recover'); yield 0; check(); }
  }
  for (let i = 0; i < nS; i++) {
    const sh = ctx.shells[i], R = sh.el.R, Kl = sh.el.K;
    for (const s of sets) {
      for (let k = 0; k < 24; k++) ug[k] = s.u[sh.dofs[k]];
      const ul = rotateVec(ug, R, 8, true), v = shellRecover(sh.el, ul, ptsAll);
      s.shells.centre.set(v.subarray(0, 8), 8 * i); s.shells.nodal.set(v.subarray(8), 32 * i);
      const Ku = new Float64Array(24); let w = 0;
      for (let a = 0; a < 24; a++) { let q = 0; for (let b = 0; b < 24; b++) q += Kl[a * 24 + b] * ul[b]; Ku[a] = q; w += ul[a] * q; }
      s.energy += 0.5 * w;
      const g = rotateVec(Ku, R, 8, false); for (let k = 0; k < 24; k++) s.fint[sh.dofs[k]] += g[k];
    }
    if (now() - lastYield > 20) { lastYield = now(); progress(0.9 + 0.08 * i / Math.max(1, nS), 'recover'); yield 0; check(); }
  }
  for (const sp of ctx.springs) {
    const b = springBlock(sp), idx = sp.idx;
    for (const s of sets) {
      let e = 0; for (let k = 0; k < b.dofs.length; k++) e += b.a[k] * s.u[b.dofs[k]];
      const Fs = sp.k * e;
      for (let k = 0; k < b.dofs.length; k++) s.fint[b.dofs[k]] += Fs * b.a[k];
      s.energy += 0.5 * sp.k * e * e;
      // force on node n1 = -F a (a = [-d; d] or [-d] for ground, e measured along d)
      if (sp.owner === 'spring') {
        s.springForce[idx] = Fs;
        for (let c = 0; c < 3; c++) s.springReaction[6 * idx + sp.off + c] = Fs * sp.d[c];
      } else {
        const lk = (model.links || [])[idx];
        // link force on n1 = k (u2 - u1) per translational axis; the rotational part goes to slot 3
        if (sp.off === 0) { for (let c = 0; c < 3; c++) if (sp.d[c] === 1) s.linkForce[4 * idx + c] = Fs; } else s.linkForce[4 * idx + 3] = Fs;
      }
    }
  }
  // ---- reactions, sums, checks
  for (const s of sets) {
    const R = new Float64Array(ndof);
    let work = 0;
    for (let i = 0; i < ndof; i++) {
      if (fixed[i]) { R[i] = s.fint[i] - s.f[i]; }
    }
    // spring forces on the structure at ground springs (their fint share is part of fint at free dofs)
    s.reactionVec = R;
    const mabs = [0], sa = [0, 0, 0, 0, 0, 0], sr = [0, 0, 0, 0, 0, 0], addTo = (acc, node, F, M) => {
      const x = ctx.nodes[3 * node], y = ctx.nodes[3 * node + 1], z = ctx.nodes[3 * node + 2];
      // scale of the moment balance: the absolute moment contributions of the loads and of the reactions
      mabs[0] += Math.max(Math.abs(y * F[2]) + Math.abs(z * F[1]), Math.abs(z * F[0]) + Math.abs(x * F[2]), Math.abs(x * F[1]) + Math.abs(y * F[0])) + Math.abs(M[0]) + Math.abs(M[1]) + Math.abs(M[2]);
      acc[0] += F[0]; acc[1] += F[1]; acc[2] += F[2];
      acc[3] += y * F[2] - z * F[1] + M[0]; acc[4] += z * F[0] - x * F[2] + M[1]; acc[5] += x * F[1] - y * F[0] + M[2];
    };
    for (let n = 0; n < nn; n++) {
      addTo(sa, n, [s.f[6 * n], s.f[6 * n + 1], s.f[6 * n + 2]], [s.f[6 * n + 3], s.f[6 * n + 4], s.f[6 * n + 5]]);
      addTo(sr, n, [R[6 * n], R[6 * n + 1], R[6 * n + 2]], [R[6 * n + 3], R[6 * n + 4], R[6 * n + 5]]);
    }
    for (const sp of ctx.springs) if (sp.n2 < 0) {
      const b = springBlock(sp); let e = 0; for (let k = 0; k < 3; k++) e += b.a[k] * s.u[b.dofs[k]];
      const Fs = sp.k * e, vec = [-Fs * b.a[0], -Fs * b.a[1], -Fs * b.a[2]];   // force exerted by the ground spring on the node
      addTo(sr, sp.n1, sp.off === 0 ? vec : [0, 0, 0], sp.off === 3 ? vec : [0, 0, 0]);
    }
    s.sumApplied = sa; s.sumReactions = sr;
    const fmax = Math.max(1, Math.abs(sa[0]), Math.abs(sa[1]), Math.abs(sa[2])), mmax = Math.max(1, mabs[0]);
    let err = 0;
    for (let c = 0; c < 6; c++) err = Math.max(err, Math.abs(sa[c] + sr[c]) / (c < 3 ? fmax : mmax));
    s.equilibriumError = err;
    // work of the applied loads: 0.5 (u.f over free dofs + reactions . prescribed)
    for (let i = 0; i < ndof; i++) work += 0.5 * s.u[i] * (fixed[i] ? s.fint[i] : s.f[i]);
    s.work = work; s.energyError = Math.abs(s.energy - work) / Math.max(Math.abs(s.energy), 1e-300);
    s.reactions = new Float64Array(6 * nSup);
    (model.supports || []).forEach((sp, k) => { for (let c = 0; c < 6; c++) if (sp.dofs[c]) s.reactions[6 * k + c] = R[6 * sp.node + c]; });
    let best = -1, bn = 0;
    for (let n = 0; n < nn; n++) { const m = Math.hypot(s.u[6 * n], s.u[6 * n + 1], s.u[6 * n + 2]); if (m > best) { best = m; bn = n; } }
    s.maxDisp = { value: Math.max(best, 0), node: bn, x: ctx.nodes[3 * bn], y: ctx.nodes[3 * bn + 1], z: ctx.nodes[3 * bn + 2] };
    delete s.fint; delete s.parts;
  }
  ms.recover = now() - t; ms.total = now() - T0; progress(1, 'done');
  return {
    cases: sets.filter((s) => s.kind === 'case'), combos: sets.filter((s) => s.kind === 'combo'),
    meta: { tags: { frames: ctx.frames.map((f) => f.f.tag), shells: ctx.shells.map((s) => s.s.tag), springs: (model.springs || []).map((s) => s.tag), links: (model.links || []).map((l) => l.tag) },
      ids: { frames: ctx.frames.map((f) => f.f.id), shells: ctx.shells.map((s) => s.s.id), springs: (model.springs || []).map((s) => s.id), links: (model.links || []).map((l) => l.id) } },
    stats: { dofs: ndof, freeDofs: nsolve, nnz: K.nnz, nnzFactor: F ? F.nnzFactor : 0, minPivot: F ? F.minPivot : NaN, maxPivot: F ? F.maxPivot : NaN, positiveDefinite: F ? F.positiveDefinite : true,
      method, ordering, ms, inactive, warnings, pcgIterations: iters },
  };
}

export function solve(model, opts) {
  const g = solveSteps(model, opts); let r;
  while (!(r = g.next()).done);
  return r.value;
}

export async function solveAsync(model, opts) {
  const g = solveSteps(model, opts); let r;
  while (!(r = g.next()).done) await new Promise((res) => setTimeout(res, 0));
  return r.value;
}

// ---- helpers for drawing ----------------------------------------------------------------------------------------------------------------
function setParts(model, set) {
  const ctx = prepareModel(model), caseById = new Map((model.loadCases || []).map((c) => [c.id, c]));
  const parts = Object.keys(set.factors).map((k) => { const lc = (model.loadCases || []).find((c) => String(c.id) === k); return { id: lc.id, fac: set.factors[k] }; });
  return { ctx, caseById, parts };
}

export function frameStationsOf(model, set, elIndex, k) {
  const { ctx, caseById, parts } = setParts(model, set), fr = ctx.frames[elIndex], ug = new Float64Array(12);
  for (let j = 0; j < 12; j++) ug[j] = set.u[fr.dofs[j]];
  return frameResults(fr.el, rotateVec(ug, fr.el.R, 4, true), combineFrameLoad(parts, ctx, caseById, elIndex), k);
}

export function frameDeformed(model, set, elIndex, k, scale = 1) {
  const { ctx, caseById, parts } = setParts(model, set), fr = ctx.frames[elIndex], ug = new Float64Array(12), R = fr.el.R;
  for (let j = 0; j < 12; j++) ug[j] = set.u[fr.dofs[j]];
  const fr01 = []; for (let i = 0; i < k; i++) fr01.push(k > 1 ? i / (k - 1) : 0);
  const st = frameStationValues(fr.el, rotateVec(ug, R, 4, true), combineFrameLoad(parts, ctx, caseById, elIndex), fr01), out = new Float64Array(3 * k);
  for (let i = 0; i < k; i++) {
    const lx = st.ux[i], ly = st.uy[i], lz = st.uz[i];
    for (let c = 0; c < 3; c++) out[3 * i + c] = fr.p1[c] + fr01[i] * (fr.p2[c] - fr.p1[c]) + scale * (R[c] * lx + R[3 + c] * ly + R[6 + c] * lz);
  }
  return out;
}

export function shellNodalAverage(model, set, field) {
  const ctx = prepareModel(model), sum = new Float64Array(ctx.nn), cnt = new Float64Array(ctx.nn), ref = new Array(ctx.nn).fill(null);
  const fi = SHELL_FIELDS.indexOf(field);
  ctx.shells.forEach((sh, e) => {
    const nodal = set.shells.nodal;
    for (let c = 0; c < 4; c++) {
      const node = sh.s.n[c], R = sh.el.R;
      if (!ref[node]) ref[node] = R; else { const r0 = ref[node]; if (R[0] * r0[0] + R[1] * r0[1] + R[2] * r0[2] < 0.999 || R[3] * r0[3] + R[4] * r0[4] + R[5] * r0[5] < 0.999) continue; }
      const v8 = nodal.subarray(32 * e + 8 * c, 32 * e + 8 * c + 8);
      let val;
      if (fi >= 0) val = v8[fi];
      else { const d = shellDerived(v8, sh.s.t); val = field === 'vmTop' ? d.vmTop : field === 'vmBot' ? d.vmBot : field === 'm1' ? d.m1 : d.m2; }
      sum[node] += val; cnt[node]++;
    }
  });
  const out = new Float64Array(ctx.nn);
  for (let i = 0; i < ctx.nn; i++) out[i] = cnt[i] ? sum[i] / cnt[i] : NaN;
  return out;
}
