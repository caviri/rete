// The highlight of what is selected: a thin glowing outline round its silhouette, the surface keeps its own material and colour.
//
// How (one post step in the page's own frame, no composer):
//   1. the roles (selected and ticked things, query results, the rooms and elements next to the selection, the thing under the pointer) are
//      resolved to batch parts (batch.js: an index range per part) and to plain meshes (trees, the pool, shutters ...).
//   2. per pane that sees them, two small masks are drawn with the pane's own camera, each with four channels (one per colour):
//        mask A  the whole silhouette, no depth test        mask V  the same, tested against the opaque house (a depth pre-pass of the
//        visible batches), so a part behind a wall is only in A.
//      The batch parts are drawn from their own index buffers over the batch's position buffer (no copy of vertices, a few draw calls); plain meshes
//      with scene.overrideMaterial on a camera layer per channel. Only the screen rectangle of the thing (plus the glow) is cleared, drawn and shaded.
//   3. one full-screen pass over that rectangle: from the masks it finds the distance to the edge (8 directions, sub-pixel crossings of the
//      anti-aliased mask) and draws a 2 px core with a soft 5 px glow in the role's colour; where only A has the edge (hidden behind something)
//      the line is continuous and dimmer.
// Nothing is done when nothing is highlighted; the outline is static, so it never asks for a frame (a pulse is opt in: set({pulse:true})).
// API (app.outline): on() -> true in outline mode; set({mode: 'outline' | 'fill', pulse}); get() -> {mode, pulse}; info() -> {active, objects, ms, renders, drawCalls, targets};
//   sync() recomputes the roles (ui.js restyle calls it); post(camera, rect, paneId) is the hook of viewport.js. Event 'highlight' {mode}.
// mode 'fill' is the old look: the thing itself is tinted (ui.js restyle, systems.js), no outline.
import * as THREE from 'three';
import { app } from './app.js';

const KEY = 'reteBuilding.highlight';
const COLOURS = { sel: '#ffd84a', result: '#33d6ff', room: '#4ade80', elem: '#ff9f43', hover: '#ffffff' };
const STRENGTH = { sel: 1, result: 0.85, room: 0.75, elem: 0.8, hover: 0.5 };
const GLOW = 6, RMAX = 6.5, OCCLUDED = 0.42;          // css px: reach of the glow, of the shader's taps; strength of the part behind something
const LAYER0 = 24;                                     // plain meshes: layer 24 + channel
const NCH = 4;
let mode = 'outline', pulse = false;
try { const s = localStorage.getItem(KEY); if (s === 'fill' || s === 'outline') mode = s; } catch { /* no storage */ }

// ---------- state ----------
const st = {
  chans: Array.from({ length: NCH }, () => ({ role: null, objs: [], parts: [], plain: [], entries: new Map(), flagged: [] })),
  key: '', visSig: '', box: null, boxPlain: null, objects: 0,
  rtA: null, rtV: null, mat: null, quad: null, quadScene: null, quadCam: null, sceneA: null, sceneV: null, occ: new Map(), depthMat: null, mats: null,
  ms: 0, renders: 0, drawCalls: 0, pulseOff: null, t0: 0,
};
const tmp = { v: new THREE.Vector3(), b: new THREE.Box3(), c: new THREE.Color(), col: new THREE.Color(), size: new THREE.Vector2(), i: new THREE.Matrix4() };
const partBox = new WeakMap();

