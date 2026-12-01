// A diagnostic for z-fighting: pairs of visible faces that lie in the same plane (within about 1 mm), face the
// same way (or one of them is double-sided) and overlap by more than a few cm2. Two such faces get the same depth
// and flicker where they overlap, unless they have different polygon offsets (the one with the smaller offset wins
// everywhere) or are separated some other way.
//
// app.findCoplanar() returns { pairs, handled, unhandled, groups }. It reads the geometry the page draws: the
// proxies of the batches (house, services) with their per-part polygon offset, and every other visible mesh.
// "handled" means the two sides have a different effective offset (or one is a decal drawn after the other).
import * as THREE from 'three';
import { app } from './app.js';

const MIN_AREA = 0.0005;      // m2: overlap that shows
const TOL = 0.0012;           // m: the planes are the same

function vis(o) { for (; o; o = o.parent) if (!o.visible) return false; return true; }
const ownerName = o => {
  for (let p = o; p; p = p.parent) {
    if (p.userData && p.userData.thingId) return 'svc:' + (app.svc && app.svc.thingFor(p.userData.thingId) ? (app.svc.thingFor(p.userData.thingId).d.type || p.userData.thingId) : p.userData.thingId);
    if (p.userData && p.userData.guid) { const n = app.nodeByGuid.get(p.userData.guid); return (n ? n.c.replace('Ifc', '') : 'plate') + (o.userData.role ? '/' + o.userData.role : ''); }
  }
  return o.name || o.type;
};

const thingOf = o => { for (let p = o; p; p = p.parent) if (p.userData && p.userData.thingId) return p.userData.thingId; return null; };
// the corners of a fixture's body box in the world (fixtures.js Kit: the first piece), for the faces of that fixture: only those at or beyond the body's
// surface along their own normal can be seen
const bodyCache = new Map();
const bodyCorners = o => {
  let g = o; while (g && !(g.userData && g.userData.bodyBox)) g = g.parent; if (!g) return null;
  if (bodyCache.has(g)) return bodyCache.get(g);
  const B = g.userData.bodyBox, c = [0, 1, 2, 3, 4, 5, 6, 7].map(k => new THREE.Vector3(k & 1 ? B.max.x : B.min.x, k & 2 ? B.max.y : B.min.y, k & 4 ? B.max.z : B.min.z).applyMatrix4(g.matrixWorld));
  bodyCache.set(g, c); return c;
};
const seen = t => !t.body || t.n.dot(t.a) >= Math.max(...t.body.map(c => t.n.dot(c))) - 0.0015;
export function collect() {
  const tris = [];
  app.scene.updateMatrixWorld(true);
  const sets = new Set();
  app.scene.traverse(o => {
    if (!o.isMesh || o.isInstancedMesh || o.isSprite) return;
    if (o.userData.batch) return;                       // the merged meshes: their proxies are read instead
    if (o.name === 'baseSky' || o.name === 'skyDome') return;
    if (!vis(o)) return;
    const els = o.userData.els, batched = !!(els && els[0]) || !!o.userData.el;
    const m = Array.isArray(o.material) ? o.material[0] : o.material;
    if (!batched && m && m.visible === false) return;   // invisible hit boxes
    const g = o.geometry, P = g.attributes.position; if (!P) return;
    const el = batched ? (o.userData.el || els.find(e => e && e.set.root.visible)) : null;
    if (batched && !el) return;
    const label = ownerName(o);
    if (label === 'Space' && app.rooms && app.rooms.getStyle && app.rooms.getStyle() !== 'fill') return;   // a room volume is drawn as lines, not as faces, except in the fill style
    const idx = g.index;
    const n = (idx ? idx.count : P.count) / 3, mw = o.matrixWorld;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let t = 0; t < n; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      a.fromBufferAttribute(P, i0).applyMatrix4(mw); b.fromBufferAttribute(P, i1).applyMatrix4(mw); c.fromBufferAttribute(P, i2).applyMatrix4(mw);
      let off = 0, side = 0, look = '';
      if (batched) {
        let part = el.parts[0];
        if (el.parts.length > 1 && g.groups.length) { const gi = g.groups.findIndex(gr => i0 >= gr.start && i0 < gr.start + gr.count); if (gi >= 0 && el.parts[gi]) part = el.parts[gi]; }
        off = part.spec.offset || 0; side = part.spec.side || 0; look = part.base.getHexString() + '|' + (part.spec.map ? part.spec.map.uuid : '') + '|' + part.alpha0;
      } else { look = m && m.color ? m.color.getHexString() + '|' + (m.map ? m.map.uuid : '') + '|' + m.opacity : o.uuid; off = m && m.polygonOffset ? m.polygonOffsetFactor : 0; side = m ? m.side : 0; if (m && m.transparent && m.depthWrite === false) off -= 0.5; }
      tris.push({ a: a.clone(), b: b.clone(), c: c.clone(), owner: o, label, off, side, look, ro: o.renderOrder || 0, thing: thingOf(o), body: bodyCorners(o) });
    }
  });
  return tris;
}

