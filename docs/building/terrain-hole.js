// The opening in the ground over the outside cellar stair (data 2026-12-07, `basement.exteriorStair.terrainOpening`): the terrain, the ground plane, the contact shadow and
// whatever else covers the stairwell are cut by this rectangle, PAGE-SIDE (the land data is not changed).
//   app.terrainHole = { rect: [x0, y0, x1, y1], zBottom, zTop, inside(x, y, margin), patch(material), patched() -> names, uniform }
// How: a fragment of a patched material whose world position lies in the rectangle is discarded (one uniform, one `discard`, no triangles are cut, so the terrain keeps its
// smooth normals and the cover texture, the cloud shadows and the wetness of the scenery material go on working). A hole therefore shows what is below it: the stairwell
// (stair, walls, door), never the sky: the walls and the stair slab are always drawn (basement.js, the outside parts).
// Nothing of the garden is hidden (land data 2026-12-07 routes the stones, tufts and flowers round the stairwell; facade.js lays the gravel bed round it). The terrain pad of the structure model (structure.js cuts its box round `rect`).
// Not used for the services batches: those are shared by many things and a discard there would cut the walls and the foot drain.
import * as THREE from 'three';
import { app } from './app.js';

const UNI = { uHole: { value: new THREE.Vector4(0, 0, 0, 0) } };   // x0 y0 x1 y1; an empty rectangle cuts nothing
const names = new Set();

export function patchHole(mat, name = '') {
  if (!mat || mat.userData.holePatched) return mat;
  mat.userData.holePatched = true; if (name) names.add(name);
  const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey ? mat.customProgramCacheKey() : '';
  mat.onBeforeCompile = (s, r) => {
    if (prev) prev(s, r);
    s.uniforms.uHole = UNI.uHole;
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHoleW;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vHoleW = (modelMatrix * instanceMatrix * vec4(transformed, 1.)).xyz;
        #else
          vHoleW = (modelMatrix * vec4(transformed, 1.)).xyz;
        #endif`);
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec4 uHole; varying vec3 vHoleW;')
      .replace('void main() {', 'void main() {\n  if (vHoleW.x > uHole.x && vHoleW.x < uHole.z && vHoleW.y > uHole.y && vHoleW.y < uHole.w) discard;');
  };
  mat.customProgramCacheKey = () => key + '-hole';
  mat.needsUpdate = true;
  return mat;
}

export function initTerrainHole(systems) {
  const E = systems && systems.basement && systems.basement.exteriorStair, T = E && E.terrainOpening;
  if (!T || !Array.isArray(T.rect)) return null;
  const rect = T.rect.slice();
  UNI.uHole.value.set(rect[0], rect[1], rect[2], rect[3]);
  const api = app.terrainHole = {
    rect, zBottom: T.zBottom, zTop: T.zTop, uniform: UNI.uHole,
    inside: (x, y, m = 0) => x > rect[0] - m && x < rect[2] + m && y > rect[1] - m && y < rect[3] + m,
    patch: (mat, name) => patchHole(mat, name),
    patched: () => [...names], lawnCut: [],
    // a rectangle round the opening that the tests and the structure pad use: the four boxes that remain of a box [x0, y0, z0, x1, y1, z1] with the opening cut out of it
    around: b => {
      const [x0, y0, z0, x1, y1, z1] = b, out = [], r = rect, ca = Math.max(x0, r[0]), cb = Math.min(x1, r[2]), da = Math.max(y0, r[1]), db = Math.min(y1, r[3]);
      if (cb <= ca || db <= da) return [b.slice()];
      if (ca > x0) out.push([x0, y0, z0, ca, y1, z1]); if (cb < x1) out.push([cb, y0, z0, x1, y1, z1]);
      if (da > y0) out.push([ca, y0, z0, cb, da, z1]); if (db < y1) out.push([ca, db, z0, cb, y1, z1]);
      return out;
    },
  };
  // the ground plane and the contact shadow exist already (scene.js); the terrain mesh and the scenery's ground are patched when they are made (land-view.js, scenery.js)
  const L = app.lighting;
  if (L) { try { patchHole(L.ground().material, 'ground'); } catch { /* none */ } try { patchHole(L.contact().material, 'contact'); } catch { /* none */ } }
  return api;
}

