// What the vision modes draw besides the batches (vision.js): the volume of each room as a faint glow in the colour of its value (the cellar in a neutral grey: it is not in the thermal,
// air and acoustics models), the pool water in the thermal mode, and the expanding rings of a noise source. Everything here is additive and drawn after the batches, depth tested against
// the solid pass, with a handful of meshes made on first use. The rings are a PICTURE of the acoustic model's result, not a sound simulation: the model (acoustics.js) says which rooms a source
// reaches and at what level and through which opening; a ring is drawn in the source's room from the source, and in a room reached through an open door or an open boundary from that
// opening; the room's outline is the wall that stops it. Outdoors a ring spreads over the ground and is not drawn over the house. Rings animate only while a source is on and
// motion is allowed (prefers-reduced-motion keeps them still, as a faint disc).
import * as THREE from 'three';
import { app } from './app.js';
import * as VI from './vision.js';

const V3 = THREE.Vector3;
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const VOL_VERT = `#include <clipping_planes_pars_vertex>
void main() {
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  #include <clipping_planes_vertex>
  gl_Position = projectionMatrix * mvPosition;
}`;
const VOL_FRAG = `precision highp float; uniform vec3 uCol; uniform float uA;
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  gl_FragColor = vec4(uCol, uA);
}`;
const RING_VERT = `varying vec2 vXY;
#include <clipping_planes_pars_vertex>
void main() {
  vXY = (modelMatrix * vec4(position, 1.0)).xy;
  vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
  #include <clipping_planes_vertex>
  gl_Position = projectionMatrix * mvPosition;
}`;
const RING_FRAG = `precision highp float; varying vec2 vXY; uniform vec2 uC; uniform float uT; uniform float uR; uniform float uInt; uniform float uLam; uniform vec3 uCol; uniform float uFade; uniform float uStill; uniform sampler2D uMask; uniform vec4 uMaskBox;
#include <clipping_planes_pars_fragment>
void main() {
  #include <clipping_planes_fragment>
  #ifdef OUTDOOR
  vec2 mu = (vXY - uMaskBox.xy) / uMaskBox.zw; if (mu.x >= 0.0 && mu.x <= 1.0 && mu.y >= 0.0 && mu.y <= 1.0 && texture2D(uMask, mu).r > 0.5) discard;
  #endif
  float d = distance(vXY, uC); float fade = pow(clamp(1.0 - d / uR, 0.0, 1.0), 1.25);
  float ph = d / uLam - uT; float ring = pow(0.5 + 0.5 * cos(6.2831853 * ph), 6.0);
  float a = mix(ring * 0.95, 0.35, uStill) * fade * uInt + 0.07 * fade * uInt + 0.9 * exp(-d * d * 14.0) * uInt;
  gl_FragColor = vec4(uCol, a * uFade);
}`;
const mkMat = (frag, vert, defs, u) => { const m = new THREE.ShaderMaterial({ vertexShader: vert, fragmentShader: frag, defines: defs || {}, uniforms: u, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false, fog: false, clipping: true }); m.clippingPlanes = app.clipPlanes || null; return m; };
const shapeOf = poly => new THREE.Shape(poly.map(p => new THREE.Vector2(p[0], p[1])));

