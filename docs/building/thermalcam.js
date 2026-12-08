// The thermal camera: a handheld (or placed) instrument whose screen shows what is in front of it in false colour, every surface drawn at its TEMPERATURE.
// The temperatures are the page's own models, never measurements, and the screen says ESTIMATED:
//   a house surface   the same number as the infrared thermometer (tool-samples.js surfaceAt / surfaceTemp: room air, U value, EN ISO 6946 surface resistances) for the
//                     face you look at (inside face of its room, outside face of an outer wall); windows are drawn opaque at the temperature of their glass (a thermal camera
//                     does not see through glass); an element without a thermal surface is at the air of the room it stands in, or the outdoor air
//   a device          tool-samples.js deviceSurfaceTemp: the data's own temperature where it has one (water heater set point, tank, floor loop flow), else a stated typical value
//   outdoors          the outdoor air of the weather (or the thermal day); NO sun boost: the thermal model keeps no outer surface temperature and the infrared thermometer
//                     does not add one, so the camera does not either. The sky is the outdoor air minus 18 K (4 K under an overcast sky): an estimate
// How it is drawn: one extra render pass of the scene into a 160 x 120 target (30 x 23 degrees, like an entry-level camera) with an override material (a vertex shader reads the
// temperature of the vertex from a small float texture, a fragment shader writes it as two bytes), read back, painted with the palette on the instrument's canvas with the
// spot, the min and max markers and the scale. The temperature of a vertex is chosen ONCE per batch (batch.js) from its element and its normal; the texture is written again
// when something the models read changed. Nothing runs unless the camera is held or placed AND something changed (the walker moved or turned, the time, the weather, a state),
// at most 10 times a second (a trailing redraw is a one-shot ticker at 10 fps). The full overlay (V) draws the main view itself with the same material, only while on.
// Keys with the camera held: R palette (iron, rainbow, grey), G lock or free the range, V the full view. Auto range: the 2nd to 98th percentile of the picture (sky left out), at least 6 K; it holds for 2.5 s before it shrinks.
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import * as S from './tool-samples.js';
import { drawProxies } from './batch.js';

export const W = 160, H = 120, FOV = 23, T0 = -50, TS = 150, GAP_HAND = 100, GAP_PLACED = 700, HOLD_MS = 2500, EMISSIVITY = 0.95;
const hex = h => [(h >> 16 & 255), (h >> 8 & 255), (h & 255)];
export const PALS = {
  iron: [0x000010, 0x2a0a5e, 0x7a1370, 0xc2255a, 0xee5a1f, 0xf8a31c, 0xffe27a, 0xffffff].map(hex),
  rainbow: [0x2a2cff, 0x1a7cff, 0x14c9ff, 0x2ee8a0, 0x6ee83a, 0xffe14a, 0xff8a1f, 0xff2a1a].map(hex),
  grey: [0x000000, 0x242424, 0x494949, 0x6d6d6d, 0x929292, 0xb6b6b6, 0xdbdbdb, 0xffffff].map(hex),
};
export const PAL_ORDER = ['iron', 'rainbow', 'grey'];
export const palAt = (name, x) => { const p = PALS[name] || PALS.iron, f = Math.min(1, Math.max(0, x)) * 7, i = Math.min(6, Math.floor(f)), k = f - i, a = p[i], b = p[i + 1]; return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k]; };

const VERT = `attribute float aTid; uniform sampler2D uTT; flat varying float vT;
void main() {
  vT = texelFetch(uTT, ivec2(int(aTid + 0.5), 0), 0).r;
  #include <begin_vertex>
  #include <project_vertex>
}`;
const FRAG = `precision highp float; flat varying float vT; uniform vec2 uRange; uniform vec3 uPal[8];
vec3 pal(float x) { float f = clamp(x, 0.0, 1.0) * 7.0; int i = int(min(f, 6.0)); return mix(uPal[i], uPal[i + 1], f - float(i)); }
void main() {
#ifdef DIRECT
  gl_FragColor = vec4(pal((vT - uRange.x) / max(0.5, uRange.y - uRange.x)), 1.0);
#else
  float k = clamp((vT - (${T0}.0)) / ${TS}.0, 0.0, 1.0); float v = floor(k * 65535.0 + 0.5);
  gl_FragColor = vec4(floor(v / 256.0) / 255.0, mod(v, 256.0) / 255.0, 0.0, 1.0);
#endif
}`;