// ---------- the roles ----------
function nodeObj(i) { const n = app.graph && app.graph.nodes[i]; return n ? app.meshByGuid.get(n.n) : null; }
function pickObj(id) { for (const [o, p] of app.pickables || []) if (p.id === id) return o; return null; }
function wanted() {
  const out = [[], [], [], []], roles = [null, null, null, null];
  if (mode !== 'outline' || !app.graph || !app.uiView) return { out, roles };
  const V = app.uiView, sel = V.selected, selIds = new Set();
  const add = (ch, role, o) => { if (o) { out[ch].push(o); roles[ch] = role; } };
  if (sel) {
    if (sel.n) { add(0, 'sel', app.meshByGuid.get(sel.n)); selIds.add(sel.n); } else if (sel.pick) { add(0, 'sel', sel.obj); selIds.add(sel.id); }
  }
  for (const i of V.checked) add(0, 'sel', nodeObj(i));
  if (V.result && V.resultVisible) for (const i of V.result.idxs) add(1, 'result', nodeObj(i));
  if (sel && sel.n && !V.result && app._inspDeps && app._inspDeps.relatedOf) {
    const rel = app._inspDeps.relatedOf(sel);
    for (const i of rel.rooms) add(2, 'room', nodeObj(i));
    for (const i of rel.elems) add(3, 'elem', nodeObj(i));
  }
  // a plant of the land data picked in the view (land.js selectPlant): the plants are instances of the scenery's tree meshes, so the one plant is drawn alone by a stand-in
  if (!out[0].length) add(0, 'sel', plantObj());
  const hv = app.viewport && app.viewport.hovered;
  if (hv && hv.id && !selIds.has(hv.id)) {
    const n = app.nodeByGuid && app.nodeByGuid.get(hv.id), o = n ? app.meshByGuid.get(hv.id) : pickObj(hv.id);
    const free = [1, 2, 3].find(c => !out[c].length);
    if (o && free != null && !out[0].includes(o)) add(free, 'hover', o);
  }
  return { out, roles };
}
// the stand-in of the selected plant: its instance's geometry at its instance matrix, on no layer of its own (the outline passes enable theirs), so the main view never draws it
let plantProxy = null;
function plantObj() {
  const L = app.land, id = L && L.selected ? L.selected() : null; if (!id || !L.instance) return null;
  const inst = L.instance(id), im = inst && app.scene.getObjectByName(inst.mesh); if (!im || !im.isInstancedMesh) return null;
  if (!plantProxy) { plantProxy = new THREE.Mesh(im.geometry, im.material); plantProxy.name = 'outlinePlant'; plantProxy.matrixAutoUpdate = false; plantProxy.frustumCulled = false; plantProxy.castShadow = plantProxy.receiveShadow = false; plantProxy.raycast = () => {}; plantProxy.layers.disableAll(); app.scene.add(plantProxy); }
  plantProxy.geometry = im.geometry; plantProxy.visible = deepVisible(im);
  im.updateMatrixWorld(true); im.getMatrixAt(inst.i, tmp.i); plantProxy.matrix.multiplyMatrices(im.matrixWorld, tmp.i); plantProxy.matrixWorld.copy(plantProxy.matrix); plantProxy.userData.plant = id;
  return plantProxy;
}
function renderablesOf(obj, parts, plain) {
  obj.traverse(m => {
    const els = m.userData && (m.userData.els || (m.userData.el ? [m.userData.el] : null));
    if (els) { for (const el of els) if (el) for (const p of el.parts) parts.add(p); return; }
    if (m.isMesh && m.material && !Array.isArray(m.material) && m.material.visible !== false && m.name !== 'hit' && !m.isSprite) plain.add(m);
  });
}
function deepVisible(o) { for (; o; o = o.parent) if (!o.visible) return false; return true; }
function partVisible(p) { return p.el.vis && !p.el.hidden && deepVisible(p.el.set.root); }

