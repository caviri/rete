// The 3D cut plane of a thermal bridge section: a textured plane (the temperature field, isotherms, flux arrows, material outlines) placed where the section is cut in the house,
// oriented by the section plane, with a marker at the coldest inner surface point. Off until asked: no mesh, texture or material exists while it is off, nothing is ray-tested
// (the meshes have an empty raycast), at most 2 draw calls (the plane and the marker), rendered on demand, clipped by the section tool's planes like the house.
import * as THREE from 'three';
import { app } from './app.js';
import { paintField } from './bridges-paint.js';

let S = null;   // { group, mesh, marker, tex, section }
const MAX_PX = 1024;

export const isOn = () => !!S;
export const current = () => (S ? S.section : null);

function build(res) {
  const pl = res.def.plane, du = pl.u[1] - pl.u[0], dv = pl.v[1] - pl.v[0], k = MAX_PX / Math.max(du, dv);
  const cv = document.createElement('canvas'); cv.width = Math.max(64, Math.round(du * k)); cv.height = Math.max(64, Math.round(dv * k));
  paintField(cv, res, { pad: 0, markers: false, marker: false });
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const mat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide, transparent: false, depthTest: false, depthWrite: false, toneMapped: false, fog: false });
  mat.clippingPlanes = app.clipPlanes || null; mat.clipShadows = false;
  const geo = new THREE.PlaneGeometry(1, 1), mesh = new THREE.Mesh(geo, mat); mesh.raycast = () => {}; mesh.name = 'bridges-plane'; mesh.renderOrder = 20; mesh.frustumCulled = false;
  const a = new THREE.Vector3(...pl.axisU), b = new THREE.Vector3(...pl.axisV), n = new THREE.Vector3().crossVectors(a, b), o = new THREE.Vector3(...pl.origin);
  const centre = o.clone().addScaledVector(a, (pl.u[0] + pl.u[1]) / 2).addScaledVector(b, (pl.v[0] + pl.v[1]) / 2);
  mesh.matrixAutoUpdate = false; mesh.matrix.makeBasis(a.clone().multiplyScalar(du), b.clone().multiplyScalar(dv), n).setPosition(centre); mesh.matrixWorldNeedsUpdate = true;
  const group = new THREE.Group(); group.name = 'bridges-view'; group.add(mesh);
  let marker = null;
  if (res.tsiMin && res.tsiMin.at) {
    const mm = new THREE.MeshBasicMaterial({ color: 0xd6001c, depthTest: false, depthWrite: false, toneMapped: false, fog: false }); mm.clippingPlanes = app.clipPlanes || null;
    marker = new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), mm); marker.raycast = () => {}; marker.name = 'bridges-marker'; marker.renderOrder = 21; marker.frustumCulled = false;
    marker.position.copy(o).addScaledVector(a, res.tsiMin.at[0]).addScaledVector(b, res.tsiMin.at[1]); group.add(marker);
  }
  return { group, mesh, marker, tex };
}

// show the section of a result; replaces what is shown
export function show(res) {
  hide(false);
  const s = build(res); s.section = res.section; S = s;
  app.scene.add(s.group); app.requestRender(); app.emit('bridges', { what: 'view', on: true, section: res.section });
  return { section: res.section, drawCalls: s.marker ? 2 : 1 };
}
export function hide(render = true) {
  if (!S) return false;
  const s = S; S = null;
  app.scene.remove(s.group);
  for (const m of [s.mesh, s.marker]) if (m) { m.geometry.dispose(); if (m.material.map) m.material.map.dispose(); m.material.dispose(); }
  if (render) { app.requestRender(); app.emit('bridges', { what: 'view', on: false }); }
  return true;
}
export function dispose() { hide(); }