// ---------- the state ----------
const P = { ready: false, arr: new Float32Array(1024), n: 2, prov: [], tex: null, byEl: new Map(), floorIn: new Map(), elTex: new Map(), roomTex: new Map(), thingTex: new Map(), done: new WeakSet(), nBatches: 0, nVerts: 0,
  rev: 0, passes: 0, frames: 0, pal: 'iron', rt: null, buf: new Uint8Array(W * H * 4), matEnc: null, matDirect: null, cam: new THREE.PerspectiveCamera(FOV, W / H, 0.05, 450), cost: null, prepMs: 0,
  overlay: false, ov: null, ovState: null, wide: { cur: null, hold: 0, lock: null }, wideAt: 0, wideSig: '', sky: 0, skyV: 0, hiddenNow: null, timers: new Map(), events: false };
const world = () => app.scene && app.scene.getObjectByName('toolsWorld');

function alloc(fn, meta) { if (P.n >= P.arr.length) return 0; P.prov.push({ i: P.n, fn, meta: meta || { kind: 'other' } }); return P.n++; }   // meta says what the texel stands for (vision.js reads it to paint the same surfaces by another quantity)
const sv = (id, thing) => { try { return app.statevars ? app.statevars.getValue(id, thing) : null; } catch { return null; } };
const outT = () => S.thermalFallback();
const faceT = (s, face) => { const r = S.surfaceTemp(s, face); return r ? r.T : outT(); };
const roomTexel = guid => {
  let i = P.roomTex.get(guid); if (i != null) return i;
  i = alloc(() => { const v = sv('room-air-temperature', guid); return Number.isFinite(v) ? v : outT(); }, { kind: 'room', room: guid }); P.roomTex.set(guid, i); return i;
};
function elTexel(guid) {   // an element without a thermal surface: the air of the room it stands in, else the outdoor air (texel 0)
  if (P.elTex.has(guid)) return P.elTex.get(guid);
  let i = 0; const o = app.meshByGuid.get(guid);
  if (o) { try { const b = new THREE.Box3().setFromObject(o), c = b.getCenter(new THREE.Vector3()); let rm = S.roomGuidAt(c); if (!rm) { c.z = b.min.z + 0.3; rm = S.roomGuidAt(c); } if (rm) i = roomTexel(rm.guid); } catch { i = 0; } }
  P.elTex.set(guid, i); return i;
}
function thingTexel(id) {
  let i = P.thingTex.get(id); if (i != null) return i;
  const th = app.svc.thingFor(id);
  i = alloc(() => { try { const r = S.deviceSurfaceTemp(th); return r && Number.isFinite(r.T) ? r.T : outT(); } catch { return outT(); } }, { kind: 'thing', thing: id }); P.thingTex.set(id, i); return i;
}
const boxDist = (b, x, y, z) => { const dx = Math.max(b[0] - x, 0, x - b[3]), dy = Math.max(b[1] - y, 0, y - b[4]), dz = Math.max(b[2] - z, 0, z - b[5]); return Math.hypot(dx, dy, dz); };
function surfaceTexel(L, guid, x, y, z, nx, ny, nz) {
  // the surfaces of this element whose plane agrees with the face: the inside face of its room (the face looks against the surface normal) is preferred, else the outside face
  let bi = null, bd = 1e9, bo = null, od = 1e9;
  for (const c of L) {
    const d = c.n[0] * nx + c.n[1] * ny + c.n[2] * nz, dist = boxDist(c.box, x, y, z);
    if (d < -0.7) { if (dist < bd) { bd = dist; bi = c; } } else if (d > 0.7) { if (dist < od) { od = dist; bo = c; } }
  }
  if (bi) return bi.tin; if (bo) return bo.tout; return -1;
}
function prepareBatch(b) {
  const pos = b.pos.array, nor = b.nor.array, tid = new Float32Array(b.nv);
  for (const part of b.parts) {
    const owner = part.el && part.el.owner; let guid = null, thing = null;
    for (let o = owner; o; o = o.parent) { const u = o.userData || {}; if (!guid && u.guid) guid = u.guid; if (!thing && (u.thingId || u.pickId)) thing = u.thingId || u.pickId; if (guid && thing) break; }
    const v0 = part.v0, v1 = part.v0 + part.vn;
    if (thing && app.svc && app.svc.has && app.svc.has(thing) && !guid) { tid.fill(thingTexel(thing), v0, v1); continue; }
    if (!guid) {   // no element, no thing: the room that holds the middle of the part (the floor decals of materials.js are the case), else the outdoor air
      let cx = 0, cy = 0, cz = 0; for (let k = v0; k < v1; k++) { cx += pos[k * 3]; cy += pos[k * 3 + 1]; cz += pos[k * 3 + 2]; } const n = Math.max(1, v1 - v0);
      const rm = S.roomGuidAt(new THREE.Vector3(cx / n, cy / n, cz / n)); let tx = 0;
      if (rm) tx = /^floor-/.test((owner && owner.name) || '') && P.floorIn.has(rm.guid) ? P.floorIn.get(rm.guid) : roomTexel(rm.guid);
      tid.fill(tx, v0, v1); continue;
    }
    const L = P.byEl.get(guid), dflt = elTexel(guid);
    if (!L) { tid.fill(dflt, v0, v1); continue; }
    for (let k = v0; k < v1; k++) { const j = surfaceTexel(L, guid, pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2], nor[k * 3], nor[k * 3 + 1], nor[k * 3 + 2]); tid[k] = j >= 0 ? j : L[0].tin; }   // a reveal or a frame side that no surface plane agrees with: the inside face of the element's first surface
  }
  b.tid = new THREE.BufferAttribute(tid, 1);
  for (const m of Object.values(b.meshes || {})) m.geometry.setAttribute('aTid', b.tid);
  P.done.add(b); P.nBatches++; P.nVerts += b.nv;
}
function prepare() {
  if (!P.ready) {
    const t0 = performance.now(), th = app.systems && app.systems.thermal;
    P.arr = new Float32Array(1024); P.n = 2; P.prov = []; P.floorIn.clear(); P.byEl.clear(); P.elTex.clear(); P.roomTex.clear(); P.thingTex.clear();
    if (th && th.surfaces) for (const s of th.surfaces) {
      if (!s.polygon || !s.normal || !s.element) continue;
      let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9; for (const q of s.polygon) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); z0 = Math.min(z0, q[2]); z1 = Math.max(z1, q[2]); }
      const c = { s, n: s.normal, box: [x0, y0, z0, x1, y1, z1], tin: alloc(() => faceT(s, 'in'), { kind: 'surface', face: 'in', s, room: s.room, element: s.element }), tout: alloc(() => faceT(s, 'out'), { kind: 'surface', face: 'out', s, room: s.boundary === 'room' ? s.otherRoom : null, element: s.element }) };
      (P.byEl.get(s.element) || P.byEl.set(s.element, []).get(s.element)).push(c); if (s.kind === 'floor' && !P.floorIn.has(s.room)) P.floorIn.set(s.room, c.tin);
    }
    P.tex = new THREE.DataTexture(P.arr, P.arr.length, 1, THREE.RedFormat, THREE.FloatType); P.tex.minFilter = P.tex.magFilter = THREE.NearestFilter; P.tex.generateMipmaps = false; P.tex.needsUpdate = true;
    const mk = direct => new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, defines: direct ? { DIRECT: 1 } : {}, side: THREE.DoubleSide, toneMapped: false, fog: false,
      uniforms: { uTT: { value: P.tex }, uRange: { value: new THREE.Vector2(0, 30) }, uPal: { value: PALS.iron.map(c => new THREE.Vector3(c[0] / 255, c[1] / 255, c[2] / 255)) } } });
    P.matEnc = mk(false); P.matDirect = mk(true);
    P.rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true, generateMipmaps: false });
    P.rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
    P.ready = true; P.prepMs += performance.now() - t0;
  }
  const t1 = performance.now(); let any = false;
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) if (b.pos && b.parts && b.parts.length && b.meshes && !P.done.has(b)) { prepareBatch(b); any = true; }
  if (any) P.prepMs += performance.now() - t1;
  return P;
}
function refreshTemps() {
  P.arr[0] = outT(); P.arr[1] = S.groundT();
  for (const p of P.prov) { let v; try { v = p.fn(); } catch { v = P.arr[0]; } P.arr[p.i] = Number.isFinite(v) ? v : P.arr[0]; }
  P.tex.needsUpdate = true;
}
const skyT = () => { const o = S.outdoor(), cl = o && o.w && Number.isFinite(o.w.cloud) ? o.w.cloud : 0; return S.thermalFallback() - (cl > 0.8 ? 4 : 18); };