function boxOfPart(p) {
  const b = p.batch, arr = b.pos.array, bb = new THREE.Box3();
  for (let k = p.v0, n = p.v0 + p.vn; k < n; k++) bb.expandByPoint(tmp.v.set(arr[k * 3], arr[k * 3 + 1], arr[k * 3 + 2]));
  return bb;
}
function rebuild(w) {
  // unflag the old plain meshes
  for (let c = 0; c < NCH; c++) { const ch = st.chans[c]; for (const m of ch.flagged) m.layers.disable(LAYER0 + c); ch.flagged = []; }
  let objects = 0; const all = new THREE.Box3(); let any = false;
  for (let c = 0; c < NCH; c++) {
    const ch = st.chans[c], parts = new Set(), plain = new Set();
    ch.role = w.roles[c]; ch.objs = w.out[c]; objects += ch.objs.length;
    for (const o of ch.objs) renderablesOf(o, parts, plain);
    ch.parts = [...parts]; ch.plain = [...plain];
    for (const m of ch.plain) { m.layers.enable(LAYER0 + c); ch.flagged.push(m); }
    // the box of the parts, in the batches' own space (a door swings: the box of a moving part grows by its size)
    for (const p of ch.parts) {
      let pb = partBox.get(p); if (!pb || p.el.dynamic) { pb = boxOfPart(p); partBox.set(p, pb); }
      const mw = p.batch.meshes && p.batch.meshes.opaque.matrixWorld; if (!mw) continue;
      const bb = pb.clone(); if (p.el.dynamic) { const s = Math.max(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z); bb.expandByScalar(s); }
      bb.applyMatrix4(mw); all.union(bb); any = true;
    }
  }
  st.objects = objects; st.box = any ? all : null; st.visSig = '';
}
export function sync() {
  const w = wanted(), key = w.out.map((l, c) => c + ':' + l.map(o => o.id + (o.userData && o.userData.plant ? '=' + o.userData.plant : '')).join(',')).join('|') + '@' + w.roles.join();
  if (key !== st.key) { st.key = key; rebuild(w); }
  const active = st.objects > 0;
  if (active !== sync.was) { sync.was = active; }
}
sync.was = false;

