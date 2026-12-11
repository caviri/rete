// The wind in the 3D scene: the pressure coefficient painted on the house, streamlines, tracer particles, a cut plane with its arrows, and the speed at 1.5 m over the garden.
// Nothing here exists until a result does: the first call of `createWindView` happens when the first field arrives, and `dispose()` takes it all away (the default view
// is the page's own, byte for byte, while the layer is off). SIMULATED: the colours are the page's own coarse run, not a measurement.
// Draw calls when everything is on: the skin 1, the streamlines 1, the tracers 1, the cut plane 1, its arrows 1, the garden map 1, the probe marker 1, the box 1.
import * as THREE from 'three';
import { app } from './app.js';
import { lut } from './wind-colors.js';
import { toGrid, toWorld, vecToWorld } from './wind-voxel.js';
import { sampleField, windAt } from './wind-model.js';

export const CP_RANGE = [-0.9, 0.9];   // the painted range of Cp: blue suction, red pressure
const MAX_TRACERS = 5000;

const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const col = (map, t) => lut(map, t);
// the colour maps are sRGB values; the attributes of a mesh are read as linear and encoded again on output, so what is written is the linear value (otherwise every colour is washed out)
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };

export function createWindView() {
  const group = new THREE.Group(); group.name = 'wind-view'; group.renderOrder = 6; app.scene.add(group);
  const S = { run: null, F: null, surface: null, ev: null, opts: {}, tracers: null, skin: null, lines: null, slice: null, arrows: null, ped: null, marker: null, box: null, off: null, vmax: 10 };
  const velocity = (gx, gy, gz, out) => {   // lattice velocity at a grid point; false in a solid
    const { G } = S.run, F = S.F, so = S.run.solid, a = sampleField(G, so, F.ux, gx, gy, gz);
    if (Number.isNaN(a)) return false;
    out[0] = a; out[1] = sampleField(G, so, F.uy, gx, gy, gz); out[2] = sampleField(G, so, F.uz, gx, gy, gz); return true;
  };
  const speedMax = () => S.vmax;

  // ---------- the skin: Cp on the house ----------
  function buildSkin() {
    const { surface: sf } = S; if (S.skin) { group.remove(S.skin); S.skin.geometry.dispose(); S.skin.material.dispose(); S.skin = null; }
    if (!sf || !sf.n) return;
    const p = new Float32Array(sf.pos.length);
    for (let i = 0; i < sf.n; i++) for (let k = 0; k < 3; k++) for (let d = 0; d < 3; d++) p[9 * i + 3 * k + d] = sf.pos[9 * i + 3 * k + d] + sf.nrm[3 * i + d] * (sf.nrm[3 * i + 2] > 0.35 ? 0.09 : 0.03);   // on the roof the PV modules stand a few cm above it
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(p, 3)); g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(sf.n * 9).fill(0.9), 3));
    const m = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mesh = new THREE.Mesh(g, m); mesh.name = 'wind-skin'; mesh.frustumCulled = false; mesh.raycast = () => {};
    S.skin = mesh; group.add(mesh);
  }
  function paintSkin() {
    if (!S.skin || !S.ev || !S.ev.cpv) return;
    const c = S.skin.geometry.attributes.color, a = c.array, v = S.ev.cpv, lo = CP_RANGE[0], hi = CP_RANGE[1];
    for (let i = 0; i < v.length; i++) { const t = Number.isNaN(v[i]) ? 0.5 : (v[i] - lo) / (hi - lo), r = col('cp', t); a[3 * i] = lin(r[0]); a[3 * i + 1] = lin(r[1]); a[3 * i + 2] = lin(r[2]); }
    c.needsUpdate = true;
  }

  // ---------- streamlines ----------
  function integrate(g0, steps, h, push) {
    const { G } = S.run, k = S.run.units.vs, v = [0, 0, 0], v2 = [0, 0, 0]; let g = g0.slice();
    for (let s = 0; s < steps; s++) {
      if (!velocity(g[0], g[1], g[2], v)) return;
      const sp = Math.hypot(v[0], v[1], v[2]); if (sp < 1e-4) return;
      const m = [g[0] + v[0] / sp * h * 0.5, g[1] + v[1] / sp * h * 0.5, g[2] + v[2] / sp * h * 0.5];
      if (!velocity(m[0], m[1], m[2], v2)) return;
      const s2 = Math.hypot(v2[0], v2[1], v2[2]); if (s2 < 1e-4) return;
      const n = [g[0] + v2[0] / s2 * h, g[1] + v2[1] / s2 * h, g[2] + v2[2] / s2 * h];
      if (n[0] < 0 || n[1] < 0 || n[2] < 0 || n[0] > G.sizeM[0] || n[1] > G.sizeM[1] || n[2] > G.sizeM[2]) return;
      push(g, n, s2 * k); g = n;
    }
  }
  function buildLines() {
    if (S.lines) { group.remove(S.lines); S.lines.geometry.dispose(); S.lines.material.dispose(); S.lines = null; }
    if (!S.opts.streamlines || !S.run || !S.F) return;
    const { G } = S.run, pos = [], colr = [], sp = speedMax(), cy = (G.house.t0 + G.house.t1) / 2 + G.oy, half = (G.house.t1 - G.house.t0) / 2 + 0.9 * G.Hb;
    for (let r = 0; r < 6; r++) for (let c = 0; c < 11; c++) {
      const g0 = [2.5 * G.h, cy + (c / 10 * 2 - 1) * half, (0.12 + r * 0.17) * G.Hb * 1.5 + 0.5 * G.h];
      integrate(g0, 700, G.h * 0.6, (a, b, speed) => { const A = toWorld(G, a[0], a[1], a[2]), B = toWorld(G, b[0], b[1], b[2]), cc = col('speed', speed / sp); pos.push(...A, ...B); colr.push(lin(cc[0]), lin(cc[1]), lin(cc[2]), lin(cc[0]), lin(cc[1]), lin(cc[2])); });
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(colr, 3));
    const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, toneMapped: false, fog: false, transparent: true, opacity: 0.7 })); l.name = 'wind-streamlines'; l.frustumCulled = false; l.raycast = () => {};
    S.lines = l; group.add(l);
  }

  // ---------- tracer particles ----------
  const rng = (() => { let s = 12345; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; })();
  function spawn(P, i, fresh) {
    const { G } = S.run, cy = (G.house.t0 + G.house.t1) / 2 + G.oy, half = (G.house.t1 - G.house.t0) / 2 + 1.2 * G.Hb;
    const gx = fresh ? rng() * G.sizeM[0] * 0.85 + G.h : 2 * G.h, gy = cy + (rng() * 2 - 1) * half, gz = Math.min(G.sizeM[2] - G.h, G.h + Math.pow(rng(), 1.5) * 1.6 * G.Hb);
    P.g[3 * i] = gx; P.g[3 * i + 1] = gy; P.g[3 * i + 2] = gz; P.age[i] = fresh ? rng() * 20 : 0;
  }
  function buildTracers() {
    if (S.tracers) { group.remove(S.tracers.points); S.tracers.points.geometry.dispose(); S.tracers.points.material.dispose(); if (S.off) { S.off(); S.off = null; } S.tracers = null; }
    if (!S.opts.tracers || !S.run || !S.F) return;
    const N = Math.min(MAX_TRACERS, S.opts.tracerCount || 3000), P = { g: new Float32Array(3 * N), age: new Float32Array(N), n: N };
    for (let i = 0; i < N; i++) spawn(P, i, true);
    const g = new THREE.BufferGeometry(), pos = new Float32Array(3 * N), cc = new Float32Array(3 * N).fill(1);
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(cc, 3));
    const m = new THREE.PointsMaterial({ size: 3, sizeAttenuation: false, vertexColors: true, toneMapped: false, fog: false, transparent: true, opacity: 0.95, depthWrite: false });
    const pts = new THREE.Points(g, m); pts.name = 'wind-tracers'; pts.frustumCulled = false; pts.raycast = () => {};
    S.tracers = { points: pts, P, pos, cc }; group.add(pts); stepTracers(0);
    if (!reduced() && app.addTicker) S.off = app.addTicker(dt => { if (document.hidden) return; stepTracers(Math.min(dt, 0.1)); }, { fps: 30 });
  }
  function stepTracers(dt) {
    const T = S.tracers; if (!T || !S.run) return; const { G } = S.run, vs = S.run.units.vs, speedUp = Math.max(1, 6 / Math.max(S.run.U10, 0.1)), sp = speedMax(), v = [0, 0, 0], v2 = [0, 0, 0], P = T.P;
    for (let i = 0; i < P.n; i++) {
      let gx = P.g[3 * i], gy = P.g[3 * i + 1], gz = P.g[3 * i + 2];
      if (dt > 0) {
        if (!velocity(gx, gy, gz, v)) { spawn(P, i, false); gx = P.g[3 * i]; gy = P.g[3 * i + 1]; gz = P.g[3 * i + 2]; velocity(gx, gy, gz, v); }
        const d = dt * vs * speedUp, mx = gx + v[0] * d * 0.5, my = gy + v[1] * d * 0.5, mz = gz + v[2] * d * 0.5;
        if (velocity(mx, my, mz, v2)) { gx += v2[0] * d; gy += v2[1] * d; gz += v2[2] * d; } else { gx += v[0] * d; gy += v[1] * d; gz += v[2] * d; }
        P.age[i] += dt;
        if (gx > G.sizeM[0] - G.h || gx < 0 || gy < 0 || gy > G.sizeM[1] || gz < 0 || gz > G.sizeM[2] || P.age[i] > 90) { spawn(P, i, false); gx = P.g[3 * i]; gy = P.g[3 * i + 1]; gz = P.g[3 * i + 2]; }
        P.g[3 * i] = gx; P.g[3 * i + 1] = gy; P.g[3 * i + 2] = gz;
      }
      const w = toWorld(G, gx, gy, gz); T.pos[3 * i] = w[0]; T.pos[3 * i + 1] = w[1]; T.pos[3 * i + 2] = w[2];
      if (velocity(gx, gy, gz, v)) { const c = col('speed', Math.hypot(v[0], v[1], v[2]) * vs / sp); T.cc[3 * i] = lin(c[0]); T.cc[3 * i + 1] = lin(c[1]); T.cc[3 * i + 2] = lin(c[2]); }
    }
    const g = T.points.geometry; g.attributes.position.needsUpdate = true; g.attributes.color.needsUpdate = true; app.requestRender();
  }

  // ---------- the cut plane (texture) and its arrows ----------
  function planeInfo() {
    const { G } = S.run, o = S.opts, f = Math.min(1, Math.max(0, o.planePos ?? 0.3));
    if (o.plane === 'along') { const gy = f * G.sizeM[1]; return { kind: 'along', n1: G.nx, n2: G.nz, at: (a, b) => [a * G.sizeM[0], gy, b * G.sizeM[2]], corners: [[0, gy, 0], [G.sizeM[0], gy, 0], [G.sizeM[0], gy, G.sizeM[2]], [0, gy, G.sizeM[2]]], norm: [0, 1, 0] }; }
    if (o.plane === 'across') { const gx = f * G.sizeM[0]; return { kind: 'across', n1: G.ny, n2: G.nz, at: (a, b) => [gx, a * G.sizeM[1], b * G.sizeM[2]], corners: [[gx, 0, 0], [gx, G.sizeM[1], 0], [gx, G.sizeM[1], G.sizeM[2]], [gx, 0, G.sizeM[2]]], norm: [1, 0, 0] }; }
    const gz = Math.max(0.5 * G.h, f * Math.min(G.sizeM[2], 2.2 * G.Hb)); return { kind: 'horizontal', n1: G.nx, n2: G.ny, at: (a, b) => [a * G.sizeM[0], b * G.sizeM[1], gz], corners: [[0, 0, gz], [G.sizeM[0], 0, gz], [G.sizeM[0], G.sizeM[1], gz], [0, G.sizeM[1], gz]], norm: [0, 0, 1] };
  }
  function valueAt(q, gx, gy, gz) {   // the quantity of the plane at a grid point: [t in 0..1 (colour), value] or null in a solid
    const { G, solid, units } = S.run, F = S.F, r = sampleField(G, solid, F.rho, gx, gy, gz); if (Number.isNaN(r)) return null;
    if (q === 'cp') { const cp = (r - 1) / 3 * units.ps / units.qH; return [(cp - CP_RANGE[0]) / (CP_RANGE[1] - CP_RANGE[0]), cp, 'cp']; }
    const a = sampleField(G, solid, F.ux, gx, gy, gz), b = sampleField(G, solid, F.uy, gx, gy, gz), c = sampleField(G, solid, F.uz, gx, gy, gz), sp = Math.hypot(a, b, c) * units.vs;
    if (q === 'ratio') { const u0 = windAt(S.run, Math.max(gz, 0.3)), ratio = u0 > 0 ? sp / u0 : 0; return [ratio / 2, ratio, 'speed']; }
    return [sp / speedMax(), sp, 'speed'];
  }
  function buildSlice() {
    for (const k of ['slice', 'arrows']) if (S[k]) { group.remove(S[k]); S[k].geometry.dispose(); if (S[k].material.map) S[k].material.map.dispose(); S[k].material.dispose(); S[k] = null; }
    if (!S.opts.plane || S.opts.plane === 'off' || !S.run || !S.F) return;
    const P = planeInfo(), n1 = P.n1, n2 = P.n2, data = new Uint8Array(n1 * n2 * 4), q = S.opts.planeQuantity || 'speed';
    for (let j = 0; j < n2; j++) for (let i = 0; i < n1; i++) {
      const g = P.at((i + 0.5) / n1, (j + 0.5) / n2), v = valueAt(q, g[0], g[1], g[2]), o = 4 * (i + n1 * j);
      if (!v) { data[o + 3] = 0; continue; }
      const c = col(v[2], v[0]); data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 235;
    }
    const tex = new THREE.DataTexture(data, n1, n2, THREE.RGBAFormat); tex.needsUpdate = true; tex.magFilter = THREE.NearestFilter; tex.minFilter = THREE.NearestFilter; tex.colorSpace = THREE.SRGBColorSpace;
    const w = P.corners.map(c => toWorld(S.run.G, c[0], c[1], c[2])), g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([...w[0], ...w[1], ...w[2], ...w[3]], 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2)); g.setIndex([0, 1, 2, 0, 2, 3]);
    const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true, side: THREE.DoubleSide, depthWrite: false, toneMapped: false, fog: false, opacity: 0.88 });
    const mesh = new THREE.Mesh(g, m); mesh.name = 'wind-plane'; mesh.frustumCulled = false; mesh.raycast = () => {}; mesh.renderOrder = 7; S.slice = mesh; group.add(mesh);
    // arrows every ~1.6 m: where the air is
    if (S.opts.arrows !== false) {
      const G = S.run.G, step = Math.max(1, Math.round(1.6 / G.h)), items = [], cone = new THREE.ConeGeometry(0.1, 0.5, 6); cone.translate(0, 0.25, 0);
      for (let j = step >> 1; j < n2; j += step) for (let i = step >> 1; i < n1; i += step) {
        const gp = P.at((i + 0.5) / n1, (j + 0.5) / n2), v = [0, 0, 0]; if (!velocity(gp[0], gp[1], gp[2], v)) continue;
        const sp = Math.hypot(v[0], v[1], v[2]) * S.run.units.vs; if (sp < 0.05) continue;
        items.push({ gp, v, sp });
      }
      const am = new THREE.MeshBasicMaterial({ toneMapped: false, fog: false }), im = new THREE.InstancedMesh(cone, am, Math.max(1, items.length)), M = new THREE.Matrix4(), Q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), C = new THREE.Color();
      items.forEach((it, k) => { const w = toWorld(G, it.gp[0], it.gp[1], it.gp[2]), d = vecToWorld(G, it.v[0], it.v[1], it.v[2]), dir = new THREE.Vector3(d[0], d[1], d[2]).normalize(), s = 0.6 + 1.4 * Math.min(1, it.sp / speedMax()); Q.setFromUnitVectors(up, dir); M.compose(new THREE.Vector3(w[0], w[1], w[2]), Q, new THREE.Vector3(s, s, s)); im.setMatrixAt(k, M); const c = col('speed', it.sp / speedMax()); im.setColorAt(k, C.setRGB(lin(c[0]), lin(c[1]), lin(c[2]))); });
      im.count = items.length; im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; im.name = 'wind-arrows'; im.frustumCulled = false; im.raycast = () => {}; im.renderOrder = 8; S.arrows = im; group.add(im);
    }
  }

  // ---------- the garden at 1.5 m ----------
  function buildPed() {
    if (S.ped) { group.remove(S.ped); S.ped.geometry.dispose(); S.ped.material.map.dispose(); S.ped.material.dispose(); S.ped = null; }
    if (!S.opts.pedestrian || !S.run || !S.F) return;
    const G = S.run.G, R = 24, cx = G.c[0], cy = G.c[1], n = 96, zOf = (x, y) => (app.groundZ ? app.groundZ(x, y) : G.zFloor) + 1.5, q = S.opts.pedQuantity || 'speed', data = new Uint8Array(n * n * 4);
    const pos = [], uv = [], idx = [];
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { const x = cx - R + 2 * R * i / n, y = cy - R + 2 * R * j / n; pos.push(x, y, zOf(x, y)); uv.push(i / n, j / n); }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = i + (n + 1) * j; idx.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1); }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = cx - R + 2 * R * (i + 0.5) / n, y = cy - R + 2 * R * (j + 0.5) / n, g = toGrid(G, x, y, zOf(x, y) - G.zFloor + 0 - 0), o = 4 * (i + n * j);
      if (g[0] < 0 || g[1] < 0 || g[0] > G.sizeM[0] || g[1] > G.sizeM[1]) { data[o + 3] = 0; continue; }
      const gz = Math.max(0.5 * G.h, zOf(x, y) - G.zFloor), v = valueAt(q === 'ratio' ? 'ratio' : 'speed', g[0], g[1], gz);
      if (!v) { data[o + 3] = 0; continue; }
      const c = col('speed', q === 'ratio' ? v[0] : v[0]); data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 215;
    }
    const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat); tex.needsUpdate = true; tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter; tex.colorSpace = THREE.SRGBColorSpace;
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); g.setIndex(idx);
    const m = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false, fog: false, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(g, m); mesh.name = 'wind-pedestrian'; mesh.frustumCulled = false; mesh.raycast = () => {}; mesh.renderOrder = 6; S.ped = mesh; group.add(mesh);
  }

  // ---------- the domain box and the probe ----------
  function buildBox() {
    if (S.box) { group.remove(S.box); S.box.geometry.dispose(); S.box.material.dispose(); S.box = null; }
    if (!S.opts.box || !S.run) return;
    const G = S.run.G, c = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]].map(p => toWorld(G, p[0] * G.sizeM[0], p[1] * G.sizeM[1], p[2] * G.sizeM[2])), e = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7], pos = [];
    for (const i of e) pos.push(...c[i]);
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x9aa7b4, transparent: true, opacity: 0.5, toneMapped: false })); l.name = 'wind-box'; l.frustumCulled = false; l.raycast = () => {}; S.box = l; group.add(l);
  }
  function setMarker(p) {
    if (!p) { if (S.marker) { group.remove(S.marker); S.marker.geometry.dispose(); S.marker.material.dispose(); S.marker = null; } app.requestRender(); return; }
    if (!S.marker) { S.marker = new THREE.Mesh(new THREE.SphereGeometry(0.18, 14, 10), new THREE.MeshBasicMaterial({ color: 0xffd54a, depthTest: false, toneMapped: false })); S.marker.renderOrder = 30; S.marker.raycast = () => {}; S.marker.name = 'wind-probe'; group.add(S.marker); }
    S.marker.position.set(p[0], p[1], p[2]); app.requestRender();
  }

  const api = {
    group, state: S,
    // data: { run, F, surface, ev } any of them; opts: what to show
    set(data, opts) {
      const prevSurface = S.surface, prevRun = S.run;
      if (data) { if (data.run) S.run = data.run; if ('F' in data) S.F = data.F; if ('surface' in data) S.surface = data.surface; if ('ev' in data) S.ev = data.ev; }
      if (opts) S.opts = { ...S.opts, ...opts };
      if (S.run) S.vmax = Math.max(1, Math.ceil(1.5 * windAt(S.run, Math.max(S.run.G.Hb, 2)) * 2) / 2);
      return api;
    },
    refresh(what) {
      const all = !what, has = k => all || what.includes(k);
      if (has('skin')) { if (S.surface !== S.skinSurface) { buildSkin(); S.skinSurface = S.surface; } if (S.skin) { S.skin.visible = !!S.opts.skin; if (S.opts.skin) paintSkin(); } }
      if (has('lines')) buildLines();
      if (has('tracers')) buildTracers();
      if (has('plane')) buildSlice();
      if (has('ped')) buildPed();
      if (has('box')) buildBox();
      app.requestRender();
    },
    setMarker,
    legend() { return { cp: CP_RANGE.slice(), speedMax: S.vmax }; },
    stats() { return { skin: !!S.skin && S.skin.visible, streamlines: !!S.lines, tracers: S.tracers ? S.tracers.P.n : 0, plane: !!S.slice, arrows: S.arrows ? S.arrows.count : 0, pedestrian: !!S.ped, box: !!S.box, triangles: S.skin ? S.skin.geometry.attributes.position.count / 3 : 0 }; },
    dispose() {
      if (S.off) { S.off(); S.off = null; }
      for (const m of [S.skin, S.lines, S.slice, S.arrows, S.ped, S.marker, S.box, S.tracers && S.tracers.points]) if (m) { group.remove(m); m.geometry.dispose(); if (m.material.map) m.material.map.dispose(); m.material.dispose(); }
      app.scene.remove(group); S.skin = S.lines = S.slice = S.arrows = S.ped = S.marker = S.box = S.tracers = null; S.run = S.F = S.surface = S.ev = null; app.requestRender();
    },
  };
  return api;
}