// ---------- one pass ----------
const _cc = new THREE.Color(), _sky = new THREE.Color();
function collect(o, out) {
  for (const c of o.children) {
    if (!c.visible) continue;
    if (c.name === 'toolsWorld' || c.isSprite || c.isLine || c.isPoints) { out.push(c); continue; }
    if (c.isMesh && !c.userData.batch && c.material) { const m = Array.isArray(c.material) ? c.material[0] : c.material; if (m && (m.side === THREE.BackSide || m.transparent)) { out.push(c); continue; } }
    collect(c, out);
  }
}
function begin(mat, camera, skyColour, rtOn) {
  const R = app.renderer, scene = app.scene, st = { hidden: [], fog: scene.fog, bg: scene.background, om: scene.overrideMaterial, ca: R.getClearAlpha(), nu: R.shadowMap.needsUpdate };
  R.getClearColor(_cc); st.cc = _cc.clone(); collect(scene, st.hidden); for (const o of st.hidden) o.visible = false;
  scene.fog = null; scene.background = null; scene.overrideMaterial = mat; R.shadowMap.needsUpdate = false; R.setClearColor(skyColour, 1);
  drawProxies(true);   // this pass draws the house from its proxies (batch.js keeps them off the cameras' layer otherwise)
  void camera; void rtOn; return st;
}
function end(st) {
  const R = app.renderer, scene = app.scene;
  for (const o of st.hidden) o.visible = true;
  drawProxies(false);
  scene.fog = st.fog; scene.background = st.bg; scene.overrideMaterial = st.om; R.shadowMap.needsUpdate = st.nu; R.setClearColor(st.cc, st.ca);
}
function setPal(mat, name) { const p = PALS[name] || PALS.iron, u = mat.uniforms.uPal.value; for (let i = 0; i < 8; i++) u[i].set(p[i][0] / 255, p[i][1] / 255, p[i][2] / 255); }
function encColour(T) { const v = Math.round(Math.min(1, Math.max(0, (T - T0) / TS)) * 65535); return _sky.setRGB(Math.floor(v / 256) / 255, (v % 256) / 255, 0, THREE.LinearSRGBColorSpace); }
function aim(cam, eye, dir, up, fov, aspect, hand) {
  cam.position.copy(eye); cam.fov = fov; cam.aspect = aspect; cam.near = 0.05; cam.far = 450;
  if (hand) app.camera.getWorldQuaternion(cam.quaternion);
  else { cam.up.copy(up); cam.lookAt(eye.clone().add(dir)); }
  cam.updateMatrixWorld(true); cam.updateProjectionMatrix();
}
// render the scene as the encoded temperatures into the 160 x 120 target and read them back; returns { buf, skyV } (the camera is already aimed)
function capturePass() {
  const R = app.renderer, t0 = performance.now(), i0 = R.info.render.calls, g0 = R.info.render.triangles, ar = R.info.autoReset;
  const skyTv = skyT(), st = begin(P.matEnc, P.cam, encColour(skyTv), true);
  R.info.autoReset = false;
  try { R.setRenderTarget(P.rt); R.clear(); R.render(app.scene, P.cam); R.readRenderTargetPixels(P.rt, 0, 0, W, H, P.buf); }
  finally { R.setRenderTarget(null); R.info.autoReset = ar; end(st); }
  P.passes++; P.skyV = Math.round(Math.min(1, Math.max(0, (skyTv - T0) / TS)) * 65535);
  P.cost = { ms: +(performance.now() - t0).toFixed(2), calls: R.info.render.calls - i0, triangles: R.info.render.triangles - g0 };
  return P.buf;
}
function analyse(buf) {
  const T = new Float32Array(W * H); let mn = 1e9, mx = -1e9, mi = -1, xi = -1, sky = 0;
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const v = buf[p] * 256 + buf[p + 1]; T[i] = v / 65535 * TS + T0;
    if (v === P.skyV) { sky++; continue; }
    if (T[i] < mn) { mn = T[i]; mi = i; } if (T[i] > mx) { mx = T[i]; xi = i; }
  }
  if (mi < 0) { mn = mx = T[W * H >> 1]; mi = xi = W * H >> 1; }
  // the auto range is the 2nd to the 98th percentile of what is not sky, as a real camera's histogram range: one hot or cold spot (a lamp, the stove) does not flatten the rest; the min and max markers stay the true extremes
  let p2 = mn, p98 = mx; const n = W * H - sky;
  if (n > 50) { const v = new Float32Array(n); for (let i = 0, p = 0, k = 0; i < W * H; i++, p += 4) if (buf[p] * 256 + buf[p + 1] !== P.skyV) v[k++] = T[i]; v.sort(); p2 = v[Math.floor(0.02 * (n - 1))]; p98 = v[Math.ceil(0.98 * (n - 1))]; }
  return { T, min: mn, max: mx, minI: mi, maxI: xi, p2, p98, skyFrac: sky / (W * H) };
}
function rangeStep(rs, mn, mx, now) {   // auto range (from the 2-98 percentiles): grows at once, shrinks after HOLD_MS; a lock keeps what it has
  if (rs.lock) return rs.lock;
  let lo = Math.floor(mn - 0.5), hi = Math.ceil(mx + 0.5); if (hi - lo < 6) { const c = (hi + lo) / 2; lo = Math.floor(c - 3); hi = lo + 6; }
  if (!rs.cur) { rs.cur = [lo, hi]; rs.hold = now; }
  else if (lo < rs.cur[0] || hi > rs.cur[1]) { rs.cur = [Math.min(lo, rs.cur[0]), Math.max(hi, rs.cur[1])]; rs.hold = now; }
  else if (now - rs.hold > HOLD_MS && (lo > rs.cur[0] || hi < rs.cur[1])) { rs.cur = [lo, hi]; rs.hold = now; }
  return rs.cur;
}
function colourise(an, range, pal) {
  const img = new Uint8ClampedArray(W * H * 4), span = Math.max(0.5, range[1] - range[0]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const c = palAt(pal, (an.T[(H - 1 - y) * W + x] - range[0]) / span), o = (y * W + x) * 4; img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = 255; }   // the read-back rows run bottom to top
  return img;
}