const n3 = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
function prep(t) {
  e1.subVectors(t.b, t.a); e2.subVectors(t.c, t.a); n3.crossVectors(e1, e2);
  const area = n3.length() / 2; if (area < 1e-5) return false;
  n3.normalize(); t.area = area; t.n = n3.clone(); t.d = n3.dot(t.a); return true;
}
// area of the intersection of two coplanar triangles, in 2D after dropping the dominant axis
function overlap(t, u) {
  const k = Math.abs(t.n.x) > Math.abs(t.n.y) ? (Math.abs(t.n.x) > Math.abs(t.n.z) ? 0 : 2) : (Math.abs(t.n.y) > Math.abs(t.n.z) ? 1 : 2);
  const f = (p) => k === 0 ? [p.y, p.z] : k === 1 ? [p.x, p.z] : [p.x, p.y];
  let P = [f(t.a), f(t.b), f(t.c)]; const Q = [f(u.a), f(u.b), f(u.c)];
  const sgn = (A) => (A[1][0] - A[0][0]) * (A[2][1] - A[0][1]) - (A[1][1] - A[0][1]) * (A[2][0] - A[0][0]);
  if (sgn(Q) < 0) Q.reverse(); if (sgn(P) < 0) P.reverse();
  for (let i = 0; i < 3 && P.length; i++) {
    const A = Q[i], B = Q[(i + 1) % 3], out = [];
    const inside = (p) => (B[0] - A[0]) * (p[1] - A[1]) - (B[1] - A[1]) * (p[0] - A[0]) >= -1e-9;
    for (let j = 0; j < P.length; j++) {
      const C = P[j], D = P[(j + 1) % P.length], ci = inside(C), di = inside(D);
      if (ci) out.push(C);
      if (ci !== di) {
        const dx = D[0] - C[0], dy = D[1] - C[1], ex = B[0] - A[0], ey = B[1] - A[1], den = dx * ey - dy * ex;
        if (Math.abs(den) > 1e-12) { const s = ((A[0] - C[0]) * ey - (A[1] - C[1]) * ex) / den; out.push([C[0] + dx * s, C[1] + dy * s]); }
      }
    }
    P = out;
  }
  let s = 0; for (let i = 0; i < P.length; i++) { const p = P[i], q = P[(i + 1) % P.length]; s += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(s) / 2;
}

export function findCoplanar() {
  const tris = collect().filter(prep);
  const buckets = new Map();
  const key = (t, dq) => [Math.round(t.n.x * 50), Math.round(t.n.y * 50), Math.round(t.n.z * 50), dq].join(',');
  tris.forEach((t, i) => {
    // one orientation per plane, so back-to-back faces meet in the same bucket
    let flip = t.n.x < -1e-6 || (Math.abs(t.n.x) <= 1e-6 && (t.n.y < -1e-6 || (Math.abs(t.n.y) <= 1e-6 && t.n.z < 0)));
    t.flip = flip; if (flip) { t.n.negate(); t.d = -t.d; t.facing = -1; } else t.facing = 1;
    const dq = Math.round(t.d / 0.002);
    for (const k of [dq - 1, dq, dq + 1]) { const kk = key(t, k); if (k === dq) { (buckets.get(kk) || buckets.set(kk, []).get(kk)).push(i); } }
  });
  const groups = new Map(), pairs = [];
  for (const [kk, list] of buckets) {
    const parts = kk.split(','), dq = +parts[3];
    const neigh = [list]; for (const dd of [1]) { const nk = [parts[0], parts[1], parts[2], dq + dd].join(','); if (buckets.has(nk)) neigh.push(buckets.get(nk)); }
    for (let li = 0; li < neigh.length; li++) {
      const L2 = neigh[li];
      for (let i = 0; i < list.length; i++) for (let j = li === 0 ? i + 1 : 0; j < L2.length; j++) {
        const t = tris[list[i]], u = tris[L2[j]];
        if (t.owner === u.owner) continue;
        if (Math.abs(t.d - u.d) > TOL) continue;
        const same = t.facing * 1 === u.facing;     // same facing after the flip means same original orientation
        const dsided = t.side === THREE.DoubleSide || u.side === THREE.DoubleSide;
        if (!same && !dsided) continue;            // back to back, both single-sided: only one is ever seen
        if (t.a.distanceToSquared(u.a) > 400) continue;
        const A = overlap(t, u); if (!(A > MIN_AREA)) continue;
        const handled = t.off !== u.off || t.ro !== u.ro || (t.look !== '' && t.look === u.look);   // the same colour and texture: flicker cannot be seen
        const names = [t.label, u.label].sort().join(' | ');
        const gk = names + (handled ? ' [handled]' : '');
        const g = groups.get(gk) || groups.set(gk, { pair: names, handled, n: 0, area: 0, at: t.a.toArray().map(v => +v.toFixed(2)), off: [t.off, u.off] }).get(gk);
        g.n++; g.area += A; pairs.push(1);
      }
    }
  }
  const list = [...groups.values()].map(g => ({ ...g, area: +g.area.toFixed(3) })).sort((a, b) => b.area - a.area);
  return { triangles: tris.length, pairs: pairs.length, handled: list.filter(g => g.handled), unhandled: list.filter(g => !g.handled), groups: list.length };
}

// depthPairs(geometries, mm = 15): for a few geometries in one frame (the material groups of one fixture, fixtures.js), which one stands in front of which:
// faces that are parallel, face the same way, overlap seen along their normal and lie up to `mm` apart. Returns { front: [[i, j], ...] (i in front of j),
// same: [[i, j], ...] (in one plane, within 1.2 mm) }. The polygon offsets of the groups follow it (the front one gets the lower offset).
// `keep(tri)` (optional) leaves out faces that cannot be seen (the back of a plate inside the body): tri has a, b, c and n, the face's own normal.
export function depthPairs(geos, mm = 15, keep = null) {
  const tol = mm / 1000, tris = [], buckets = new Map(), front = new Map(), same = new Set();
  geos.forEach((g, gi) => {
    const P = g.attributes.position, idx = g.index, n = (idx ? idx.count : P.count) / 3;
    for (let t = 0; t < n; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      const tr = { a: new THREE.Vector3().fromBufferAttribute(P, i0), b: new THREE.Vector3().fromBufferAttribute(P, i1), c: new THREE.Vector3().fromBufferAttribute(P, i2), gi };
      if (!prep(tr) || (keep && !keep(tr))) continue;
      const flip = tr.n.x < -1e-6 || (Math.abs(tr.n.x) <= 1e-6 && (tr.n.y < -1e-6 || (Math.abs(tr.n.y) <= 1e-6 && tr.n.z < 0)));
      tr.facing = flip ? -1 : 1; if (flip) { tr.n.negate(); tr.d = -tr.d; }
      const k = [Math.round(tr.n.x * 50), Math.round(tr.n.y * 50), Math.round(tr.n.z * 50)].join(',') + '|' + Math.floor(tr.d / tol);
      (buckets.get(k) || buckets.set(k, []).get(k)).push(tris.length); tris.push(tr);
    }
  });
  for (const [k, list] of buckets) {
    const [n, dq] = k.split('|'), near = [list, buckets.get(n + '|' + (+dq + 1)) || []];
    for (let li = 0; li < 2; li++) for (let i = 0; i < list.length; i++) for (let j = li === 0 ? i + 1 : 0; j < near[li].length; j++) {
      const t = tris[list[i]], u = tris[near[li][j]];
      if (t.gi === u.gi || t.facing !== u.facing || t.n.dot(u.n) < 0.9998) continue;
      const gap = Math.abs(t.d - u.d); if (gap > tol) continue;
      const A = overlap(t, u); if (!(A > 1e-6)) continue;
      if (gap < TOL) { same.add(Math.min(t.gi, u.gi) + ',' + Math.max(t.gi, u.gi)); continue; }
      const tf = (t.d - u.d) * t.facing > 0, key = tf ? t.gi + ',' + u.gi : u.gi + ',' + t.gi; front.set(key, (front.get(key) || 0) + A);
    }
  }
  return { front: [...front].map(([k, a]) => [...k.split(',').map(Number), a]), same: [...same].map(x => x.split(',').map(Number)) };   // front: [i, j, the overlapping area in m2]
}

// app.findNearCoplanar(mm = 15): pairs of faces that are parallel (within about 1 degree), face the same way, overlap seen along their normal and lie a
// small distance apart (more than the 1.2 mm of findCoplanar, at most `mm`): a detail a few millimetres in front of a body (a device front, a plate, a
// louvre). Near the camera the depth buffer tells them apart; far away (or with a small near plane) both get the same depth and the one behind can win.
// The front face must then win by its polygon offset (a lower offset than the face behind it, batch.js): such a pair is "handled". Returns
// { pairs, handled, unhandled, groups } with each group { pair: 'front | back', handled, n, area, gapMm, at, off: [front, back] }.
export function findNearCoplanar(mm = 15) {
  bodyCache.clear();
  const tol = mm / 1000, tris = collect().filter(t => prep(t) && seen(t)), buckets = new Map();
  const nk = t => [Math.round(t.n.x * 50), Math.round(t.n.y * 50), Math.round(t.n.z * 50)].join(',');
  tris.forEach((t, i) => {
    const flip = t.n.x < -1e-6 || (Math.abs(t.n.x) <= 1e-6 && (t.n.y < -1e-6 || (Math.abs(t.n.y) <= 1e-6 && t.n.z < 0)));
    t.facing = flip ? -1 : 1; if (flip) { t.n.negate(); t.d = -t.d; }
    const k = nk(t) + '|' + Math.floor(t.d / tol); (buckets.get(k) || buckets.set(k, []).get(k)).push(i);
  });
  const groups = new Map(); let pairs = 0;
  for (const [k, list] of buckets) {
    const [n, dq] = k.split('|'), near = [list, buckets.get(n + '|' + (+dq + 1)) || []];
    for (let li = 0; li < 2; li++) for (let i = 0; i < list.length; i++) for (let j = li === 0 ? i + 1 : 0; j < near[li].length; j++) {
      const t = tris[list[i]], u = tris[near[li][j]];
      if (t.owner === u.owner && t.look === u.look) continue;
      const gap = Math.abs(t.d - u.d); if (gap <= TOL || gap > tol) continue;
      if (t.facing !== u.facing && t.side !== THREE.DoubleSide && u.side !== THREE.DoubleSide) continue;   // back to back
      if (t.n.dot(u.n) < 0.9998) continue;                                                              // within about 1 degree
      if (t.a.distanceToSquared(u.a) > 400) continue;
      const A = overlap(t, u); if (!(A > MIN_AREA)) continue;
      // the one in front: further along the normal the faces show (the original orientation of t)
      const tFront = (t.d - u.d) * t.facing > 0, front = tFront ? t : u, back = tFront ? u : t;
      const handled = front.off < back.off || front.ro > back.ro || (front.look !== '' && front.look === back.look);
      const own = !!front.thing && front.thing === back.thing, names = front.label + ' | ' + back.label, gk = names + (own ? ' [own]' : '') + (handled ? ' [handled]' : '');   // own: two faces of one thing
      const g = groups.get(gk) || groups.set(gk, { pair: names, own, things: own ? [front.thing] : [front.thing, back.thing].filter(Boolean), handled, n: 0, area: 0, gapMm: +(gap * 1000).toFixed(1), at: front.a.toArray().map(v => +v.toFixed(2)), off: [front.off, back.off] }).get(gk);
      g.n++; g.area += A; g.gapMm = Math.min(g.gapMm, +(gap * 1000).toFixed(1)); pairs++;
    }
  }
  const out = [...groups.values()].map(g => ({ ...g, area: +g.area.toFixed(3) })).sort((a, b) => b.area - a.area);
  return { triangles: tris.length, pairs, handled: out.filter(g => g.handled), unhandled: out.filter(g => !g.handled), groups: out.length };
}
