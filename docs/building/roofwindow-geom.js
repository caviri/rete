// The geometry of the roof window (data 2026-11-30, `roofWindow`): the roof plane and its (u, v, depth) coordinates, a real hole cut in the triangles of the roof
// slab, the cut rafter clipped between its trimmers, and the oriented timber boxes of the trimmers and stubs. No state, no scene: roofwindow.js, structure.js and
// fixtures-roofwindow.js use it.
//   plane: point(u, v, d) = origin + u * basis.u + v * basis.v - d * basis.n (d: depth below the outer face of the slab; u to the right seen from outside, v up the slope)
// Everything comes from `app.systems.roofWindow`; without it nothing here does anything.
import * as THREE from 'three';
import { app } from './app.js';

const V3 = THREE.Vector3;
export const rwData = () => (app.systems && app.systems.roofWindow) || null;

export function planeOf(rw) {
  const p = rw.plane, B = p.basis, O = new V3(...p.origin), U = new V3(...B.u), V = new V3(...B.v), N = new V3(...B.n);
  const basis = new THREE.Matrix4().makeBasis(U, V, N);   // local x along u, y up the slope, z out of the roof: right handed
  return {
    O, U, V, N, basis,
    pt: (u, v, d = 0) => O.clone().addScaledVector(U, u).addScaledVector(V, v).addScaledVector(N, -d),
    uvd: P => { const r = P.clone().sub(O); return { u: r.dot(U), v: r.dot(V), d: -r.dot(N) }; },
    // a matrix that takes a local point (x across, y along the slope, z out of the roof) to the world, at the plane point (u, v, d)
    at(u, v, d = 0) { return basis.clone().setPosition(O.clone().addScaledVector(U, u).addScaledVector(V, v).addScaledVector(N, -d)); },
  };
}
const rectOf = cs => { const us = cs.map(c => c[0]), vs = cs.map(c => c[1]); return { u0: Math.min(...us), u1: Math.max(...us), v0: Math.min(...vs), v1: Math.max(...vs) }; };

// ---------- geometry helpers: triangle lists ----------
const trisOf = geo => { const P = geo.attributes.position, I = geo.index, n = I ? I.count : P.count, out = []; for (let i = 0; i + 2 < n; i += 3) out.push([0, 1, 2].map(k => new V3().fromBufferAttribute(P, I ? I.getX(i + k) : i + k))); return out; };   // the GLB's geometry is indexed until the batches are made
const normalOf = t => new V3().subVectors(t[1], t[0]).cross(new V3().subVectors(t[2], t[0])).normalize();
function geoOf(tris) {
  const pos = new Float32Array(tris.length * 9), nor = new Float32Array(tris.length * 9), uv = new Float32Array(tris.length * 6);
  tris.forEach((t, i) => { const n = normalOf(t); for (let k = 0; k < 3; k++) { pos.set([t[k].x, t[k].y, t[k].z], i * 9 + k * 3); nor.set([n.x, n.y, n.z], i * 9 + k * 3); } });
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeBoundingBox(); g.computeBoundingSphere(); return g;
}
const area2 = p => { let s = 0; for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a.u * b.v - b.u * a.v; } return s; };
// Sutherland-Hodgman against f(point) >= 0
function clipPoly(poly, f) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], fa = f(a), fb = f(b);
    if (fa >= 0) out.push(a);
    if ((fa >= 0) !== (fb >= 0)) { const s = fa / (fa - fb); out.push({ u: a.u + (b.u - a.u) * s, v: a.v + (b.v - a.v) * s }); }
  }
  return out;
}