// ---------- the instrument ----------
const nfT = v => S.tempBig(v);
const handCtx = ctx => !!ctx.hand;
function signature(ctx) {
  const e = ctx.eye, d = ctx.dir, s = ctx.state && ctx.state.tc;
  return [e.x.toFixed(3), e.y.toFixed(3), e.z.toFixed(3), d.x.toFixed(3), d.y.toFixed(3), d.z.toFixed(3), P.rev, P.pal, s && s.lock ? s.lock.join() : '', app.camera.quaternion.x.toFixed(3), app.camera.quaternion.z.toFixed(3)].join('|');
}
function later(ms, ctx) {
  const s = ctx.state; if (!s || s.pend) return; s.pend = true;
  setTimeout(() => { s.pend = false; app.requestRender('3d'); if (!ctx.hand && app.tools && app.tools.placed) app.requestRender(); }, Math.max(20, ms));
}
export function ensure() {
  if (!app.renderer || !app.scene || !app.systems || !app.systems.thermal) return false;
  if (!S.outdoor()) return false;
  prepare(); return true;
}
function capture(ctx, s) {
  const tc = s.tc || (s.tc = { cur: null, hold: 0, lock: null });
  refreshTemps();
  const hand = handCtx(ctx), up = Math.abs(ctx.dir.z) > 0.95 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
  aim(P.cam, ctx.eye, ctx.dir, up, FOV, W / H, hand);
  const buf = capturePass(), an = analyse(buf), now = performance.now(), range = rangeStep(tc, an.p2, an.p98, now).slice();
  const img = colourise(an, range, P.pal), cx = W >> 1, cy = H >> 1, centre = an.T[cy * W + cx];
  const hit = hand && ctx.ray ? S.cast(ctx.ray.origin, ctx.ray.dir, 80) : S.cast(ctx.eye, ctx.dir, 80);
  const ir = hit ? S.SAMPLERS.ir({ hit }) : null;
  const useIr = !!(ir && ir.ok && ir.value != null && !ir.tag), spot = useIr ? ir.value : centre;   // the thermometer's number where it derives one from the model; where it only has the room air or the outdoor air (an estimate: a pane of glass set back in its reveal) the picture's own centre
  const px = i => [i % W, H - 1 - Math.floor(i / W)];
  const r = { ok: true, value: spot, big: nfT(spot), unit: S.tempUnit(), tag: 'estimated', status: useIr ? ir.status : ir && hit ? ir.status : t('sky'), lines: [t('min {a} · max {b}', { a: nfT(an.min), b: nfT(an.max) }), t('range {a} to {b} {u}{lock}', { a: nfT(range[0]), b: nfT(range[1]), u: S.tempUnit(), lock: tc.lock ? ' · ' + t('locked') : '' })],
    point: hit ? hit.point.toArray() : null, target: ir && ir.target ? ir.target : { id: 'sky', name: t('Sky') }, note: t('False colour from the page\'s thermal model, not a measurement; emissivity {e}; glass shows its own surface; no sun boost outdoors', { e: EMISSIVITY }),
    thermal: { img, min: an.min, max: an.max, minAt: px(an.minI), maxAt: px(an.maxI), range, pal: P.pal, locked: !!tc.lock, spot, centre, spotFromModel: useIr, skyFrac: an.skyFrac, rev: ++P.frames } };
  if (useIr) { r.surface = ir.surface; r.dist = ir.dist; }
  return r;
}
// the sampler of the instrument (tools.js registers it): the picture is taken only when something changed, at most 10 times a second in the hand
export function sample(ctx) {
  const s = ctx.state || (ctx.state = {});
  if (!ensure()) return { ok: false, big: '--', unit: S.tempUnit(), lines: [t('no thermal model')], status: t('Start the thermal model'), tag: '' };
  if (!P.events) hook();
  const now = performance.now(), sig = signature(ctx);
  if (s.r && s.sig === sig) return s.r;
  const gap = handCtx(ctx) ? GAP_HAND : GAP_PLACED;
  if (s.r && now - s.t < gap) { later(gap - (now - s.t), ctx); return s.r; }
  s.r = capture(ctx, s); s.t = now; s.sig = sig; return s.r;
}
export function screenModel(r, d, title) {
  if (!r || !r.thermal) return { title, big: '--', unit: r ? r.unit : '', lines: r ? (r.lines || []).slice(0, 2) : [], status: r ? r.status : '', tag: '' };
  return { title, kind: 'thermalcam', big: r.big, unit: r.unit, tag: 'estimated', lines: r.lines, status: r.status, thermal: r.thermal, rev: r.thermal.rev };
}
function thumbOf(th) {
  const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d'); g.putImageData(new ImageData(th.img, W, H), 0, 0);
  // the cross and the markers are drawn on the thumbnail too, so the picture says where the numbers are
  g.strokeStyle = '#fff'; g.lineWidth = 1; g.beginPath(); g.moveTo(W / 2 - 6, H / 2); g.lineTo(W / 2 + 6, H / 2); g.moveTo(W / 2, H / 2 - 6); g.lineTo(W / 2, H / 2 + 6); g.stroke();
  return c.toDataURL('image/png');
}
export function use(r) {
  if (!r || !r.thermal) return null; const th = r.thermal, u = r.unit;
  return { value: r.value, unit: u, text: t('spot {s} · min {a} · max {b} {u}', { s: nfT(r.value), a: nfT(th.min), b: nfT(th.max), u }), point: r.point,
    extra: { snapshot: true, spot: th.spot, min: th.min, max: th.max, range: th.range.slice(), palette: th.pal, thumb: thumbOf(th), emissivity: EMISSIVITY, spotFromModel: th.spotFromModel } };
}

