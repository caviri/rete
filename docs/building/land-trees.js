// The plants of the land layer: the 8 trees and 26 shrubs of the data ARE the instances scenery.js already draws (same places, same shapes: the picture of the summer is the
// one of today), now standing on the terrain, growing with the years slider and coloured by the temperature (the phenology of the data on the active weather source).
//   growth     the instance of a plant is scaled by the ratio of the data's curves at age + n years against its age today (height vertically, crown width horizontally)
//   foliage    the crown's colour is the page's own summer colour times (colour of the stage / summer colour of the species); the leaves thin out with the leaf fraction (a sparse
//              look of twigs when bare); evergreens keep their needles. Every other tree and bush of the page follows one species of the data as well.
//   shading    app.land.treeLight(mesh, i) is the light the crown lets through (leaf fraction): energy.js weighs its shade by it; signals.js asks app.land.crowns()
// Recomputed on the 'land' event only (years, date, weather source); idle renders nothing.
import * as THREE from 'three';
import { app } from './app.js';

const DEFAULT_SPECIES = { treeA: 'acer-campestre', treeB: 'picea-abies', bush: 'corylus-avellana' };   // for the plants the data does not name: the far ring, the bushes outside the plot

export function patchTreeMaterial(mat) {
  const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey ? mat.customProgramCacheKey() : '';
  mat.onBeforeCompile = (s, r) => {
    if (prev) prev(s, r);
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aCrown; attribute float aLeaf; attribute float aBr; varying float vCov; varying vec3 vLp;')
      .replace('#include <color_vertex>', `#if defined( USE_COLOR_ALPHA )
        vColor = vec4( 1.0 );
      #elif defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
        vColor = vec3( 1.0 );
      #endif
      #ifdef USE_COLOR
        vColor *= color;
      #endif
      #ifdef USE_INSTANCING_COLOR
        vColor.xyz *= mix(vec3(1.0), instanceColor.xyz, aCrown);
      #endif
      vCov = mix(1.0, mix(mix(0.14, 0.0, aBr), 1.0, aLeaf), aCrown); vLp = position;`);   // aBr = 1: the plant has real branches (tree-detail.js), a bare crown is not drawn at all instead of the 14 % twig look
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vCov; varying vec3 vLp;')
      .replace('#include <color_fragment>', 'if (vCov < 0.999 && (vCov < 0.004 || h21(floor(vLp.xy * 18.) + floor(vLp.z * 18.) * 3.1 + 7.) > vCov)) discard;\n#include <color_fragment>');
  };
  mat.customProgramCacheKey = () => key + '-leaf';
  mat.needsUpdate = true;
}