// The slab with the hole. Every face parallel to the roof plane that overlaps the opening is cut into the pieces around the rectangle (the corners of the rectangle are
// vertices of the pieces beside it, so there is no T-junction), and four faces line the hole through the slab's thickness. Everything else is copied. Returns a new
// non-indexed geometry (position, normal, uv), or null when the opening misses the mesh.
export function cutSlab(src, rw) {
  const P = planeOf(rw), R = rectOf(rw.opening.cornersUV), eps = 1e-9;
  const corners = [[R.u0, R.v0], [R.u1, R.v0], [R.u1, R.v1], [R.u0, R.v1]];
  const out = []; let T = null, Dt = null, hit = false;
  const regions = [   // the four disjoint pieces of the plane outside the rectangle
    [p => R.u0 - p.u],
    [p => p.u - R.u1],
    [p => p.u - R.u0, p => R.u1 - p.u, p => R.v0 - p.v],
    [p => p.u - R.u0, p => R.u1 - p.u, p => p.v - R.v1],
  ];
  for (const t of trisOf(src)) {
    const fn = normalOf(t), dn = fn.dot(P.N);
    if (Math.abs(dn) < 0.999) { out.push(t); continue; }
    const q = t.map(x => P.uvd(x)), d = q[0].d;
    if (dn < 0 && T == null) T = d; if (dn > 0 && Dt == null) Dt = d;
    const lo = { u: Math.min(...q.map(x => x.u)), v: Math.min(...q.map(x => x.v)) }, hi = { u: Math.max(...q.map(x => x.u)), v: Math.max(...q.map(x => x.v)) };
    if (hi.u <= R.u0 + eps || lo.u >= R.u1 - eps || hi.v <= R.v0 + eps || lo.v >= R.v1 - eps) { out.push(t); continue; }
    hit = true;
    for (const fs of regions) {
      let poly = q.map(x => ({ u: x.u, v: x.v }));
      for (const f of fs) { poly = clipPoly(poly, f); if (poly.length < 3) break; }
      if (poly.length < 3) continue;
      // the corners of the hole that lie on an edge of this piece become its vertices
      const withTj = [];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length]; withTj.push(a);
        const ins = corners.map(([cu, cv]) => ({ u: cu, v: cv })).filter(c => {
          const abu = b.u - a.u, abv = b.v - a.v, l2 = abu * abu + abv * abv; if (l2 < 1e-18) return false;
          const s = ((c.u - a.u) * abu + (c.v - a.v) * abv) / l2, cr = (c.u - a.u) * abv - (c.v - a.v) * abu;
          return s > 1e-7 && s < 1 - 1e-7 && Math.abs(cr) / Math.sqrt(l2) < 1e-7;
        }).sort((c1, c2) => ((c1.u - a.u) * (b.u - a.u) + (c1.v - a.v) * (b.v - a.v)) - ((c2.u - a.u) * (b.u - a.u) + (c2.v - a.v) * (b.v - a.v)));
        withTj.push(...ins);
      }
      for (let i = 1; i + 1 < withTj.length; i++) {
        const tri = [withTj[0], withTj[i], withTj[i + 1]];
        if (Math.abs(area2(tri)) < 1e-12) continue;
        const v3 = tri.map(x => P.pt(x.u, x.v, d));
        if (normalOf(v3).dot(fn) < 0) v3.reverse();
        out.push(v3);
      }
    }
  }
  if (!hit) return null;
  if (T == null) T = 0.2; if (Dt == null) Dt = 0;
  // the reveal of the slab: four faces from the outer face to the underside, facing the middle of the hole
  const cen = { u: (R.u0 + R.u1) / 2, v: (R.v0 + R.v1) / 2 };
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4], mid = { u: (a[0] + b[0]) / 2, v: (a[1] + b[1]) / 2 };
    const inward = P.U.clone().multiplyScalar(cen.u - mid.u).addScaledVector(P.V, cen.v - mid.v).normalize();
    const q = [P.pt(a[0], a[1], Dt), P.pt(b[0], b[1], Dt), P.pt(b[0], b[1], T), P.pt(a[0], a[1], T)];
    for (const tri of [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]) out.push(normalOf(tri).dot(inward) < 0 ? [tri[0], tri[2], tri[1]] : tri);
  }
  return geoOf(out);
}

// ---------- a convex solid clipped by a plane, closed again with a cap ----------
// keeps the part with dot(p, n) - c <= 0
function clipConvex(tris, n, c) {
  const out = [], on = [], tol = 1e-6;
  const f = p => p.dot(n) - c;
  for (const t of tris) {
    const poly = [];
    for (let i = 0; i < 3; i++) {
      const a = t[i], b = t[(i + 1) % 3], fa = f(a), fb = f(b);
      if (fa <= 0) poly.push(a);
      if ((fa <= 0) !== (fb <= 0)) poly.push(a.clone().lerp(b, fa / (fa - fb)));
    }
    if (poly.length < 3) continue;
    for (const p of poly) if (Math.abs(f(p)) < tol && !on.some(q => q.distanceTo(p) < tol)) on.push(p.clone());
    for (let i = 1; i + 1 < poly.length; i++) { const tri = [poly[0], poly[i], poly[i + 1]]; if (new V3().subVectors(tri[1], tri[0]).cross(new V3().subVectors(tri[2], tri[0])).length() > 1e-12) out.push(tri); }
  }
  if (on.length >= 3) {
    const ctr = on.reduce((s, p) => s.add(p), new V3()).multiplyScalar(1 / on.length), e1 = new V3().subVectors(on[0], ctr).normalize(), e2 = new V3().crossVectors(n, e1).normalize();
    on.sort((p, q) => Math.atan2(p.clone().sub(ctr).dot(e2), p.clone().sub(ctr).dot(e1)) - Math.atan2(q.clone().sub(ctr).dot(e2), q.clone().sub(ctr).dot(e1)));
    for (let i = 1; i + 1 < on.length; i++) { const tri = [on[0], on[i], on[i + 1]]; out.push(normalOf(tri).dot(n) < 0 ? [tri[0], tri[2], tri[1]] : tri); }
  }
  return out;
}
// The cut rafter: only what lies outside the interval structure.cutRafter.removedAlongSlopeM (along the slope from the eaves line, perpendicular cuts)
export function clipRafter(src, rw) {
  const cr = rw.structure && rw.structure.cutRafter; if (!cr || !Array.isArray(cr.removedAlongSlopeM)) return null;
  const P = planeOf(rw), [a, b] = cr.removedAlongSlopeM, base = P.O.dot(P.V), tris = trisOf(src);
  const lo = clipConvex(tris, P.V.clone(), base + a), hi = clipConvex(tris, P.V.clone().negate(), -(base + b));
  return geoOf([...lo, ...hi]);
}

// A timber member of the opening as an oriented box in world coordinates: a trimmer (length across, along u), a stub (length along the slope). null for any other node.
export function memberGeometry(node, rw = rwData()) {
  if (!rw || !node || !node.props || node.props.opening !== rw.id || !node.p) return null;
  const pr = node.props, P = planeOf(rw);
  let dims;
  if (node.type === 'roof-trimmer') dims = [pr.lengthM ?? node.size[0], pr.b ?? 0.08, pr.h ?? 0.16];
  else if (node.type === 'rafter-stub') dims = [pr.b ?? 0.08, pr.lengthM, pr.h ?? 0.158];
  else return null;
  const g = new THREE.BoxGeometry(dims[0], dims[1], dims[2]); g.applyMatrix4(P.basis.clone().setPosition(new V3(...node.p)));
  return g;
}