// ---------- targets, materials, geometry ----------
function ensureGpu() {
  if (st.mats) return;
  const mk = (ch, depth) => {
    const c = [0, 0, 0, 0]; c[ch] = 1;
    const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(ch === 3 ? 0 : c[0], ch === 3 ? 0 : c[1], ch === 3 ? 0 : c[2]), opacity: ch === 3 ? 1 : 0, transparent: true, depthTest: depth, depthWrite: false, side: THREE.DoubleSide,
      toneMapped: false, fog: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor });
    if (ch !== 3) m.color.setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace);
    return m;
  };
  st.mats = { A: [0, 1, 2, 3].map(c => mk(c, false)), V: [0, 1, 2, 3].map(c => mk(c, true)) };
  st.depthMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 2, fog: false });
  st.sceneA = new THREE.Scene(); st.sceneV = new THREE.Scene();
  st.sceneA.matrixWorldAutoUpdate = false; st.sceneV.matrixWorldAutoUpdate = false;
  const U = { tA: { value: null }, tV: { value: null }, size: { value: new THREE.Vector2(1, 1) }, S: { value: 1 }, pane: { value: new THREE.Vector4() }, crect: { value: new THREE.Vector4() },
    colr: { value: [0, 1, 2, 3].map(() => new THREE.Vector3()) }, str: { value: new THREE.Vector4() }, uPulse: { value: 1 }, occl: { value: OCCLUDED } };
  st.mat = new THREE.ShaderMaterial({
    uniforms: U, depthTest: false, depthWrite: false, transparent: true, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `
      uniform sampler2D tA, tV; uniform vec2 size; uniform float S, uPulse, occl; uniform vec4 pane, crect, str; uniform vec3 colr[4];
      const float RN[9] = float[](0.4, 0.8, 1.2, 1.7, 2.3, 3.0, 4.0, 5.2, ${RMAX.toFixed(1)});
      const vec2 DIR[8] = vec2[](vec2(1.,0.), vec2(.7071,.7071), vec2(0.,1.), vec2(-.7071,.7071), vec2(-1.,0.), vec2(-.7071,-.7071), vec2(0.,-1.), vec2(.7071,-.7071));
      vec4 tap(sampler2D t, vec2 p){ p = clamp(p, pane.xy + 0.5, pane.zw - 0.5); return texture2D(t, p / size); }
      // distance (css px) from this pixel to the nearest edge of each channel's mask: the crossing of 0.5 along 8 rays, found between the taps
      vec4 edgeDist(sampler2D t, vec2 p, out vec4 a0){
        a0 = tap(t, p); vec4 d = vec4(99.0);
        for (int k = 0; k < 8; k++){
          vec4 prev = a0; float rp = 0.0;
          for (int j = 0; j < 9; j++){
            float r = RN[j] * S; vec4 s = tap(t, p + DIR[k] * r);
            vec4 x = vec4(lessThanEqual((prev - 0.5) * (s - 0.5), vec4(0.0))) * vec4(notEqual(prev, s));
            vec4 rc = rp + (r - rp) * clamp((0.5 - prev) / (s - prev + 1e-5), 0.0, 1.0);
            d = min(d, mix(vec4(99.0), rc, x)); prev = s; rp = r;
          }
        }
        return d / S;
      }
      vec4 lineOf(vec4 d, vec4 a0){
        vec4 inside = step(0.5, a0);
        vec4 core = 1.0 - smoothstep(vec4(0.5), vec4(1.5), d);
        vec4 reach = mix(vec4(${GLOW.toFixed(1)}), vec4(3.2), inside);
        vec4 glow = pow(clamp(1.0 - d / reach, 0.0, 1.0), vec4(2.2)) * mix(vec4(0.62), vec4(0.34), inside);
        return max(core, glow);
      }
      void main(){
        vec2 p = gl_FragCoord.xy;
        if (p.x < crect.x || p.y < crect.y || p.x >= crect.z || p.y >= crect.w) discard;
        vec4 aA; vec4 dA = edgeDist(tA, p, aA);
        vec4 lA = lineOf(dA, aA);
        // is the part of the silhouette here seen (mask V has something within 2 px) or hidden behind something
        vec4 vis = tap(tV, p);
        for (int k = 0; k < 8; k++) vis = max(vis, tap(tV, p + DIR[k] * 2.0 * S));
        vis = smoothstep(vec4(0.3), vec4(0.9), vis);
        // hidden behind something: the same line, continuous and dimmer (a dash pattern read as a rope at 1x)
        vec4 s = lA * mix(vec4(occl * 0.55), vec4(1.0), vis) * str * uPulse;
        float a = max(max(s.x, s.y), max(s.z, s.w));
        if (a < 0.004) discard;
        vec3 c = colr[0] * s.x + colr[1] * s.y + colr[2] * s.z + colr[3] * s.w;
        c /= max(s.x + s.y + s.z + s.w, 1e-4);
        float hot = max(max(lA.x, lA.y), max(lA.z, lA.w)); c = mix(c, vec3(1.0), 0.28 * smoothstep(0.6, 1.0, hot) * a);
        vec4 o = linearToOutputTexel(vec4(c, 1.0));
        gl_FragColor = vec4(o.rgb * a * 1.15, a * 0.9);
      }`,
  });
  st.quad = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3)), st.mat);
  st.quad.frustumCulled = false; st.quadScene = new THREE.Scene(); st.quadScene.add(st.quad); st.quadCam = new THREE.Camera();
}
function ensureTargets(R) {
  R.getDrawingBufferSize(tmp.size); const w = tmp.size.x, h = tmp.size.y;
  const samples = app.getQuality && app.getQuality() === 'low' ? 0 : 4;
  if (st.rtA && st.rtA.width === w && st.rtA.height === h && st.rtA.samples === samples) return;
  for (const k of ['rtA', 'rtV']) if (st[k]) st[k].dispose();
  const o = { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, samples };
  st.rtA = new THREE.WebGLRenderTarget(w, h, { ...o, depthBuffer: false });
  st.rtV = new THREE.WebGLRenderTarget(w, h, { ...o, depthBuffer: true });
}
// the index buffers of one channel: the visible parts, by batch, over the batch's own position buffer
function updateEntries(c) {
  const ch = st.chans[c], by = new Map();
  for (const p of ch.parts) if (partVisible(p)) { let l = by.get(p.batch); if (!l) by.set(p.batch, l = []); l.push(p); }
  for (const e of ch.entries.values()) e.n = 0;
  for (const [b, list] of by) {
    if (!b.meshes) continue;
    let need = 0; for (const p of list) need += p.in;
    let e = ch.entries.get(b);
    if (!e || e.cap < need) {
      if (e) dispose(e);
      const cap = Math.max(256, 1 << Math.ceil(Math.log2(Math.max(1, need))));
      const geo = new THREE.BufferGeometry(); geo.setAttribute('position', b.pos); geo.setIndex(new THREE.BufferAttribute(new Uint32Array(cap), 1)); geo.index.setUsage(THREE.DynamicDrawUsage);
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(6, 5, 2), 1e4);
      const mk = mat => { const m = new THREE.Mesh(geo, mat); m.frustumCulled = false; m.matrixAutoUpdate = false; m.matrixWorldAutoUpdate = false; return m; };
      e = { b, geo, cap, n: 0, mA: mk(st.mats.A[c]), mV: mk(st.mats.V[c]) }; ch.entries.set(b, e); st.sceneA.add(e.mA); st.sceneV.add(e.mV);
      e.mV.renderOrder = 10;
    }
    const arr = e.geo.index.array; let o = 0;
    for (const p of list) { arr.set(b.src.subarray(p.i0, p.i0 + p.in), o); o += p.in; }
    e.n = need; e.geo.setDrawRange(0, need); e.geo.index.needsUpdate = true;
  }
  for (const [b, e] of [...ch.entries]) if (!e.n && !app.batchSetList.has(b.set)) { dispose(e); ch.entries.delete(b); }
}
function dispose(e) { e.mA.removeFromParent(); e.mV.removeFromParent(); e.geo.deleteAttribute('position'); e.geo.dispose(); }
function updateOccluders() {
  const seen = new Set();
  for (const set of app.batchSetList || []) for (const b of set.batches.values()) {
    if (!b.meshes) continue; seen.add(b);
    if (b.mats.opaque.depthTest === false) continue;
    let m = st.occ.get(b);
    if (!m || m.geometry !== b.meshes.opaque.geometry) { if (m) m.removeFromParent(); m = new THREE.Mesh(b.meshes.opaque.geometry, st.depthMat); m.frustumCulled = false; m.matrixAutoUpdate = false; m.matrixWorldAutoUpdate = false; m.renderOrder = -1; st.occ.set(b, m); st.sceneV.add(m); }
    m.visible = b.meshes.opaque.visible && deepVisible(b.meshes.opaque);
    m.matrixWorld.copy(b.meshes.opaque.matrixWorld);
  }
  for (const [b, m] of [...st.occ]) if (!seen.has(b)) { m.removeFromParent(); st.occ.delete(b); }
}