export function initLandTrees(ctx) {
  const L = app.land; if (!L || !ctx || !ctx.inst) return null;
  const meshes = ['treeA', 'treeB', 'bush'].map(n => ctx.inst[n]).filter(Boolean);
  const M = new THREE.Matrix4(), P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3(), col = new THREE.Color();
  // ---- the attributes of the shader: which vertices are crown (green), how much of the crown is in leaf
  const rec = {};   // mesh name -> { mesh, base: [{x, y, z, q, s, color}], leaf: Float32Array, species: [] }
  for (const im of meshes) {
    const g = im.geometry, P0 = g.attributes.position, C0 = g.attributes.color, a = new Float32Array(P0.count);
    for (let i = 0; i < P0.count; i++) a[i] = C0 && C0.getY(i) > C0.getX(i) * 1.04 ? 1 : 0;   // a green vertex is leaf, a brown one trunk
    g.setAttribute('aCrown', new THREE.BufferAttribute(a, 1));
    const n = im.count, leaf = new Float32Array(n).fill(1); g.setAttribute('aLeaf', new THREE.InstancedBufferAttribute(leaf, 1)); g.setAttribute('aBr', new THREE.InstancedBufferAttribute(new Float32Array(n), 1));
    const base = []; for (let i = 0; i < n; i++) { im.getMatrixAt(i, M); M.decompose(P, Q, S); const c = new THREE.Color(1, 1, 1); if (im.instanceColor) c.fromBufferAttribute(im.instanceColor, i); base.push({ x: P.x, y: P.y, z: P.z, q: Q.clone(), s: S.y, color: c }); }
    rec[im.name] = { mesh: im, base, leaf, species: new Array(n).fill(DEFAULT_SPECIES[im.name]), plant: new Array(n).fill(null) };
  }
  // ---- which instance is which plant of the data (the same place: 6 cm)
  const adopted = {};
  for (const p of L.plants()) {
    const name = p.kind === 'tree' ? (p.page.kind === 'A' ? 'treeA' : 'treeB') : 'bush', r = rec[name]; if (!r) continue;
    let bi = -1, bd = 0.06; r.base.forEach((b, i) => { const d = Math.hypot(b.x - p.x, b.y - p.y); if (d < bd && !r.plant[i]) { bd = d; bi = i; } });
    if (bi >= 0) { r.base[bi].s = p.page.scale;   // the data's size (the page's random size of a bush has moved since the layout was captured; the trees agree to 1 %)
      r.plant[bi] = p.id; r.species[bi] = p.species; adopted[p.id] = { name, i: bi, s0: r.base[bi].s }; }
  }
  const unmatched = L.plants().filter(p => !adopted[p.id]).map(p => p.id);
  // ---- growth
  const nBoxes0 = ctx.shadowBoxes ? ctx.shadowBoxes.length : 0;
  function grow() {
    for (const p of L.plants()) {
      const a = adopted[p.id]; if (!a) continue; const r = rec[a.name], b = r.base[a.i];
      P.set(b.x, b.y, b.z); S.set(b.s * p.kc, b.s * p.kc, b.s * p.kh); M.compose(P, b.q, S); r.mesh.setMatrixAt(a.i, M);
    }
    for (const r of Object.values(rec)) r.mesh.instanceMatrix.needsUpdate = true;
    if (ctx.shadowBoxes) {   // the shadow camera has to cover the grown crowns
      ctx.shadowBoxes.length = nBoxes0;
      if (L.years() > 0) for (const p of L.plants()) if (p.kind === 'tree') { const rr = p.crownRadiusM * 1.05; ctx.shadowBoxes.push(new THREE.Box3(new THREE.Vector3(p.x - rr, p.y - rr, p.z), new THREE.Vector3(p.x + rr, p.y + rr, p.z + p.heightM))); }
      if (app.refitShadow) app.refitShadow();
    }
  }
  // ---- foliage
  const spCache = new Map();
  function spec(sp) {
    let o = spCache.get(sp); if (o) return o;
    const f = L.phenology(sp), P0 = L.data.phenology.species[sp]; if (!f || !P0) { o = { r: 1, g: 1, b: 1, leaf: 1, light: 0.15 }; spCache.set(sp, o); return o; }
    const c = new THREE.Color(f.colour), s = new THREE.Color(P0.colours.summer), cap = v => Math.min(8, v);
    o = { r: cap(c.r / Math.max(0.02, s.r)), g: cap(c.g / Math.max(0.02, s.g)), b: cap(c.b / Math.max(0.02, s.b)), leaf: f.leaf, light: f.light, stage: f.stage, colour: f.colour };
    spCache.set(sp, o); return o;
  }
  let lastSig = '';
  function paint() {
    spCache.clear();
    const sig = [...new Set(Object.values(rec).flatMap(r => r.species))].map(sp => { const o = spec(sp); return sp + o.colour + o.leaf.toFixed(3); }).join('|'); spCache.clear();
    if (sig === lastSig) return false; lastSig = sig;
    for (const r of Object.values(rec)) {
      const n = r.base.length;
      for (let i = 0; i < n; i++) { const o = spec(r.species[i]), b = r.base[i].color; col.setRGB(b.r * o.r, b.g * o.g, b.b * o.b); r.mesh.setColorAt(i, col); r.leaf[i] = o.leaf; }
      if (r.mesh.instanceColor) r.mesh.instanceColor.needsUpdate = true; r.mesh.geometry.attributes.aLeaf.needsUpdate = true;
    }
    return true;
  }
  const touch = what => { app.requestRender(); app.emit('scenery', { land: what }); };   // the energy model and the thermal day recompute their shade once
  grow(); paint();
  app.on('land', e => {
    if (!e) return;
    if (e.what === 'years') { grow(); touch('years'); }
    else if (e.what === 'phenology' || e.what === 'ready') { if (paint()) touch('phenology'); }   // nothing is drawn or recomputed when the foliage did not change
  });

  Object.assign(L, {
    adopted: () => ({ ...adopted }), unmatched: () => unmatched.slice(),
    treeLight: (name, i) => { const r = rec[name]; return r ? spec(r.species[i]).light : undefined; },
    speciesAt: (name, i) => (rec[name] ? rec[name].species[i] : null),
    instance: id => { const a = adopted[id]; if (!a) return null; const r = rec[a.name], b = r.base[a.i]; r.mesh.getMatrixAt(a.i, M); M.decompose(P, Q, S); return { mesh: a.name, i: a.i, x: P.x, y: P.y, z: P.z, scale: [S.x, S.y, S.z], base: b.s, leaf: r.leaf[a.i], color: [...(r.mesh.instanceColor ? [r.mesh.instanceColor.getX(a.i), r.mesh.instanceColor.getY(a.i), r.mesh.instanceColor.getZ(a.i)] : [])] }; },
    // the crowns as ellipsoids with the weight of their foliage (for the radio model in signals.js): weight = the radio attenuation now over the full leaf one
    crowns: () => L.plants().filter(p => p.kind === 'tree').map(p => { const a = adopted[p.id], pr = L.plantRaw(p.id), e = pr.crownEllipsoid, f = L.phenology(p.species), P0 = L.data.phenology.species[p.species]; return { x: p.x, y: p.y, z: p.z + (e.cz - pr.z) * p.kh, ax: e.radiusXY * p.kc, az: e.radiusZ * p.kh, w: f && P0 ? f.radioDbPerM / P0.radioDbPerM_full : 1, light: f ? f.light : 0.1, id: p.id, matched: !!a }; }),
  });
  app.requestRender();
  return { rec, adopted, unmatched };
}