// ---------- the lawn plate of the model ----------
// The GLB carries a plain lawn plate (a mesh with no node of the graph, under and round the house; ground.js hides it while the scenery is on or a cutaway is on). It is batched like the
// house (batch.js), so a shader cannot cut it: its triangles are cut at the rectangle BEFORE the batches are made (main.js, where the roof window's hole is cut), keeping the uv, with
// the four faces of the reveal. With the scenery off it would otherwise cover the stairwell (a check ray-tests this).
const V3 = THREE.Vector3;
function clipPoly(poly, f) {   // Sutherland-Hodgman against f(p) >= 0; a vertex is { p: Vector3, uv: [u, v] | null }
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], fa = f(a.p), fb = f(b.p);
    if (fa >= 0) out.push(a);
    if ((fa >= 0) !== (fb >= 0)) { const t = fa / (fa - fb); out.push({ p: a.p.clone().lerp(b.p, t), uv: a.uv && b.uv ? [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t] : null }); }
  }
  return out;
}
export function holeGeometry(src, matrixWorld, rect) {
  const [x0, y0, x1, y1] = rect, P = src.attributes.position, UV = src.attributes.uv, I = src.index, n = I ? I.count : P.count, inv = matrixWorld.clone().invert();
  const regions = [[p => x0 - p.x], [p => p.x - x1], [p => p.x - x0, p => x1 - p.x, p => y0 - p.y], [p => p.x - x0, p => x1 - p.x, p => p.y - y1]];
  const out = []; let hit = 0, zLo = Infinity, zHi = -Infinity;
  for (let i = 0; i + 2 < n; i += 3) {
    const tri = [0, 1, 2].map(k => { const ix = I ? I.getX(i + k) : i + k; return { p: new V3().fromBufferAttribute(P, ix).applyMatrix4(matrixWorld), uv: UV ? [UV.getX(ix), UV.getY(ix)] : null }; });
    const lo = { x: Math.min(...tri.map(q => q.p.x)), y: Math.min(...tri.map(q => q.p.y)) }, hi = { x: Math.max(...tri.map(q => q.p.x)), y: Math.max(...tri.map(q => q.p.y)) };
    for (const q of tri) { zLo = Math.min(zLo, q.p.z); zHi = Math.max(zHi, q.p.z); }
    if (hi.x <= x0 + 1e-9 || lo.x >= x1 - 1e-9 || hi.y <= y0 + 1e-9 || lo.y >= y1 - 1e-9) { out.push(tri); continue; }
    hit++;
    const fn = new V3().subVectors(tri[1].p, tri[0].p).cross(new V3().subVectors(tri[2].p, tri[0].p));
    for (const fs of regions) {
      let poly = tri.map(q => ({ p: q.p.clone(), uv: q.uv }));
      for (const f of fs) { poly = clipPoly(poly, f); if (poly.length < 3) break; }
      for (let k = 1; k + 1 < poly.length; k++) {
        const q = [poly[0], poly[k], poly[k + 1]], qn = new V3().subVectors(q[1].p, q[0].p).cross(new V3().subVectors(q[2].p, q[0].p));
        if (qn.lengthSq() < 1e-16) continue;
        out.push(qn.dot(fn) < 0 ? [q[0], q[2], q[1]] : q);
      }
    }
  }
  if (!hit) return null;
  const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], mid = new V3((x0 + x1) / 2, (y0 + y1) / 2, 0);   // the reveal: four faces through the plate's thickness, facing the middle of the hole
  for (let i = 0; i < 4 && zHi - zLo > 1e-6; i++) {
    const a = c[i], b = c[(i + 1) % 4], q = [new V3(a[0], a[1], zLo), new V3(b[0], b[1], zLo), new V3(b[0], b[1], zHi), new V3(a[0], a[1], zHi)], inward = new V3(mid.x - (a[0] + b[0]) / 2, mid.y - (a[1] + b[1]) / 2, 0);
    for (const tr of [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]) { const nn = new V3().subVectors(tr[1], tr[0]).cross(new V3().subVectors(tr[2], tr[0])); const v = tr.map(p => ({ p, uv: UV ? [0, 0] : null })); out.push(nn.dot(inward) < 0 ? [v[0], v[2], v[1]] : v); }
  }
  const pos = new Float32Array(out.length * 9), nor = new Float32Array(out.length * 9), uv = UV ? new Float32Array(out.length * 6) : null;
  out.forEach((tr, i) => {
    const l = tr.map(q => q.p.clone().applyMatrix4(inv)), nn = new V3().subVectors(l[1], l[0]).cross(new V3().subVectors(l[2], l[0])).normalize();
    for (let k = 0; k < 3; k++) { pos.set([l[k].x, l[k].y, l[k].z], i * 9 + k * 3); nor.set([nn.x, nn.y, nn.z], i * 9 + k * 3); if (uv) uv.set(tr[k].uv || [0, 0], i * 6 + k * 2); }
  });
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); if (uv) g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeBoundingBox(); g.computeBoundingSphere();
  return { geometry: g, triangles: out.length, zLo, zHi };
}
// cut every mesh of the model that is no node of the graph (the lawn plate) at the opening; returns what was cut
export function cutLawnPlate() {
  const H = app.terrainHole, res = { cut: [] }; if (!H) return res;
  app.house.updateMatrixWorld(true);
  app.meshByGuid.forEach((o, g) => {
    if (app.nodeByGuid.has(g) || !o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
    o.updateWorldMatrix(true, false);
    const r = holeGeometry(o.geometry, o.matrixWorld, H.rect);
    if (r) { o.geometry.dispose(); o.geometry = r.geometry; res.cut.push({ guid: g, name: o.name, triangles: r.triangles, zLo: +r.zLo.toFixed(3), zHi: +r.zHi.toFixed(3) }); }
  });
  H.lawnCut = res.cut;
  return res;
}