// ---------- keys and the full view ----------
export function setPalette(name) { if (!PALS[name]) throw new Error('Palette: ' + PAL_ORDER.join(', ') + '.'); P.pal = name; P.rev++; if (P.matDirect) setPal(P.matDirect, name); app.requestRender(); return name; }
export const cyclePalette = () => setPalette(PAL_ORDER[(PAL_ORDER.indexOf(P.pal) + 1) % PAL_ORDER.length]);
export function lockRange(state, on) {   // the hand's range: lock the one on screen, or free it
  const tc = state.tc || (state.tc = { cur: null, hold: 0, lock: null }); const want = on == null ? !tc.lock : !!on;
  tc.lock = want ? (tc.cur ? tc.cur.slice() : (state.r && state.r.thermal ? state.r.thermal.range.slice() : null)) : null; P.rev++; app.requestRender(); return !!tc.lock;
}
const STYLE = `#tcView{position:absolute;inset:0;z-index:9;pointer-events:none;font:600 13px system-ui,sans-serif;color:#fff}
#tcView .tcv-banner{position:absolute;left:50%;top:10px;transform:translateX(-50%);background:rgba(12,10,26,.86);border:1px solid #ffb02e;border-radius:8px;padding:4px 12px;white-space:nowrap;max-width:94%;overflow:hidden;text-overflow:ellipsis}
#tcView .tcv-scale{position:absolute;right:14px;top:70px;bottom:130px;display:flex;gap:6px;align-items:stretch}
#tcView canvas{width:18px;border:1px solid rgba(255,255,255,.7);border-radius:3px;height:100%}
#tcView .tcv-lab{display:flex;flex-direction:column;justify-content:space-between;text-shadow:0 0 3px #000,0 0 3px #000;font-size:12px}
#tcView .tcv-note{position:absolute;right:14px;bottom:128px;background:rgba(12,10,26,.8);border-radius:6px;padding:2px 8px;font-size:11px;font-weight:500}`;
function ovBuild() {
  if (P.ov) return P.ov; const stage = document.getElementById('stage'); if (!stage) return null;
  const st = document.createElement('style'); st.textContent = STYLE; document.head.appendChild(st);
  const el = document.createElement('div'); el.id = 'tcView'; el.hidden = true;
  el.innerHTML = `<div class="tcv-banner"></div><div class="tcv-scale"><canvas width="1" height="64"></canvas><div class="tcv-lab"><span class="hi"></span><span class="mid"></span><span class="lo"></span></div></div><div class="tcv-note"></div>`;
  stage.appendChild(el); P.ov = el; return el;
}
function ovDraw() {
  const el = ovBuild(); if (!el) return; const cv = el.querySelector('canvas'), g = cv.getContext('2d'), r = P.wide.cur || [0, 30];
  cv.height = 64; for (let y = 0; y < 64; y++) { const c = palAt(P.pal, 1 - y / 63); g.fillStyle = `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`; g.fillRect(0, y, 1, 1); }
  el.querySelector('.hi').textContent = nfT(r[1]) + ' ' + S.tempUnit(); el.querySelector('.lo').textContent = nfT(r[0]) + ' ' + S.tempUnit(); el.querySelector('.mid').textContent = nfT((r[0] + r[1]) / 2);
  el.querySelector('.tcv-banner').textContent = t('Thermal view: surface temperatures from the model, not measured');
  el.querySelector('.tcv-note').textContent = t('ESTIMATED · emissivity {e} · {p} · sky and outdoor surfaces without sun', { e: EMISSIVITY, p: P.pal });
}
export function setOverlay(on) {
  on = !!on && ensure(); if (on === P.overlay) return P.overlay;
  P.overlay = on; const el = ovBuild(); if (el) el.hidden = !on; if (on) { P.wideAt = 0; P.wideSig = ''; } else if (P.ovState) afterMain();
  app.requestRender(); return P.overlay;
}
export const overlayOn = () => P.overlay;
// before the main render: the main view itself in false colour (the same material, the main camera)
export function beforeMain() {
  if (!P.overlay || !P.ready) return; prepare();
  const now = performance.now(), cam = app.camera, sig = [cam.position.x.toFixed(2), cam.position.y.toFixed(2), cam.position.z.toFixed(2), cam.quaternion.x.toFixed(3), cam.quaternion.y.toFixed(3), cam.quaternion.z.toFixed(3), cam.fov.toFixed(1), P.rev, P.pal].join('|');
  if (sig !== P.wideSig && now - P.wideAt >= GAP_HAND) {   // the range of what the main view sees: one small pass with the main camera's optics, at most 10 a second
    refreshTemps(); P.cam.position.copy(cam.position); cam.getWorldQuaternion(P.cam.quaternion); P.cam.fov = cam.fov; P.cam.aspect = cam.aspect; P.cam.near = 0.05; P.cam.far = 450; P.cam.updateMatrixWorld(true); P.cam.updateProjectionMatrix();
    const an = analyse(capturePass()); P.wide.cur = rangeStep(P.wide, an.p2, an.p98, now).slice(); P.wideAt = now; P.wideSig = sig; ovDraw();
  } else if (sig !== P.wideSig) { if (!P.wideLater) { P.wideLater = true; setTimeout(() => { P.wideLater = false; app.requestRender(); }, GAP_HAND); } }
  const r = P.wide.cur || [0, 30]; P.matDirect.uniforms.uRange.value.set(r[0], r[1]); setPal(P.matDirect, P.pal);
  P.ovState = begin(P.matDirect, cam, (() => { const c = palAt(P.pal, 0); return _sky.setRGB(c[0] / 255, c[1] / 255, c[2] / 255, THREE.SRGBColorSpace); })(), false);
  const sk = palAt(P.pal, (skyT() - r[0]) / Math.max(0.5, r[1] - r[0])); app.renderer.setClearColor(_sky.setRGB(sk[0] / 255, sk[1] / 255, sk[2] / 255, THREE.SRGBColorSpace), 1);
}
export function afterMain() { if (P.ovState) { end(P.ovState); P.ovState = null; } }

