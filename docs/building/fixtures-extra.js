// Geometry builders that do not belong in fixtures.js: the balusters of the IFC railings.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { components, subGeometry } from './states.js';

export const BALUSTER = { dia: 0.016, maxClear: 0.11, maxPost: 1.2, rail: 0.04 };

// The IFC railing is a top rail, a few flat posts and eight thin horizontal rods (a wire railing). Its horizontal rods are replaced by vertical bars with at most
// `maxClear` between them, a bottom rail, and posts so that no span is longer than `maxPost`. The path is the top rail's own axis (read from its component: the longest
// one), its height the posts' height; a rail that climbs (a stair railing) gets the bars along its sloping underside. Returns what was built, or null (the mesh is left alone).
export function rebuildRailing(mesh) {
  const geom = mesh.geometry, cs = components(geom);
  if (cs.length < 2) return null;
  const ext = c => Math.max(c.size.x, c.size.y);
  const top = cs.reduce((a, c) => (ext(c) > ext(a) ? c : a));
  const ax = top.size.x >= top.size.y ? 'x' : 'y', pa = ax === 'x' ? 'y' : 'x';
  const posts = cs.filter(c => c !== top && c.size.z > 0.5 && ext(c) < 0.15);
  const rods = cs.filter(c => c !== top && !posts.includes(c) && c.tris.length >= 100 && c.minDim < 0.02);
  if (!posts.length) return null;
  const keep = cs.filter(c => !rods.includes(c));
  const g0 = BALUSTER;
  const sMin = top.box.min[ax], sMax = top.box.max[ax], sloped = top.size.z > 0.2;
  // the height of the rail's underside along the path: flat, or linear between the two ends (read from the rail's vertices near each end)
  const P = geom.attributes.position, near = (s0, s1) => { let z = 0, n = 0; for (const t of top.tris) for (let q = 0; q < 3; q++) { const i = geom.index ? geom.index.getX(t * 3 + q) : t * 3 + q, s = P.getComponent(i, ax === 'x' ? 0 : 1); if (s >= s0 && s <= s1) { z += P.getZ(i); n++; } } return n ? z / n : null; };
  const zA = sloped ? near(sMin, sMin + 0.1) : null, zB = sloped ? near(sMax - 0.1, sMax) : null;
  const rail = sloped ? 0.05 : top.size.z;
  const under = s => (sloped && zA != null && zB != null ? THREE.MathUtils.lerp(zA, zB, (s - sMin) / Math.max(1e-6, sMax - sMin)) - rail / 2 - 0.02 : top.box.min.z);
  const zFoot = Math.min(...posts.map(p => p.box.min.z)) + (sloped ? 0 : 0);
  const H = sloped ? 0.9 : under(sMin) - zFoot;
  const foot = s => (sloped ? under(s) - H : zFoot);
  const across = top.center[pa];
  // post centres along the path, then extra posts where a span is longer than maxPost
  const pc = posts.map(p => p.center[ax]).sort((a, b) => a - b), pt = Math.max(...posts.map(p => p.size[ax])), pw = Math.max(...posts.map(p => p.size[pa])), ph = posts[0].size.z;
  const sp = [];
  pc.forEach((s, i) => { sp.push(s); if (i + 1 < pc.length) { const n = Math.ceil((pc[i + 1] - s) / g0.maxPost - 1e-6); for (let k = 1; k < n; k++) sp.push(s + (pc[i + 1] - s) * k / n); } });
  const added = sp.length - pc.length;
  const gs = [], add = g => { g = g.toNonIndexed(); g.deleteAttribute('uv'); gs.push(g); };
  const at = (g, s, a, z) => { g.translate(ax === 'x' ? s : a, ax === 'x' ? a : s, z); return g; };
  const box = (len, w, h, s, a, z) => at(ax === 'x' ? new THREE.BoxGeometry(len, w, h) : new THREE.BoxGeometry(w, len, h), s, a, z);
  const keepNew = [];
  // added posts: same section as the IFC ones
  for (const s of sp) if (!pc.some(p => Math.abs(p - s) < 1e-3)) { add(box(pt, pw, ph, s, across, zFoot + ph / 2)); }
  // the bottom rail: 4 cm high, 3 cm thick, 8 cm above the foot, from the first to the last post; split in steps where the path climbs
  const s0 = sp[0], s1 = sp[sp.length - 1];
  if (!sloped) add(box(s1 - s0, 0.03, g0.rail, (s0 + s1) / 2, across, zFoot + 0.1));
  else { const L = Math.hypot(s1 - s0, under(s1) - under(s0)), g = new THREE.BoxGeometry(L, 0.03, g0.rail); const ang = Math.atan2(under(s1) - under(s0), s1 - s0); g.rotateY(-ang); add(at(ax === 'x' ? g : g.rotateZ(Math.PI / 2), (s0 + s1) / 2, across, (foot(s0) + foot(s1)) / 2 + 0.1)); }
  // the bars: in every span, n bars so that the clear gap (between bar faces, and from bar to post) is at most maxClear
  let bars = 0, worst = 0;
  for (let i = 0; i + 1 < sp.length; i++) {
    const a = sp[i] + pt / 2, b = sp[i + 1] - pt / 2, L = b - a, n = Math.max(1, Math.ceil((L - g0.maxClear) / (g0.maxClear + g0.dia) - 1e-9)), gap = (L - n * g0.dia) / (n + 1);
    worst = Math.max(worst, gap);
    for (let k = 0; k < n; k++) {
      const s = a + gap * (k + 1) + g0.dia * (k + 0.5), z0 = foot(s) + 0.1 + g0.rail / 2, z1 = under(s) + 0.005, c = new THREE.CylinderGeometry(g0.dia / 2, g0.dia / 2, z1 - z0, 6);
      c.rotateX(Math.PI / 2); add(at(c, s, across, (z0 + z1) / 2)); bars++;
    }
  }
  const base = subGeometry(geom, keep, new THREE.Vector3());
  const nb = mergeGeometries([base, ...gs]);
  mesh.geometry.dispose(); mesh.geometry = nb; nb.computeBoundingBox(); nb.computeBoundingSphere();
  const info = { bars, spans: sp.length - 1, posts: sp.length, addedPosts: added, worstClearM: +worst.toFixed(4), barDiameterM: g0.dia, heightM: +H.toFixed(3), axis: ax, from: +sMin.toFixed(3), to: +sMax.toFixed(3), across: +across.toFixed(3), sloped, rodsRemoved: rods.length, topZ: +top.box.max.z.toFixed(3), footZ: +zFoot.toFixed(3) };
  mesh.userData.railing = info;
  return info;
}
