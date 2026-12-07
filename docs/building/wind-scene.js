// What the wind run sees of the page: the triangles of the house (world metres, as they are drawn now), the plants of the land layer as porous crowns, the fence as a porous screen, the
// rooms (to see that the shell of the house is closed). Read once per geometry and kept (a new run of another wind direction reads nothing again). Nothing is read while the layer is off.
//   ground    the plot is flat to within 0.3 m (land data), less than one cell at every resolution: the floor of the box is the pad level of the house and the terrain is not voxelised (ASSUMPTION)
//   crowns    a trunk is thinner than a cell and is left out; a crown is an ellipsoid with a drag of k = Cd a / 2 per metre, Cd 0.2 (ASSUMPTION), leaf area density a = 1.2 1/m with the leaf fraction of the day
//             (0.25 without leaves: the branches) from the land layer's phenology, and 0.8 for a shrub
//   fence     a screen about half open: loss coefficient K = 1.5 over one cell (ASSUMPTION)
import * as THREE from 'three';
import { app } from './app.js';

export const CD_CROWN = 0.2, LAD_FULL = 1.2, LAD_BARE = 0.25, LAD_SHRUB = 0.8, K_FENCE = 1.5;
const v = new THREE.Vector3();

// the triangles of one object and its descendants, world metres
function trianglesOf(obj, out) {
  obj.updateWorldMatrix(true, false);
  obj.traverse(o => {
    if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return; o.updateWorldMatrix(true, false);
    const pos = o.geometry.attributes.position, idx = o.geometry.index, m = o.matrixWorld, n = idx ? idx.count : pos.count;
    for (let i = 0; i < n; i++) { const k = idx ? idx.getX(i) : i; v.fromBufferAttribute(pos, k).applyMatrix4(m); out.push(v.x, v.y, v.z); }
  });
}

// the elements of the house that have an outside: every IFC element but the rooms and the voids. { id, kind: 'window' | 'door' | 'element', tris }
export function houseEntries() {
  const out = [];
  for (const [guid, obj] of app.meshByGuid) {
    const n = app.nodeByGuid.get(guid); if (!n || n.k === 'Space' || n.c === 'IfcOpeningElement') continue;
    const a = []; trianglesOf(obj, a); if (!a.length) continue;
    out.push({ id: guid, kind: n.c === 'IfcWindow' ? 'window' : n.c === 'IfcDoor' ? 'door' : 'element', cls: n.c, tris: Float32Array.from(a) });
  }
  return out;
}
// only the rooms with a flat ceiling: the box of an attic room with a sloped ceiling reaches out of the roof, and the air there is outside
// the extent of the house itself: the lawn plate and the ground floor slab of the model reach out past the walls, so slabs that stay below 1 m do not count
export function houseExtent(entries) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const e of entries) {
    let zmax = -Infinity; for (let i = 2; i < e.tris.length; i += 3) zmax = Math.max(zmax, e.tris[i]);
    if (e.cls === 'IfcSlab' && zmax < 1) continue;
    for (let i = 0; i < e.tris.length; i += 3) for (let k = 0; k < 3; k++) { const v = e.tris[i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
  }
  return { min, max };
}
export function roomBoxes() { return [...app.roomByGuid.values()].filter(r => r.box.max.z - r.box.min.z <= 3.2).map(r => ({ min: r.box.min.toArray(), max: r.box.max.toArray() })); }

function foliageOf(species) {
  try { const p = app.land && app.land.phenology && app.land.phenology(species); if (p && typeof p.leaf === 'number') return p.evergreen ? 1 : p.leaf; } catch { /* no phenology */ }
  return 1;
}
// the porous things: ellipsoids with k, obbs with K
export function obstacles(boundsXY) {
  const ell = [], obb = [], L = app.land; let crowns = 0, shrubs = 0, fence = 0;
  const inside = (x, y, r) => !boundsXY || (x + r >= boundsXY[0] && x - r <= boundsXY[2] && y + r >= boundsXY[1] && y - r <= boundsXY[3]);
  if (L && L.plants) {
    for (const p of L.plants()) {
      let raw = null; try { raw = L.plantRaw && L.plantRaw(p.id); } catch { /* none */ }
      const e = raw && raw.crownEllipsoid; if (!e) continue;
      const kh = p.kh || 1, kc = p.kc || 1, rxy = e.radiusXY * kc, rz = e.radiusZ * kh, cz = p.z + (e.cz - raw.z) * kh, tree = p.kind === 'tree';
      if (!inside(p.x, p.y, rxy)) continue;
      const lad = tree ? LAD_BARE + (LAD_FULL - LAD_BARE) * foliageOf(p.species) : LAD_SHRUB;
      ell.push({ c: [p.x, p.y, cz], r: [rxy, rxy, rz], k: 0.5 * CD_CROWN * lad, id: p.id }); if (tree) crowns++; else shrubs++;
    }
  }
  const items = L && L.garden && L.garden() && L.garden().items;
  if (items) for (const it of items) {
    if (it.kind !== 'fence-section') continue; const lenM = (it.params && it.params.lengthM) || it.size[0], H = (it.params && it.params.heightM) || it.size[2], a = (it.params && it.params.angleRad) || it.angle || 0;
    if (!inside(it.x, it.y, lenM)) continue;
    obb.push({ c: [it.x, it.y, it.z + H / 2], yaw: a, half: [lenM / 2, 0.04, H / 2], K: K_FENCE, id: it.id }); fence++;
  }
  return { ellipsoids: ell, obbs: obb, counts: { crowns, shrubs, fence } };
}

// a short signature of what the voxelised scene is made of: the house as drawn (its triangle count and the sum of its coordinates), the plants (years of growth, leaf fraction of the day)
export function signature(entries) {
  let tri = 0, sum = 0; for (const e of entries) { tri += e.tris.length / 9; for (let i = 0; i < e.tris.length; i += 97) sum += e.tris[i]; }
  const leaf = (() => { try { const p = app.land && app.land.phenology && app.land.phenology(); return p && p.species ? Object.entries(p.species).map(([k, x]) => k + ':' + (x ? x.leaf : '')).join(',') : ''; } catch { return ''; } })();
  return [tri, Math.round(sum * 100), app.land && app.land.years ? app.land.years() : 0, leaf].join('|');
}