// ---------- events, info ----------
function hook() {
  P.events = true;
  for (const ev of ['time', 'weather', 'state', 'svclive', 'statevalues', 'value', 'values', 'thermal', 'units', 'lights', 'scenario', 'scenery', 'visibility', 'layer']) app.on(ev, () => { P.rev++; });
}
export const info = () => ({ prepared: P.ready, passes: P.passes, cost: P.cost && { ...P.cost }, prepMs: +P.prepMs.toFixed(1), texels: P.n, batches: P.nBatches, vertices: P.nVerts, palette: P.pal, overlay: P.overlay, wideRange: P.wide.cur && P.wide.cur.slice(), size: [W, H], fov: [30.4, FOV] });
export const passes = () => P.passes;
// For vision.js (the whole-view modes): the texel table of the pass above. Each entry is { i, fn, meta } with meta { kind: 'surface', face, s, room, element } | { kind: 'room', room } | { kind: 'thing', thing } | { kind: 'other' }; texel 0 is the outdoor air.
// vision.js draws the same vertices (the aTid attribute prepared here) with its own palette, so the surfaces are chosen once, here. refresh() writes the temperatures into temps().
export const kit = () => (ensure() ? { prov: P.prov, temps: () => P.arr, refresh: refreshTemps, outdoor: outT, sky: skyT, palette: () => P.pal, pals: PALS, palOrder: PAL_ORDER, rev: () => P.rev, ready: () => P.ready } : null);
export function temperatureOf(guid, face = 'in') {   // the temperature the camera gives an element's face (a check reads it against the infrared thermometer)
  if (!ensure()) return null; refreshTemps(); const L = P.byEl.get(guid); if (!L || !L.length) return null; return P.arr[face === 'out' ? L[0].tout : L[0].tin];
}
export function devicesNow() { if (!ensure()) return []; refreshTemps(); return [...P.thingTex].map(([id, i]) => ({ id, T: P.arr[i], ...S.deviceSurfaceTemp(app.svc.thingFor(id)) })); }
// what the texture holds and how many vertices read each texel (for the check and for debugging a picture)
export function debug() {
  if (!P.ready) return null; const hist = new Map();
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) if (b.tid) for (const v of b.tid.array) hist.set(v, (hist.get(v) || 0) + 1);
  const names = new Map(); for (const [g, L] of P.byEl) for (const c of L) { names.set(c.tin, g + ' ' + c.s.id + ' in'); names.set(c.tout, g + ' ' + c.s.id + ' out'); }
  for (const [g, i] of P.elTex) if (!names.has(i)) names.set(i, 'el ' + g); for (const [g, i] of P.roomTex) names.set(i, 'room ' + g); for (const [g, i] of P.thingTex) names.set(i, 'thing ' + g);
  return [...hist].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([i, n]) => ({ i, n, T: P.arr[i], what: i === 0 ? 'outdoor' : names.get(i) || '?' }));
}
// the owners that read the outdoor texel (texel 0): who is drawn at the outdoor temperature and has no thermal surface or room
export function debugOutdoor() {
  const out = new Map();
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) if (b.tid) for (const part of b.parts) {
    let n = 0; for (let k = part.v0; k < part.v0 + part.vn; k++) if (b.tid.array[k] === 0) n++; if (!n) continue;
    const o = part.el && part.el.owner, chain = []; for (let x = o; x && chain.length < 4; x = x.parent) chain.push((x.name || x.type) + ':' + Object.keys(x.userData || {}).filter(k => /guid|thing|pick|room|role/.test(k)).join('+'));
    const key = set.name + ' ' + chain.join(' < '); out.set(key, (out.get(key) || 0) + n);
  }
  return [...out].sort((a, b) => b[1] - a[1]).slice(0, 25);
}
// the vertices of the batches within r metres of a point, with their normal, texel, temperature and owner (debugging a wrong colour)
export function probe(x, y, z, r = 0.3) {
  const out = [];
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) if (b.tid) for (const part of b.parts) for (let k = part.v0; k < part.v0 + part.vn; k++) {
    const p = b.pos.array, dx = p[k * 3] - x, dy = p[k * 3 + 1] - y, dz = p[k * 3 + 2] - z; if (dx * dx + dy * dy + dz * dz > r * r) continue;
    let guid = null; for (let o = part.el && part.el.owner; o; o = o.parent) if (o.userData && o.userData.guid) { guid = o.userData.guid; break; }
    const i = b.tid.array[k]; out.push({ set: set.name, guid, n: [b.nor.array[k * 3], b.nor.array[k * 3 + 1], b.nor.array[k * 3 + 2]].map(v => +v.toFixed(2)), i, T: +P.arr[i].toFixed(1), nm: (app.nodeByGuid.get(guid) || {}).l });
  }
  return out.slice(0, 40);
}