// ---------- the pane's screen rectangle of the highlighted things ----------
function screenRect(cam, dev, S, pr) {   // device px {x0,y0,x1,y1} in the canvas, or null: nothing of it in the pane
  const boxes = [];
  if (st.box) boxes.push(st.box);
  for (const ch of st.chans) if (ch.plain.length) { const b = new THREE.Box3(); for (const m of ch.plain) if (m.visible) b.expandByObject(m); if (!b.isEmpty()) boxes.push(b.expandByScalar(0.02)); }
  if (!boxes.length) return null;
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, near = false;
  cam.updateMatrixWorld();
  for (const B of boxes) for (let i = 0; i < 8; i++) {
    tmp.v.set(i & 1 ? B.max.x : B.min.x, i & 2 ? B.max.y : B.min.y, i & 4 ? B.max.z : B.min.z);
    const z = tmp.v.clone().applyMatrix4(cam.matrixWorldInverse).z;
    if (cam.isPerspectiveCamera && z > -cam.near * 1.5) { near = true; continue; }
    tmp.v.project(cam);
    const px = dev.x + (tmp.v.x * 0.5 + 0.5) * dev.w, py = dev.y + (tmp.v.y * 0.5 + 0.5) * dev.h;
    x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
  }
  if (near || x0 > x1) return { x0: dev.x, y0: dev.y, x1: dev.x + dev.w, y1: dev.y + dev.h };   // a corner behind the camera: the whole pane
  const pad = (GLOW + 1) * S;
  x0 = Math.max(dev.x, Math.floor(x0 - pad)); y0 = Math.max(dev.y, Math.floor(y0 - pad)); x1 = Math.min(dev.x + dev.w, Math.ceil(x1 + pad)); y1 = Math.min(dev.y + dev.h, Math.ceil(y1 + pad));
  void pr;
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

// ---------- the hook: after a pane has been drawn ----------
export function post(cam, rect) {
  if (mode !== 'outline' || st.objects === 0) return;
  const R = app.renderer; if (!R) return;
  const t0 = performance.now();
  const pr = R.getPixelRatio();
  const dev = { x: Math.floor(rect.x * pr), y: Math.floor(rect.y * pr), w: Math.floor(rect.w * pr), h: Math.floor(rect.h * pr) };
  const S = pr;
  const sr = screenRect(cam, dev, S, pr); if (!sr) { st.ms = performance.now() - t0; return; }
  ensureGpu(); ensureTargets(R);
  for (let c = 0; c < NCH; c++) updateEntries(c);
  updateOccluders();
  const used = st.chans.map(ch => !!ch.role);
  const rm = Math.ceil((RMAX + 1) * S);
  const M = { x0: Math.max(dev.x, sr.x0 - rm), y0: Math.max(dev.y, sr.y0 - rm), x1: Math.min(dev.x + dev.w, sr.x1 + rm), y1: Math.min(dev.y + dev.h, sr.y1 + rm) };
  // what is saved and put back
  const prev = { rt: R.getRenderTarget(), auto: R.autoClear, cc: R.getClearColor(tmp.c).clone(), ca: R.getClearAlpha(), sh: R.shadowMap.enabled, om: app.scene.overrideMaterial, bg: app.scene.background, fog: app.scene.fog,
    lm: cam.layers.mask, info: { ...R.info.render }, ar: R.info.autoReset, xr: R.xr.enabled };
  R.info.autoReset = false; R.info.render.calls = 0; R.info.render.triangles = 0; R.autoClear = false; R.shadowMap.enabled = false; R.xr.enabled = false;
  app.scene.background = null; app.scene.fog = null;
  const planes = app.clipPlanes || null;
  for (const m of [...st.mats.A, ...st.mats.V, st.depthMat]) m.clippingPlanes = planes;
  try {
    R.setClearColor(0x000000, 0);
    for (const which of ['A', 'V']) {
      const rt = which === 'A' ? st.rtA : st.rtV, scene = which === 'A' ? st.sceneA : st.sceneV;
      rt.viewport.set(dev.x, dev.y, dev.w, dev.h); rt.scissor.set(M.x0, M.y0, M.x1 - M.x0, M.y1 - M.y0); rt.scissorTest = true;
      R.setRenderTarget(rt); R.clear(true, which === 'V', false);
      for (let c = 0; c < NCH; c++) for (const e of st.chans[c].entries.values()) { e.mA.visible = which === 'A' && e.n > 0; e.mV.visible = which === 'V' && e.n > 0; if (e.n) (which === 'A' ? e.mA : e.mV).matrixWorld.copy(e.b.meshes.opaque.matrixWorld); }
      R.render(scene, cam);
      for (let c = 0; c < NCH; c++) {
        const ch = st.chans[c]; if (!ch.plain.length) continue;
        app.scene.overrideMaterial = (which === 'A' ? st.mats.A : st.mats.V)[c]; cam.layers.mask = 1 << (LAYER0 + c);
        R.render(app.scene, cam);
      }
      app.scene.overrideMaterial = prev.om; cam.layers.mask = prev.lm;
    }
    // the composite, over the pane
    R.setRenderTarget(null);
    const U = st.mat.uniforms;
    U.tA.value = st.rtA.texture; U.tV.value = st.rtV.texture; U.size.value.set(st.rtA.width, st.rtA.height); U.S.value = S;
    U.pane.value.set(dev.x, dev.y, dev.x + dev.w, dev.y + dev.h); U.crect.value.set(sr.x0, sr.y0, sr.x1, sr.y1);
    const str = U.str.value; str.set(0, 0, 0, 0);
    for (let c = 0; c < NCH; c++) { if (!used[c]) continue; const role = st.chans[c].role; U.colr.value[c].set(...tmp.col.set(COLOURS[role]).toArray()); str.setComponent(c, STRENGTH[role]); }
    U.uPulse.value = pulseK();
    R.render(st.quadScene, st.quadCam);
  } finally {
    R.setRenderTarget(prev.rt); R.autoClear = prev.auto; R.setClearColor(prev.cc, prev.ca); R.shadowMap.enabled = prev.sh; R.xr.enabled = prev.xr;
    app.scene.overrideMaterial = prev.om; app.scene.background = prev.bg; app.scene.fog = prev.fog; cam.layers.mask = prev.lm;
    st.drawCalls = R.info.render.calls; Object.assign(R.info.render, prev.info); R.info.autoReset = prev.ar;
  }
  st.renders++; st.ms = performance.now() - t0;
}

// ---------- pulse (opt in) ----------
function pulseK() { return pulse ? 0.82 + 0.18 * Math.sin(performance.now() / 380) : 1; }
function pulseOn() {
  const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const anim = !app.scenery || !app.scenery.get || !!app.scenery.get().animate;
  if (!pulse || reduced || !anim) { if (st.pulseOff) { st.pulseOff(); st.pulseOff = null; } return; }
  if (!st.pulseOff && app.addTicker) st.pulseOff = app.addTicker(() => { if (!pulse || st.objects === 0) { st.pulseOff = null; return false; } return true; }, { fps: 20 });
}

// ---------- the legend: rings instead of dots in outline mode ----------
function legend() {
  document.querySelectorAll('#legend .dot').forEach(d => {
    if (!d.dataset.c) d.dataset.c = d.style.background;
    if (mode === 'outline') { d.style.background = 'transparent'; d.style.boxShadow = `inset 0 0 0 2px ${d.dataset.c}, 0 0 4px ${d.dataset.c}`; }
    else { d.style.background = d.dataset.c; d.style.boxShadow = ''; }
  });
  if (document.body) document.body.dataset.highlight = mode;
}

// ---------- API ----------
export function set(o = {}) {
  if (o.mode != null) {
    if (o.mode !== 'outline' && o.mode !== 'fill') throw new Error('Highlight must be outline or fill.');
    if (o.mode !== mode) {
      mode = o.mode; try { localStorage.setItem(KEY, mode); } catch { /* private window */ }
      st.key = ''; legend();
      if (app.restyle) app.restyle();
      app.emit('highlight', { mode });
    }
  }
  if (o.pulse != null) { pulse = !!o.pulse; pulseOn(); }
  sync(); app.requestRender && app.requestRender();
  return get();
}
export const get = () => ({ mode, pulse });
export const on = () => mode === 'outline';
export function info() {
  return { active: mode === 'outline' && st.objects > 0, mode, objects: st.objects, ms: +st.ms.toFixed(2), renders: st.renders, drawCalls: st.drawCalls,
    targets: st.rtA ? 2 : 0, channels: st.chans.map(c => ({ role: c.role, objects: c.objs.length, parts: c.parts.length, plain: c.plain.length })), samples: st.rtA ? st.rtA.samples : 0 };
}

app.outline = { set, get, on, info, sync, post };
app.on('hover', () => { if (mode === 'outline') { sync(); app.requestRender && app.requestRender(); } });
app.on('select', () => sync());
app.on('land', e => { if (e && (e.what === 'select' || e.what === 'years')) { sync(); app.requestRender && app.requestRender(); } });   // a plant picked (or grown: its stand-in follows the instance)
app.on('ready', () => { legend(); sync(); });
if (document.readyState !== 'loading') legend(); else document.addEventListener('DOMContentLoaded', legend);