export function initExtras() {
  const scene = new THREE.Scene(), sto = () => VI.storeys();
  const X = { vols: [], rings: [], pool: null, mask: null, maskBox: null, rev: 0, ringKey: '', emit: [], ringT: 0 };
  const rooms = (app.systems && app.systems.rooms) || [], cellar = app.basement && app.basement.rooms ? app.basement.rooms() : [];
  // ---- the volumes of the rooms (and the outlines of their boxes)
  const mkVol = (guid, poly, z0, z1, gIdx, designed) => {
    const geo = new THREE.ExtrudeGeometry(shapeOf(poly), { depth: Math.max(0.1, z1 - z0), bevelEnabled: false }); geo.translate(0, 0, z0);
    const u = { uCol: { value: new THREE.Color(0.3, 0.35, 0.45) }, uA: { value: 0.1 } };
    const mesh = new THREE.Mesh(geo, mkMat(VOL_FRAG, VOL_VERT, {}, u)); mesh.renderOrder = 1; mesh.frustumCulled = false;
    const eg = new THREE.EdgesGeometry(geo), ue = { uCol: { value: new THREE.Color(0.3, 0.35, 0.45) }, uA: { value: 0.5 } };
    const edges = new THREE.LineSegments(eg, mkLineMat(ue)); edges.renderOrder = 2; edges.frustumCulled = false;
    scene.add(mesh, edges); X.vols.push({ guid, mesh, edges, u, ue, g: gIdx, designed: !!designed });
  };
  const mkLineMat = u => { const m = new THREE.ShaderMaterial({ vertexShader: VOL_VERT, fragmentShader: VOL_FRAG, uniforms: u, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false, clipping: true }); m.clippingPlanes = app.clipPlanes || null; return m; };
  for (const r of rooms) mkVol(r.guid, r.polygon, r.z0, r.z1, r.storey, false);
  for (const r of cellar) mkVol(r.id, r.polygon, r.floorZ, r.ceilingZ, -1, true);
  // ---- the house footprint, for the rings outdoors
  const ground = rooms.filter(r => r.storey === 0 && r.polygon);
  if (ground.length) {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const r of ground) for (const p of r.polygon) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    const cv = document.createElement('canvas'); cv.width = cv.height = 128; const g = cv.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, 128, 128); g.fillStyle = '#fff';
    const W = x1 - x0, H = y1 - y0;
    for (const r of ground) { g.beginPath(); r.polygon.forEach((p, i) => { const X2 = (p[0] - x0) / W * 128, Y2 = (p[1] - y0) / H * 128; if (i) g.lineTo(X2, Y2); else g.moveTo(X2, Y2); }); g.closePath(); g.fill(); g.lineWidth = 3; g.strokeStyle = '#fff'; g.stroke(); }
    X.mask = new THREE.CanvasTexture(cv); X.mask.minFilter = X.mask.magFilter = THREE.LinearFilter; X.maskBox = new THREE.Vector4(x0, y0, W, H);
  }
  // ---- the pool water (thermal): the page's own water plane, its geometry shared, painted by the temperature of the water
  const water = app.scene.getObjectByName('poolWater');
  if (water) {
    const u = { uCol: { value: new THREE.Color(0, 0, 0) }, uA: { value: 0.85 } };
    const m = new THREE.Mesh(water.geometry, mkMat(VOL_FRAG, VOL_VERT, {}, u)); water.updateWorldMatrix(true, false); m.position.copy(water.getWorldPosition(new V3())); m.userData.z0 = m.position.z; m.renderOrder = 1; m.visible = false; m.frustumCulled = false;
    scene.add(m); X.pool = { mesh: m, u };
  }

  // ---- values -> colours (when the modes' values changed)
  const colOf = v => { const c = VI.colourFor(v); return c ? new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255) : null; };
  function recolour() {
    const def = VI.def(VI.mode()); if (!def) return;
    for (const v of X.vols) {
      let val = null; try { val = def.roomValue ? def.roomValue(v.guid) : null; } catch { val = null; }
      const c = Number.isFinite(val) ? colOf(val) : null;
      if (c) { v.u.uCol.value.copy(c); v.ue.uCol.value.copy(c); v.u.uA.value = 0.05; v.ue.uA.value = 0.5; v.has = true; }
      else { v.u.uCol.value.set(0.34, 0.4, 0.52); v.ue.uCol.value.set(0.34, 0.4, 0.52); v.u.uA.value = 0.03; v.ue.uA.value = 0.3; v.has = false; }
    }
    if (X.pool) { const w = def.poolValue ? def.poolValue() : null; const c = Number.isFinite(w) ? colOf(w) : null; X.pool.has = !!c; if (c) X.pool.u.uCol.value.copy(c); }
    rebuildRings(def);
  }
  // ---- the rings
  const ringGeo = new Map();
  function geoOf(room) { let g = ringGeo.get(room); if (!g) { const r = rooms.find(x => x.guid === room); g = r ? new THREE.ShapeGeometry(shapeOf(r.polygon)) : null; if (g) ringGeo.set(room, g); } return g; }
  const unitPlane = new THREE.PlaneGeometry(2, 2);   // every outdoor ring is this plane, scaled and moved
  function rebuildRings(def) {
    const emit = def && def.emitters ? def.emitters() : [], key = JSON.stringify(emit.map(e => [e.id, (e.rings || []).map(r => [r.room, r.from && r.from.map(v => +v.toFixed(2)), r.level == null ? null : +r.level.toFixed(1), +(r.rmax || 0).toFixed(2)])]));
    X.emit = emit; if (key === X.ringKey && VI.mode() === X.ringMode) return; X.ringKey = key; X.ringMode = VI.mode();
    for (const r of X.rings) { scene.remove(r.mesh); r.mesh.material.dispose(); } X.rings = [];
    for (const e of X.emit) for (const rg of e.rings || []) {
      if (!rg.from || rg.level == null) continue; const col = (colOf(rg.level) || new THREE.Color(1, 1, 1)).lerp(new THREE.Color(1, 1, 1), 0.55);   // paler than the floor under it, so a ring shows on an orange floor too
      const u = { uC: { value: new THREE.Vector2(rg.from[0], rg.from[1]) }, uT: { value: 0 }, uR: { value: rg.rmax }, uInt: { value: Math.min(1, Math.max(0.15, (rg.level - 20) / 55)) }, uLam: { value: 0.9 }, uCol: { value: col }, uFade: { value: 1 }, uStill: { value: 0 }, uMask: { value: X.mask }, uMaskBox: { value: X.maskBox || new THREE.Vector4() } };
      let geo, z, g;
      if (rg.room) { geo = geoOf(rg.room); const r = rooms.find(x => x.guid === rg.room); z = r ? r.z0 + 0.06 : 0.06; g = r ? r.storey : 0; if (!geo) continue; }
      else { geo = unitPlane; z = 0.06; g = 0; if (!X.mask) continue; }
      const mesh = new THREE.Mesh(geo, mkMat(RING_FRAG, RING_VERT, rg.room ? {} : { OUTDOOR: 1 }, u)); mesh.position.z = z; if (!rg.room) { mesh.position.x = rg.from[0]; mesh.position.y = rg.from[1]; mesh.scale.set(rg.rmax, rg.rmax, 1); } mesh.renderOrder = 3; mesh.frustumCulled = false; mesh.material.polygonOffset = true; mesh.material.polygonOffsetFactor = -2;
      scene.add(mesh); X.rings.push({ mesh, u, g, z, own: !!rg.own });
    }
    if (X.rings.length && !reduced()) VI.keepAnimating();
  }
  VI.setRingsActive(() => X.rings.length > 0 && !reduced());
  app.on('vision', e => { if (e && (e.type === 'values' || e.type === 'mode')) { X.rev++; if (VI.mode() !== 'normal') recolour(); } });

  // ---- the draw, after the batches
  const sIdx = g => { const L = sto(); const i = L.findIndex(s => s.graph === g); return i < 0 ? 0 : i; };
  function draw(R, camera, fade, offs) {
    const st = VI.state(), L = sto(), only = st.storey, shown = i => only === 'all' || only === i;
    if (X.rev === 0) { X.rev = 1; recolour(); }
    const gi = L.findIndex(s => s.graph === 0), now = performance.now() / 1000, still = reduced();
    for (const v of X.vols) { const i = sIdx(v.g); v.mesh.visible = v.edges.visible = shown(i); v.mesh.position.z = v.edges.position.z = offs[i] || 0; }
    if (X.pool) { const k = gi < 0 ? 0 : gi, def = VI.def(VI.mode()); X.pool.mesh.visible = !!(X.pool.has && def && def.poolValue && shown(k)); X.pool.mesh.position.z = X.pool.mesh.userData.z0 + (offs[k] || 0); }
    for (const r of X.rings) { const i = sIdx(r.g); r.mesh.visible = shown(i); r.mesh.position.z = r.z + (offs[i] || 0); r.u.uT.value = still ? 0 : (now * 0.55) % 1000; r.u.uStill.value = still ? 1 : 0; r.u.uFade.value = fade; }
    R.render(scene, camera);
  }
  const api = { draw, recolour, emitters: () => X.emit, rings: () => X.rings.length, state: X };
  VI.setExtras(api); return api;
}
