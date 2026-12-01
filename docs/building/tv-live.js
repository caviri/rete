// The television shows a picture (the set of the 2026-11-30 data, `tv-set`): when its state is `on` AND the supply logic powers it, its screen is a 320 x 180 canvas texture
// with a programme drawn by this module. Loaded by things-live.js (initTv), so nothing here runs before the services layer exists.
//
// Channels (the remote: "Next channel" / "Previous channel" in the context menu and the inspector, app.tv.next(), prev(), setChannel(n | id)):
//   1  Rete Aerial   satellite    the house seen from outside, turning slowly: 12 small pictures (256 x 144) that the page makes in the BACKGROUND while the set is on (see "the fly-around"
//                                 below; the channel starts with the first one and fills in, "Receiving… n of 12"); a drawn plan of the rooms until there is one, or when rendering fails
//   2  Rete Weather  terrestrial  today's minimum and maximum, the weather now and the wind, from the page's weather graph (app.weather), labelled so
//   3  Rete Test     satellite    a test card with the rete mark
//   4  House monitor input        the page's own models: solar now, battery, three room temperatures (SIMULATED); it needs no antenna (like an HDMI source)
// Every channel has a logo and number at the top left, the page's clock at the bottom right.
// Switching on: the set's boot card (logo, "Tuning…", a progress bar, the channels found) is drawn in the call that switches it on and lasts 1.2 s; nothing else is waited for. The channels
// read what the page has ALREADY computed and never ask a model to run: the house monitor shows the last values of the 'energy' event and, once a 'thermal' run has published, the room
// temperatures ("—" until then), and redraws when those events come.
//
// Reception (reception()): the set is fed by the antenna outlet(s) among its parents in the data (tv-out-wohnen-1) and by a power socket. The supply logic of systems.js
// says whether each is live: a cut outlet (the multiswitch unplugged, the dish misaligned, a breaker tripped upstream of it...) is "no signal", with the reason the logic gives;
// a dead socket means the set is not powered (dark screen). With the path live:
//   satellite    margin = the data's nominal link margin (services.tv.linkBudget.satellite: 10.4 dB; 7 dB assumed for older data) - rain fade (k R^alpha x slant path x reduction factor of
//                linkBudget.rainFade: 0.0188 R^1.217 dB/km x 5.35 km x 0.65, + the wet dish 2 dB) - 3 dB when it snows (snow on the dish); R = rain rate of app.weather.now(). The picture is lost below 0 dB.
//                A cut coax box (tv-coax-box, state `cut`, scenario tv-coax-cut) cuts the multiswitch and every outlet by the supply logic: "No signal" with the reason.
//   terrestrial  a fixed assumed 62 dBuV at the outlet: weather does not touch it (app.signals models no TV band, the antenna is outdoors on the mast)
//   quality = margin / 5.5 limited to 0..1: >= 0.85 clean, >= 0.5 now and then a block or a freeze, >= 0.08 heavy blocking and freezes, below that "No signal".
//   The "House monitor" input is always quality 1.
// "Signal info" (context menu, inspector, app.tv.signalInfo(bool)) draws the numbers and a quality bar over the picture.
// Cost: while the set is on, powered, in view within 14 m and the page animates (scenery animate), a ticker at 10 fps draws the canvas (about 0.3 ms; the test card and the monitor
// redraw only their moving band, a weather card that did not change is not drawn and needs no ticker) and asks the 3D view to redraw; off, in standby, unpowered, out of view or with animation off nothing ticks and the last frame stays. The screen is an unlit plane (a picture does not light the
// room: no light source is added; at night the screen is the bright thing in the room).
// app.tv = { info() (also gen: the background pictures), setChannel(x), next(), prev(), signalInfo(b?), canvas(), channels(), actions(id), bake() = the pictures so far }; readings.js gets a provider for `tv-set`.
import * as THREE from 'three';
import { app } from './app.js';
import { t, fmtNum } from './i18n.js';

const W = 320, H = 180, FPS = 10, NEAR_M = 14, BOOT_MS = 1200;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// The link budget is the data's (services.tv.linkBudget, 2026-12-01): nominal margin 10.4 dB, rain fade k R^alpha x slant path x reduction factor, a wet or snowy dish, the outlet levels. These are the older page's
// assumed numbers, used only when the data has no link budget (2026-11-30).
const LB0 = { margin: 7, k: 0.0239, alpha: 1.18, path: 6, factor: 1, wet: 0.8, snow: 4, satDbuv: 68, dttDbuv: 62 };
const Q_SPAN = 5.5, Q_NONE = 0.08;
const budget = () => {
  const b = app.systems && app.systems.services && app.systems.services.tv && app.systems.services.tv.linkBudget; if (!b || !b.satellite) return { ...LB0, fromData: false };
  const rf = b.rainFade || {}, wet = rf.wetDishOrSnowDb ?? 2, rc = b.recomputed && b.recomputed.after;   // 2026-12-03: the coax runs in conduits (22.4 m of satellite cable, 22.2 m of terrestrial): `recomputed.after` is the budget for the cable as laid (the C/N margin does not depend on it)
  return { margin: b.satellite.nominalLinkMarginDb ?? LB0.margin, k: rf.k ?? LB0.k, alpha: rf.alpha ?? LB0.alpha, path: rf.slantPathKm ?? LB0.path, factor: rf.pathReductionFactor ?? 1, wet, snow: Math.min(3, wet * 1.5), satDbuv: (rc && rc.satelliteOutletLevelDbuv) ?? b.satelliteOutletLevelDbuv ?? LB0.satDbuv, dttDbuv: (rc && rc.terrestrialOutletLevelDbuv) ?? (b.terrestrial && b.terrestrial.outletLevelDbuv) ?? LB0.dttDbuv, satCableLossDb: rc ? rc.satelliteLossDb : null, dttCableLossDb: rc ? rc.terrestrialLossDb : null, recomputed: !!rc, fromData: true };
};
const CHANNELS = [
  { num: 1, id: 'aerial', kind: 'sat', name: 'Rete Aerial' },
  { num: 2, id: 'weather', kind: 'dtt', name: 'Rete Weather' },
  { num: 3, id: 'test', kind: 'sat', name: 'Rete Test' },
  { num: 4, id: 'monitor', kind: 'hdmi', name: 'House monitor' },
];
export const rainFadeDb = r => { const b = budget(); return r > 0 ? b.k * Math.pow(r, b.alpha) * b.path * b.factor : 0; };   // dB, the data's rain model: gamma_R = k R^alpha (dB/km) x slant path x reduction factor

export function initTv(svc, opts = {}) {
  const tv = svc.nodes.find(n => n.d.type === 'tv-set');
  if (!tv || !tv.dyn || !tv.dyn.lamp) return null;
  const animOk = opts.animOk || (() => false);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const lamp = tv.dyn.lamp;
  // the screen: a plane just in front of the lamp's front face (+x of the set), the picture's right is the set's +y
  lamp.geometry.computeBoundingBox();
  const bb = lamp.geometry.boundingBox, sw = bb.max.y - bb.min.y, sh = bb.max.z - bb.min.z;
  const pg = new THREE.PlaneGeometry(sw, sh);
  pg.applyMatrix4(new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0)));
  const scr = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ map: tex, toneMapped: false, color: 0xeeeeee }));
  scr.position.set(bb.max.x + 0.0009, (bb.min.y + bb.max.y) / 2, (bb.min.z + bb.max.z) / 2); scr.name = 'tvScreen'; scr.visible = false; scr.renderOrder = 2;
  lamp.add(scr);

  const S = { ch: 0, tuneUntil: 0, frozenUntil: 0, info: false, off: null, draws: 0, bootUntil: 0, bootAt: 0, bootTimer: 0, t0: performance.now(), sig: '', energy: null, thermalRan: false, wxKey: '', wx: null, wxRev: 0, last: '', still: false };
  const live = id => { try { return !!svc.isLive(id); } catch { return true; } };
  const rain = () => { try { const w = app.weather && app.weather.active && app.weather.active() ? app.weather.now() : null; return w ? { r: w.precip > 0 ? w.precip : 0, snow: w.T <= 1, wind: w.wind, T: w.T, cloud: w.cloud } : { r: 0, snow: false }; } catch { return { r: 0, snow: false }; } };

  // ---------- what the supply logic and the weather say ----------
  function power() {
    const ps = svc.parents.get(tv.id) || [], outlets = ps.filter(p => { const o = svc.thingFor(p); return o && o.d.type === 'tv-outlet'; }), others = ps.filter(p => !outlets.includes(p));
    const powered = others.every(live), sig = outlets.length > 0 && outlets.every(live);
    let reason = null;
    if (!sig) { for (const o of outlets) { const w = svc.names.why(o); if (w) { reason = w.text || String(w); break; } } if (!reason) reason = t('No antenna outlet'); }
    return { powered, sig, reason, outlets };
  }
  function reception(ch = CHANNELS[S.ch], p = power()) {
    const R = rain(), base = { kind: ch.kind, rainMmH: +R.r.toFixed(1), snow: !!(R.snow && R.r > 0), powered: p.powered, connected: p.sig, reason: p.reason, level: null, marginDb: null, q: 0 };
    if (ch.kind === 'hdmi') return { ...base, connected: true, q: 1, status: 'good', level: null, reason: null };
    if (!p.sig) return { ...base, q: 0, status: 'none' };
    let margin, level;
    const B = budget();
    if (ch.kind === 'sat') { const fade = R.r > 0 ? (R.snow ? B.snow : rainFadeDb(R.r) + B.wet) : 0; margin = B.margin - fade; level = B.satDbuv - fade; }
    else { margin = 12; level = B.dttDbuv; }
    const q = clamp(margin / Q_SPAN, 0, 1);
    return { ...base, q: +q.toFixed(3), marginDb: +margin.toFixed(1), level: +level.toFixed(1), status: margin <= 0 ? 'none' : q >= 0.85 ? 'good' : q >= 0.5 ? 'marginal' : q >= Q_NONE ? 'blocking' : 'none', budget: B.fromData ? 'data' : 'assumed' };   // the data: the picture is lost when the margin falls below 0 dB
  }
  const onNow = () => app.getState(tv.id) === 'on';
  const showing = () => onNow() && power().powered;

  // ---------- the fly-around, produced in the background ----------
  // Nothing here runs when the set is switched on: kick() only schedules. One slice = at most ONE small render (FW x FH) of the page's scene into a render target of the
  // page's renderer, a readback and a copy into that slot's canvas (about 1 ms of own work besides the render). A slice waits for an idle moment (requestIdleCallback with
  // a timeout, else a timer), is paced (a render that took d ms is followed by at least 8 d ms of the page's own time), is deferred while the camera moves and the page's
  // frames are slower than 20 ms (in first person: until the walker stood still ~0.4 s), and is not run while the tab is hidden (kick() resumes it when the tab is shown
  // again, or on the next render). Frames are kept for the session; when the look of the day changes (month, 3 h of the clock, cloud, rain or snow) the slots are
  // refilled one by one while the old pictures keep playing. Once every slot is fresh nothing is scheduled any more.
  const FW = 256, FH = 144, NF = 12, ORDER = [0, 6, 3, 9, 1, 7, 4, 10, 2, 8, 5, 11], GAP_MIN = 160, ANIM_WAIT_MS = 20000;
  const G = { slots: Array.from({ length: NF }, () => ({ c: null, key: '' })), key: '', rt: null, cam: null, buf: null, im: null, timer: 0, idle: 0, lastCam: new THREE.Matrix4(), moveAt: 0, fails: 0, dead: false, compiled: false, compiling: false, renders: 0, skipped: 0, maxMs: 0, lastMs: 0, firstAt: 0, complete: false, compileMs: 0, warmed: 0, warmTotal: 0, lastWarmMs: 0, wl: null };
  const fresh = () => G.slots.filter(s => s.c && s.key === G.key).length, have = () => G.slots.filter(s => s.c).length;
  const lookKey = () => { try { const g = app.sun.get(), R = rain(); return [String(g.date).slice(5, 7), Math.round(g.time / 3), Math.round((R.cloud || 0) * 4), R.r > 0 ? (R.snow ? 's' : 'r') : 'd'].join('|'); } catch { return 'x'; } };
  const wanted = () => scr.visible && CHANNELS[S.ch].id === 'aerial' && !G.dead && !document.hidden && !!app.renderer && !!app.scene;
  const nextSlot = key => ORDER.find(i => G.slots[i].key !== key || !G.slots[i].c);
  function schedule(ms) {
    if (G.timer || G.idle) return;
    G.timer = setTimeout(() => {
      G.timer = 0;
      if (typeof requestIdleCallback === 'function') G.idle = requestIdleCallback(d => { G.idle = 0; slice(d); }, { timeout: 200 }); else slice(null);
    }, ms);
  }
  function kick() {
    G.key = lookKey();
    if (!wanted()) return;
    if (nextSlot(G.key) === undefined) { G.complete = true; return; }
    G.complete = false; schedule(G.renders ? GAP_MIN : 40);
  }
  const frameMs = () => (app.perf && app.perf.frameMs) || 0;
  function slice(d) {
    if (G.pend) {   // the picture of the slice before: a few microseconds, so it is taken whatever the page is doing
      const r = collect(); if (r === null) { schedule(30); return; }
      if (r === false) { if (++G.fails >= 2) { G.dead = true; again(true); return; } schedule(400); return; }
      else { G.renders++; if (!G.firstAt) G.firstAt = performance.now(); const n = fresh(); if (!S.off && (n === 1 || n === NF || n % 4 === 0)) again(false); if (n >= NF) { G.complete = true; return; } schedule(clamp(G.lastMs * 8, GAP_MIN, 1500)); return; }   // animating: the ticker shows it; otherwise it is drawn at the first, every 4th and the last picture
    }
    if (!wanted()) return;
    const key = G.key = lookKey(), i = nextSlot(key); if (i === undefined) { G.complete = true; return; }
    const now = performance.now(), cam = app.camera;
    const ce = cam.matrixWorld.elements, le = G.lastCam.elements; let dm = 0; for (let k = 0; k < 16; k++) dm = Math.max(dm, Math.abs(ce[k] - le[k]));
    if (dm > 2e-3) { G.lastCam.copy(cam.matrixWorld); G.moveAt = now; }   // moved by more than ~2 mm / 0.1 degree since the last look
    // while the page animates (the scenery's wind, a glide), a picture competes with its frames for the GPU: measured with a software renderer, one 256 x 144 picture of the whole
    // plot held the next frame for 1.3 s. So in the first 20 s after the set is switched on the pictures wait for the page to stop animating; a page that keeps animating gets them after that
    if (app.isAnimating && app.isAnimating() && now - (S.bootAt || 0) < ANIM_WAIT_MS) { G.skipped++; G.animWaits = (G.animWaits || 0) + 1; schedule(400); return; }
    const busy = now - G.moveAt < 400 && frameMs() > 20;   // the user is looking or walking and the page is not fast: wait until the view stands still
    const noTime = d && !d.didTimeout && d.timeRemaining() < 6 && frameMs() > 20 && (!G.waitSince || now - G.waitSince < 300);   // no idle time in sight: wait, but not for ever (a page that animates has none)
    if (busy || noTime) { if (!G.waitSince) G.waitSince = now; G.skipped++; schedule(busy ? 250 : 60); return; }
    G.waitSince = 0;
    if (!G.compiled) { try { ensureRt(); warmStep(); } catch (e) { G.compiled = true; } schedule((G.lastWarmMs = performance.now() - now) < 4 ? 20 : clamp(G.lastWarmMs * 6, 60, 600)); return; }
    const t0 = performance.now(); let ok = false;
    try { ok = renderSlot(i, key); } catch (e) { console.warn('[building] tv: a fly-around picture could not be rendered', e && e.message); }
    const ms = performance.now() - t0; G.lastMs = ms; G.maxMs = Math.max(G.maxMs, ms);
    if (!ok) { if (++G.fails >= 2) { G.dead = true; again(true); return; } schedule(400); return; }
    schedule(30);   // to collect it
  }
  // The programs of the page's materials for a render target are not the ones of the canvas (another output colour space): left to the first render they are built in one go
  // (seconds with a software driver). So they are built here a few at a time, one proxy object per kind of material, with the page's lights and fog, a slice each.
  function warmStep() {
    const R = app.renderer, W = G.wl || (G.wl = { items: [], i: 0 });
    if (!W.built) {
      W.built = true; const seen = new Set();
      // only what the picture can draw: a hidden object (the trench lining, the roots, x-ray looks, layers that are off) is not drawn by the aerial render either, so its program is not built here
      app.scene.traverseVisible(o => {
        const m = o.material; if (!m || !(o.isMesh || o.isLine || o.isPoints) || o.isSkinnedMesh || o.isBatchedMesh || o.isLineLoop) return;
        if ((Array.isArray(m) ? m : [m]).every(x => x.visible === false) || !o.layers.test(G.cam.layers)) return;
        // a material the main view has drawn has its program: the target is flagged like an XR layer, so the picture uses the same one. R.compile cannot know a material's own
        // clipping planes (the section cuts), so warming such a material built a second, unused program (measured: 11 programs, 2.5 s of long tasks, the façade's 1.3 s)
        if ((Array.isArray(m) ? m : [m]).every(x => { const p = R.properties.get(x); return !!(p && p.currentProgram); })) return;
        const ms = Array.isArray(m) ? m : [m], at = o.geometry && o.geometry.attributes || {};
        const key = ms.map(x => [x.type, x.map ? 1 : 0, x.vertexColors ? 1 : 0, x.transparent ? 1 : 0, x.side, x.alphaTest > 0 ? 1 : 0, x.onBeforeCompile && x.onBeforeCompile.toString().length > 30 ? x.uuid : '', x.customProgramCacheKey ? x.customProgramCacheKey() : '', x.normalMap ? 1 : 0, x.envMap ? 1 : 0, x.fog === false ? 0 : 1].join()).join(';') + '|' + [o.type, o.isInstancedMesh ? 1 : 0, at.uv ? 1 : 0, at.color ? 1 : 0, at.normal ? 1 : 0, o.castShadow ? 1 : 0, o.receiveShadow ? 1 : 0].join();
        if (!seen.has(key)) { seen.add(key); W.items.push(o); }
      });
    }
    const t0 = performance.now(), gl = R.getContext(), par = !!R.extensions.get('KHR_parallel_shader_compile'), keep = R.getRenderTarget();
    try {
      R.setRenderTarget(G.rt);
      do {   // one kind of material at a time; without a parallel compiler the driver links on first use, so the link is forced here, not in the first picture
        const o = W.items[W.i++], mini = new THREE.Scene(); mini.fog = app.scene.fog; mini.environment = app.scene.environment; let p;
        if (o.isInstancedMesh) p = new THREE.InstancedMesh(o.geometry, o.material, 1); else if (o.isMesh) p = new THREE.Mesh(o.geometry, o.material);
        else if (o.isLineSegments) p = new THREE.LineSegments(o.geometry, o.material); else if (o.isLine) p = new THREE.Line(o.geometry, o.material); else p = new THREE.Points(o.geometry, o.material);
        p.castShadow = o.castShadow; p.receiveShadow = o.receiveShadow; p.frustumCulled = false; mini.add(p);
        const n0 = R.info.programs ? R.info.programs.length : 0; R.compile(mini, G.cam, app.scene);
        if (!par && R.info.programs) for (let k = n0; k < R.info.programs.length; k++) { const pr = R.info.programs[k]; if (pr && pr.program) gl.getProgramParameter(pr.program, gl.LINK_STATUS); }
      } while (W.i < W.items.length && performance.now() - t0 < 6);
    } finally { R.setRenderTarget(keep); }
    G.warmed = W.i; G.warmTotal = W.items.length; G.compileMs += performance.now() - t0;
    if (W.i >= W.items.length) { G.compiled = true; G.wl = null; }
  }
  function ensureRt() {
    if (G.rt) return;
    const box = (app.houseBox ? app.houseBox.clone() : new THREE.Box3().setFromObject(app.house)); if (box.isEmpty()) throw new Error('no house');
    G.rt = new THREE.WebGLRenderTarget(FW, FH, { samples: 0 }); G.rt.texture.colorSpace = THREE.SRGBColorSpace;
    // flagged like a target of the XR layer: the shaders then write the page's own output (same colour space and tone mapping as the canvas), so they are the programs the page has
    // compiled already, not a second set (seconds of compiling, measured), and the storage stays plain RGBA8, not a second sRGB encoding on top of the shader's
    G.rt.isXRRenderTarget = true;
    G.cam = new THREE.PerspectiveCamera(38, FW / FH, 0.3, 700); G.cam.up.set(0, 0, 1); G.buf = new Uint8Array(FW * FH * 4);
    G.box = box; G.c = box.getCenter(new THREE.Vector3()); G.size = box.getSize(new THREE.Vector3()); G.rad = Math.max(G.size.x, G.size.y) * 0.5 + G.size.length() * 0.7;
    G.cam.layers.mask = app.camera.layers.mask; G.cam.position.set(G.c.x + G.rad, G.c.y, box.max.z + G.size.z * 0.5); G.cam.lookAt(G.c); G.cam.updateMatrixWorld(true);
  }
  // one picture; everything of the renderer it touches is put back (the pattern of photos.js)
  function renderSlot(i, key) {
    ensureRt();
    const R = app.renderer, st = { rt: R.getRenderTarget(), ac: R.autoClear, ar: R.info.autoReset, su: R.shadowMap.autoUpdate, sn: R.shadowMap.needsUpdate, cc: R.getClearColor(new THREE.Color()), ca: R.getClearAlpha(), scr: scr.visible };
    const rl = app.roomLabels && app.roomLabels.visible ? app.roomLabels : null;
    const { c, size, rad, box } = G, a = (i / NF) * Math.PI * 2 + 0.6, cam = G.cam;
    cam.layers.mask = app.camera.layers.mask;
    cam.position.set(c.x + Math.cos(a) * rad, c.y + Math.sin(a) * rad, box.max.z + size.z * 0.5 + rad * 0.12); cam.lookAt(c.x, c.y, c.z - size.z * 0.12); cam.updateMatrixWorld(true);
    try {
      R.autoClear = true; R.info.autoReset = false; R.shadowMap.autoUpdate = false; R.shadowMap.needsUpdate = false; scr.visible = false; if (rl) rl.visible = false;   // the shadow map is the page's current one
      R.setRenderTarget(G.rt); R.render(app.scene, cam);
      const gl = R.getContext();
      if (R.capabilities.isWebGL2 && gl.fenceSync) {   // the pixels come into a buffer and are collected by a later slice: the render is not waited for (a read-back stalls the page until the GPU has finished)
        const pbo = G.pbo || (G.pbo = gl.createBuffer()); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, FW * FH * 4, gl.STREAM_READ);
        gl.readPixels(0, 0, FW, FH, gl.RGBA, gl.UNSIGNED_BYTE, 0); const f = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        G.pend = { i, key, f };
      } else { R.readRenderTargetPixels(G.rt, 0, 0, FW, FH, G.buf); G.pend = { i, key, f: null }; }
    } finally {
      R.setRenderTarget(st.rt); R.autoClear = st.ac; R.info.autoReset = st.ar; R.shadowMap.autoUpdate = st.su; R.shadowMap.needsUpdate = st.sn; R.setClearColor(st.cc, st.ca); scr.visible = st.scr; if (rl) rl.visible = true;
    }
    return true;
  }
  // the picture of an earlier slice: false while the GPU has not finished it
  function collect() {
    const P = G.pend, R = app.renderer, gl = R.getContext();
    if (P.f) {
      const w = gl.clientWaitSync(P.f, 0, 0); if (w === gl.TIMEOUT_EXPIRED) return null;
      if (w !== gl.WAIT_FAILED) { gl.bindBuffer(gl.PIXEL_PACK_BUFFER, G.pbo); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, G.buf); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); }
      gl.deleteSync(P.f); if (w === gl.WAIT_FAILED) { G.pend = null; return false; }
    }
    G.pend = null; const { i, key } = P;
    let s = 0; for (let k = 0; k < G.buf.length; k += 211) s += G.buf[k] + G.buf[k + 1] + G.buf[k + 2];   // an empty picture (no context, a lost one) is no picture
    if (s < 40) return false;
    const slot = G.slots[i]; if (!slot.c) { slot.c = document.createElement('canvas'); slot.c.width = FW; slot.c.height = FH; }
    const d = slot.c.getContext('2d'); if (!G.im) G.im = d.createImageData(FW, FH);
    for (let y = 0; y < FH; y++) G.im.data.set(G.buf.subarray((FH - 1 - y) * FW * 4, (FH - y) * FW * 4), y * FW * 4);
    d.putImageData(G.im, 0, 0); slot.key = key;
    return true;
  }
  const bake = () => G.slots.filter(s => s.c).map(s => s.c);   // the pictures there are so far (kept for the old API; it renders nothing)

  // ---------- drawing ----------
  const pad2 = n => String(n).padStart(2, '0');
  const font = (px, w = 700) => `${w} ${px}px system-ui,Segoe UI,sans-serif`;
  const label = (txt, x, y, px = 11, col = '#fff', align = 'left', w = 700) => { g.font = font(px, w); g.fillStyle = col; g.textAlign = align; g.textBaseline = 'middle'; g.fillText(txt, x, y); };
  const box = (x, y, w, h, col, r = 0) => { g.fillStyle = col; if (r && g.roundRect) { g.beginPath(); g.roundRect(x, y, w, h, r); g.fill(); } else g.fillRect(x, y, w, h); };
  function reteMark(x, y, s, col = '#fff') {   // the mark: a small net of five nodes
    const P = [[0, -1], [0.95, -0.3], [0.6, 0.8], [-0.6, 0.8], [-0.95, -0.3]];
    g.strokeStyle = col; g.lineWidth = Math.max(1, s * 0.09); g.beginPath();
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) if ((j - i) % 4 !== 0 || true) { g.moveTo(x + P[i][0] * s, y + P[i][1] * s); g.lineTo(x + P[j][0] * s, y + P[j][1] * s); }
    g.stroke(); g.fillStyle = col; for (const p of P) { g.beginPath(); g.arc(x + p[0] * s, y + p[1] * s, s * 0.2, 0, 7); g.fill(); }
  }
  const timeStr = () => { try { return app.sun.get().timeStr; } catch { const d = new Date(); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); } };

  function drawAerial(tt) {
    const fr = bake(), n = fresh(), recv = !G.dead && n < NF;   // the pictures there are so far; the others arrive in the background
    if (fr.length) {
      const m = fr.length, p = (tt / 3) % m, i = Math.floor(p), f = p - i, z = 1 + 0.05 * f, z2 = 1.05 - 0.05 * f;
      const put = (img, zz, a) => { g.globalAlpha = a; const w = W * zz, h = H * zz; g.drawImage(img, (W - w) / 2, (H - h) / 2, w, h); };
      put(fr[i], z, 1); if (m > 1) put(fr[(i + 1) % m], z2, clamp((f - 0.7) / 0.3, 0, 1)); g.globalAlpha = 1;
    } else {   // a drawn plan of the rooms, a light sweeping over it
      const grd = g.createLinearGradient(0, 0, 0, H); grd.addColorStop(0, '#16324f'); grd.addColorStop(1, '#0b1624'); g.fillStyle = grd; g.fillRect(0, 0, W, H);
      const rooms = app.roomByGuid ? [...app.roomByGuid.values()].filter(r => r.box) : [], bx = app.houseBox;
      if (bx && rooms.length) {
        const sx = (W - 60) / (bx.max.x - bx.min.x), sy = (H - 60) / (bx.max.y - bx.min.y), s = Math.min(sx, sy), ox = (W - (bx.max.x - bx.min.x) * s) / 2, oy = (H - (bx.max.y - bx.min.y) * s) / 2;
        g.strokeStyle = '#7fe3ff'; g.lineWidth = 1.2; for (const r of rooms) g.strokeRect(ox + (r.box.min.x - bx.min.x) * s, H - oy - (r.box.max.y - bx.min.y) * s, (r.box.max.x - r.box.min.x) * s, (r.box.max.y - r.box.min.y) * s);
      }
      const sx2 = ((tt * 40) % (W + 80)) - 40; const gr = g.createLinearGradient(sx2 - 30, 0, sx2 + 30, 0); gr.addColorStop(0, 'rgba(127,227,255,0)'); gr.addColorStop(0.5, 'rgba(127,227,255,.25)'); gr.addColorStop(1, 'rgba(127,227,255,0)'); g.fillStyle = gr; g.fillRect(sx2 - 30, 0, 60, H);
    }
    box(0, H - 28, W, 28, 'rgba(0,0,0,.55)');
    if (recv) { label(t('Receiving… {n} of {m}', { n, m: NF }), 10, H - 14, 12, '#ffd7a0', 'left', 600); box(168, H - 17, 90, 6, '#1a2b3f', 3); box(168, H - 17, 90 * n / NF, 6, '#7fe3ff', 3); }
    else label(t('FZK-Haus from above, a slow turn'), 10, H - 14, 12, '#fff', 'left', 600);
  }
  // the boot card of the set: the logo, "Tuning…" with a progress bar and the channels found one after the other
  function drawBoot(now) {
    const k = clamp((now - S.bootAt) / Math.max(1, S.bootUntil - S.bootAt), 0, 1);
    const grd = g.createLinearGradient(0, 0, 0, H); grd.addColorStop(0, '#0d1a2b'); grd.addColorStop(1, '#05080e'); g.fillStyle = grd; g.fillRect(0, 0, W, H);
    reteMark(W / 2, 52, 24, '#7fe3ff'); label('rete', W / 2, 92, 22, '#fff', 'center', 800);
    label(t('Tuning…'), W / 2, 116, 12, '#9fb3c8', 'center', 600);
    box(W / 2 - 80, 128, 160, 7, '#1a2b3f', 3); box(W / 2 - 80, 128, 160 * k, 7, '#7fe3ff', 3);
    CHANNELS.forEach((c, i) => { const ok = k > (i + 1) / (CHANNELS.length + 1); label((ok ? '✓ ' : '· ') + c.num, 22 + i * 28, H - 16, 10, ok ? '#7fe3ff' : '#4a5d73', 'left', 700); });
  }
  function wIcon(x, y, s, w) {   // sun, cloud, rain, snow
    const sun = (cx, cy, r) => { g.fillStyle = '#ffd54a'; g.beginPath(); g.arc(cx, cy, r, 0, 7); g.fill(); g.strokeStyle = '#ffd54a'; g.lineWidth = 2; for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; g.beginPath(); g.moveTo(cx + Math.cos(a) * r * 1.35, cy + Math.sin(a) * r * 1.35); g.lineTo(cx + Math.cos(a) * r * 1.75, cy + Math.sin(a) * r * 1.75); g.stroke(); } };
    const cloud = (cx, cy, r, col) => { g.fillStyle = col; g.beginPath(); g.arc(cx - r * 0.7, cy + r * 0.2, r * 0.6, 0, 7); g.arc(cx, cy - r * 0.2, r * 0.8, 0, 7); g.arc(cx + r * 0.8, cy + r * 0.25, r * 0.55, 0, 7); g.fill(); g.fillRect(cx - r * 0.7, cy + r * 0.2, r * 1.5, r * 0.6); };
    if (!w) return;
    if (w.precip > 0) { cloud(x, y - s * 0.15, s * 0.7, '#9fb0c4'); g.strokeStyle = w.T <= 1 ? '#fff' : '#6fb7ff'; g.lineWidth = 2.2; for (let k = -1; k <= 1; k++) { g.beginPath(); g.moveTo(x + k * s * 0.4, y + s * 0.7); g.lineTo(x + k * s * 0.4 - 4, y + s * 1.1); g.stroke(); } }
    else if (w.cloud > 0.6) cloud(x, y, s * 0.8, '#c8d3e0');
    else if (w.cloud > 0.25) { sun(x - s * 0.3, y - s * 0.25, s * 0.45); cloud(x + s * 0.2, y + s * 0.2, s * 0.65, '#dfe7f0'); }
    else sun(x, y, s * 0.6);
  }
  function drawWeather() {
    const grd = g.createLinearGradient(0, 0, W, H); grd.addColorStop(0, '#103a6b'); grd.addColorStop(1, '#0a1f3a'); g.fillStyle = grd; g.fillRect(0, 0, W, H);
    let w = null, day = null;
    try {
      if (app.weather && app.weather.active && app.weather.active()) {
        w = app.weather.now(); const gd = app.sun.get(), k = gd.date + '|' + S.wxRev;   // the day's curve is the weather graph's own, 9 samples, kept until the weather or the date changes
        if (S.wxKey !== k) { S.wx = app.weather.day(gd.date, { stepMinutes: 180 }); S.wxKey = k; }
        day = S.wx;
      }
    } catch { /* none */ }
    label(t('Weather forecast'), 14, 46, 15, '#cfe6ff', 'left', 700);
    if (!w) { label(t('No weather source is active'), 14, 96, 13, '#ffd7a0'); }
    else {
      const ts = day && day.length ? day.map(d => d.T) : [w.T], lo = Math.min(...ts), hi = Math.max(...ts), n = v => fmtNum(v, { maximumFractionDigits: 0 });
      wIcon(70, 98, 30, w);
      label(n(w.T) + ' °C', 128, 84, 34, '#fff', 'left', 800);
      label(t('today {lo} to {hi} °C', { lo: n(lo), hi: n(hi) }), 128, 112, 13, '#cfe6ff', 'left', 600);
      label(t('wind {v} m/s', { v: fmtNum(w.wind, { maximumFractionDigits: 1 }) }) + (w.precip > 0 ? ' · ' + t('rain {v} mm/h', { v: fmtNum(w.precip, { maximumFractionDigits: 1 }) }) : ''), 14, 142, 12, '#cfe6ff', 'left', 600);
      if (day && day.length > 2) {   // the day's temperature curve
        const x0 = 200, y0 = 150, wd = 105, ht = 40, mn = lo - 1, mx = hi + 1; g.strokeStyle = '#7fe3ff'; g.lineWidth = 1.6; g.beginPath();
        day.forEach((d, i) => { const x = x0 + (i / (day.length - 1)) * wd, y = y0 - ((d.T - mn) / (mx - mn)) * ht; if (i) g.lineTo(x, y); else g.moveTo(x, y); }); g.stroke();
        try { const h = app.sun.get().time, x = x0 + clamp(h / 24, 0, 1) * wd; g.strokeStyle = 'rgba(255,255,255,.5)'; g.beginPath(); g.moveTo(x, y0 - ht - 4); g.lineTo(x, y0 + 2); g.stroke(); } catch { /* no clock */ }
      }
    }
    box(0, H - 28, W, 28, 'rgba(0,0,0,.45)'); label(t('From the weather graph of this page'), 10, H - 14, 11, '#cfe6ff', 'left', 600);
  }
  function drawTest(tt) {
    box(0, 0, W, H, '#222');
    const bars = ['#c8c8c8', '#c8c800', '#00c8c8', '#00c800', '#c800c8', '#c80000', '#0000c8'], bw = W / 7;
    bars.forEach((c, i) => box(i * bw, 0, bw + 1, H * 0.62, c));
    for (let i = 0; i < 7; i++) box(i * bw, H * 0.62, bw + 1, H * 0.08, ['#0000c8', '#111', '#c800c8', '#111', '#00c8c8', '#111', '#c8c8c8'][i]);
    for (let i = 0; i < 16; i++) box(i * (W / 16), H * 0.70, W / 16 + 1, H * 0.3, `rgb(${i * 17},${i * 17},${i * 17})`);
    box(W / 2 - 52, H * 0.18, 104, 62, 'rgba(10,18,32,.86)', 8); reteMark(W / 2 - 22, H * 0.18 + 31, 18, '#7fe3ff'); label('rete', W / 2 + 22, H * 0.18 + 24, 17, '#fff', 'left', 800); label(t('Test card'), W / 2 + 22, H * 0.18 + 42, 10, '#9fb3c8', 'left', 600);
    const x = (Math.sin(tt * 1.1) * 0.5 + 0.5) * (W - 20) + 10; g.fillStyle = '#fff'; g.beginPath(); g.arc(x, H * 0.62 + 8, 4, 0, 7); g.fill();
  }
  const rowsOf = () => {
    const out = [], SV = app.statevars; if (!SV || !app.roomByGuid || !S.thermalRan) return out;   // only once the page's thermal model has published values: this set never starts a run
    for (const r of app.roomByGuid.values()) { if (out.length >= 3) break; try { const v = SV.getValue('room-air-temperature', r.guid); if (typeof v === 'number' && Number.isFinite(v)) out.push({ name: r.label, v }); } catch { /* none */ } }
    return out;
  };
  function drawMonitor(tt) {
    box(0, 0, W, H, '#0a1420');
    const e = S.energy;   // the last values the page's energy model published (the 'energy' event); the model is never run from here: "—" until it has
    label(t('House status'), 14, 44, 15, '#7fe3ff'); label(t('simulated'), W - 14, 44, 11, '#ffd7a0', 'right', 600);
    const nW = v => fmtNum(Math.round(v)) + ' W';
    const bar = (y, name, txt, k, col) => { label(name, 14, y, 11, '#9fb3c8', 'left', 600); box(104, y - 5, 130, 10, '#1a2b3f', 4); box(104, y - 5, 130 * clamp(k, 0, 1), 10, col, 4); label(txt, 242, y, 12, '#fff', 'left', 700); };
    const ok = v => typeof v === 'number' && Number.isFinite(v);
    bar(66, t('Solar now'), e && ok(e.pvW) ? nW(e.pvW) : '—', e && ok(e.pvW) ? e.pvW / 6000 : 0, '#ffd54a'); bar(86, t('Battery'), e && ok(e.socPct) ? fmtNum(Math.round(e.socPct)) + ' %' : '—', e && ok(e.socPct) ? e.socPct / 100 : 0, '#4cd48a'); bar(106, t('House load'), e && ok(e.loadW) ? nW(e.loadW) : '—', e && ok(e.loadW) ? e.loadW / 4000 : 0, '#6fb7ff');
    const rs = rowsOf(); if (!rs.length) label(t('Room temperatures') + ': —', 14, 130, 11, '#cfe6ff', 'left', 600); rs.forEach((r, i) => label(`${r.name}: ${fmtNum(r.v, { maximumFractionDigits: 1 })} °C`, 14 + (i % 2) * 150, 130 + Math.floor(i / 2) * 14, 11, '#cfe6ff', 'left', 600));
    const msg = '   ' + t('Simulated values of this page, not a live feed') + '   ·   ' + t('Rete House monitor') + '   ·   '; g.font = font(11, 600); const mw = g.measureText(msg).width, off = (tt * 30) % mw;
    box(0, H - 26, W, 26, 'rgba(0,0,0,.5)'); g.save(); g.beginPath(); g.rect(0, H - 26, W, 26); g.clip(); label(msg + msg, -off, H - 13, 11, '#9fb3c8', 'left', 600); g.restore();
  }
  // faint snow, cheap: every 4th pixel on the dark ground, in an image kept for it (no read-back of the canvas, which costs a GPU round trip on an accelerated canvas)
  let snowIm = null;
  function drawNoSignal(rec, tt) {
    if (!snowIm) { snowIm = g.createImageData(W, H); const d0 = snowIm.data; for (let i = 0; i < d0.length; i += 4) { d0[i] = 5; d0[i + 1] = 7; d0[i + 2] = 12; d0[i + 3] = 255; } }
    const d = snowIm.data, seed = Math.floor(tt * 8);
    for (let i = 0; i < d.length; i += 16) { const v = ((Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453) % 1 + 1) % 1 * 40; d[i] = d[i + 1] = d[i + 2] = v; }
    g.putImageData(snowIm, 0, 0);
    label(t('No signal'), W / 2, H / 2 - 10, 30, '#fff', 'center', 800);
    label(rec.powered && rec.reason ? rec.reason : t('The picture is back when the aerial signal is'), W / 2, H / 2 + 22, 11, '#9fb3c8', 'center', 600);
  }
  const PROG = { aerial: drawAerial, weather: drawWeather, test: drawTest, monitor: drawMonitor };

  // digital artefacts of a marginal signal: blocks of the wrong picture, tinted blocks, and freezes of the whole frame
  function artefacts(q, tt) {
    if (q >= 0.85) return;
    const bad = (0.85 - q) / 0.85, n = Math.round(Math.pow(bad, 1.3) * 30), BS = [16, 24, 32];
    for (let i = 0; i < n; i++) {
      const s = BS[(Math.random() * 3) | 0], x = Math.floor(Math.random() * (W / s)) * s, y = Math.floor(Math.random() * (H / s)) * s;
      if (Math.random() < 0.6) g.drawImage(cv, clamp(x + (Math.random() - 0.5) * 80, 0, W - s), clamp(y + (Math.random() - 0.5) * 50, 0, H - s), s, s, x, y, s, s);
      else { g.fillStyle = `hsla(${Math.random() < 0.5 ? 120 : 300},50%,45%,.55)`; g.fillRect(x, y, s, s); }
    }
    if (q < 0.4) { const y = Math.floor(Math.random() * H), h = 4 + ((Math.random() * 14) | 0); g.drawImage(cv, 0, y, W, 2, 0, y, W, h); }   // a smeared band
  }
  function chrome(ch, rec) {
    box(8, 8, 76, 20, 'rgba(0,0,0,.55)', 5); g.fillStyle = '#7fe3ff'; g.fillRect(8, 8, 3, 20); label(String(ch.num), 18, 18, 13, '#fff', 'left', 800); label(t(ch.name).slice(0, 14), 34, 18, 10, '#cfe6ff', 'left', 700);
    label(timeStr(), W - 10, H - 12, 11, '#fff', 'right', 700);
    if (ch.kind === 'hdmi') label('HDMI', W - 10, 18, 10, '#9fb3c8', 'right', 700);
    else if (rec.status === 'marginal' || rec.status === 'blocking') label(t('weak signal'), W - 10, 18, 10, '#ffb86b', 'right', 700);
  }
  function infoPanel(ch, rec) {
    box(10, 36, 190, 70, 'rgba(0,0,0,.72)', 6);
    label(t('Signal') + ' · ' + t(ch.name), 18, 48, 10, '#7fe3ff'); 
    box(18, 58, 120, 9, '#1a2b3f', 3); box(18, 58, 120 * rec.q, 9, rec.q >= 0.85 ? '#4cd48a' : rec.q >= 0.5 ? '#ffd54a' : rec.q >= Q_NONE ? '#ff8a3a' : '#ff5a5a', 3);
    label(Math.round(rec.q * 100) + ' %', 146, 63, 11, '#fff', 'left');
    const lines = rec.kind === 'hdmi' ? [t('HDMI input, no aerial needed')] : !rec.connected ? [t('no signal at the outlet'), (rec.reason || '').slice(0, 44)] : [(rec.kind === 'sat' ? t('satellite Astra 19.2 E') : t('terrestrial DVB-T2')), `${rec.level} dBµV · ${t('margin')} ${rec.marginDb} dB`, rec.rainMmH > 0 ? t('{v} mm/h of {kind}', { v: rec.rainMmH, kind: rec.snow ? t('snow') : t('rain') }) : t('dry')];
    lines.forEach((l, i) => label(l, 18, 78 + i * 12, 10, '#cfe6ff', 'left', 600));
  }

  let lastRec = null;
  function draw(now, force) {
    const ch = CHANNELS[S.ch], p = power(), rec = reception(ch, p); lastRec = rec;
    if (!force && S.frozenUntil > now) return false;
    const tt = (now - S.t0) / 1000;
    if (now < S.bootUntil) { drawBoot(now); S.sig = ''; tex.needsUpdate = true; S.draws++; return true; }   // switched on a moment ago: the set's boot card
    if (now < S.tuneUntil) {   // changing channel: snow for a moment
      const im = g.createImageData(W, H), d = im.data; for (let i = 0; i < d.length; i += 4) { const v = Math.random() * 255; d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; } g.putImageData(im, 0, 0);
      chrome(ch, rec); tex.needsUpdate = true; S.draws++; return true;
    }
    // what the picture is made of, apart from its motion: when it has not changed only the moving band of a test card or the ticker line of the monitor is redrawn
    // (clipped), and a weather card that has not changed is not drawn at all
    const clean = rec.status === 'good', sig = clean ? [ch.id, S.info, S.wxRev, timeStr(), S.energy ? S.energy.pvW | 0 : '-', S.thermalRan, S.energy ? S.energy.socPct | 0 : '-'].join('|') : '';
    const same = !force && clean && sig === S.sig;
    if (same && ch.id === 'weather') return false;
    S.sig = sig;
    const clip = same ? (ch.id === 'test' ? [0, H * 0.62, W, H * 0.08] : ch.id === 'monitor' ? [0, H - 26, W, 26] : null) : null;
    if (clip) { g.save(); g.beginPath(); g.rect(...clip); g.clip(); }
    if (rec.status === 'none') drawNoSignal(rec, tt);
    else {
      PROG[ch.id](tt);
      if (rec.q < 0.85) {
        if (!force && Math.random() < (0.85 - rec.q) * 0.08) { S.frozenUntil = now + 300 + Math.random() * 900 * (1 - rec.q); }   // the picture freezes with its blocks
        artefacts(rec.q, tt);
      }
    }
    chrome(ch, rec); if (S.info) infoPanel(ch, rec);
    if (clip) g.restore();
    tex.needsUpdate = true; S.draws++; return true;
  }
  // a channel whose picture does not move needs no ticker: the weather card (redrawn by the events of the clock, the weather and the models)
  function needsTick(now = performance.now()) { return now < S.bootUntil || CHANNELS[S.ch].id !== 'weather' || reception().status !== 'good'; }

  // ---------- the set's life ----------
  const frustum = new THREE.Frustum(), mtx = new THREE.Matrix4(), pos = new THREE.Vector3();
  function inView() {
    try {
      scr.getWorldPosition(pos); const cam = app.camera; if (pos.distanceTo(cam.position) > NEAR_M) return false;
      cam.updateMatrixWorld(); mtx.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse); frustum.setFromProjectionMatrix(mtx); return frustum.containsPoint(pos);
    } catch { return false; }
  }
  function tick(dt, now) {
    if (!(scr.visible && animOk())) { S.off = null; return false; }
    if (!inView()) { S.off = null; return false; }   // out of view: nothing ticks; the next render checks again
    if (!needsTick(now)) { draw(now, true); S.off = null; return false; }   // a still picture: drawn once, the ticker goes
    return draw(now) || true;
  }
  // the card of the set at once, in the frame of the switch-on: nothing of the pictures of the house, the weather or the models is waited for
  function startBoot() {
    const now = performance.now(); S.bootAt = now; S.bootUntil = now + BOOT_MS; S.sig = '';
    clearTimeout(S.bootTimer); S.bootTimer = setTimeout(() => { S.bootTimer = 0; if (scr.visible) { again(true); sync(); } }, BOOT_MS + 40);   // the picture after the card, also when nothing animates
    draw(now, true);
  }
  function sync() {
    const show = showing();
    if (scr.visible !== show) { scr.visible = show; if (show) startBoot(); else { clearTimeout(S.bootTimer); S.bootTimer = 0; S.bootUntil = 0; } app.requestRender(); }
    if (show) kick();
    if (show && animOk() && !S.off && needsTick() && inView()) S.off = app.addTicker(tick, { fps: FPS, scope: '3d' });
    if (!show && S.off) { S.off(); S.off = null; }
  }
  function again(force = true) { if (scr.visible) { draw(performance.now(), force); app.requestRender(); } }
  function setChannel(x) {
    const i = typeof x === 'number' ? CHANNELS.findIndex(c => c.num === x) : CHANNELS.findIndex(c => c.id === x);
    if (i < 0) throw new Error('No channel "' + x + '". Channels: ' + CHANNELS.map(c => c.num + ' ' + c.id).join(', ') + '.');
    S.ch = i; S.tuneUntil = performance.now() + 350; S.frozenUntil = 0; S.sig = ''; again(true); if (scr.visible) { kick(); sync(); }
    if (scr.visible) setTimeout(() => again(true), 380);   // the picture after the snow, also when nothing animates
    return info();
  }
  const next = () => setChannel(CHANNELS[(S.ch + 1) % CHANNELS.length].num), prev = () => setChannel(CHANNELS[(S.ch + CHANNELS.length - 1) % CHANNELS.length].num);
  function signalInfo(b) { S.info = b == null ? !S.info : !!b; again(true); return S.info; }
  function info() {
    const ch = CHANNELS[S.ch], p = power(), rec = reception(ch, p);
    return { state: app.getState(tv.id), powered: p.powered, showing: scr.visible, channel: { num: ch.num, id: ch.id, name: ch.name, kind: ch.kind }, signal: rec, ticking: !!S.off, draws: S.draws, baked: fresh(), frames: have(), gen: { target: NF, fresh: fresh(), renders: G.renders, skipped: G.skipped, maxRenderMs: +G.maxMs.toFixed(1), lastRenderMs: +G.lastMs.toFixed(1), compileMs: +G.compileMs.toFixed(1), warmed: G.warmed, warmTotal: G.warmTotal, complete: G.complete, dead: G.dead, pending: !!(G.timer || G.idle) }, boot: performance.now() < S.bootUntil, signalInfo: S.info, canvas: [W, H] };
  }
  const VERBS = () => [
    { id: 'next', label: t('Next channel'), run: () => { next(); } },
    { id: 'prev', label: t('Previous channel'), run: () => { prev(); } },
    { id: 'signal', label: S.info ? t('Hide signal info') : t('Signal info'), run: () => { signalInfo(); } },
  ];
  for (const ev of ['state', 'svclive', 'scenery', 'weather']) app.on(ev, () => sync());
  app.on('render', () => { if (scr.visible && !S.off && (animOk() || !G.complete)) sync(); });   // the camera came back into view; a paused generation goes on
  document.addEventListener('visibilitychange', () => sync());
  // what the models publish is only read here, never asked for: their events redraw the card (once, a moment later) when nothing animates
  const later = () => { if (S.refT || !scr.visible) return; S.refT = setTimeout(() => { S.refT = 0; if (scr.visible && !S.off) again(true); }, 200); };
  app.on('energy', e => { S.energy = e || null; later(); });
  app.on('thermal', () => { S.thermalRan = true; later(); });
  for (const ev of ['svclive', 'weather', 'state', 'time']) app.on(ev, () => { if (ev === 'weather' || ev === 'time') { S.wxRev++; kick(); } later(); });
  // readings.js: the set's signal, quality and channel
  const provide = () => {
    if (!app.readings || !app.readings.register) return;
    const chip = (key, lab, get) => ({ kind: 'chip', key, label: lab, get });
    app.readings.register({ id: tv.id, type: 'device', name: () => svc.names.thing(tv.id), series: () => {
      const tone = s => (s === 'good' ? 'on' : s === 'none' ? 'bad' : 'off');
      return [
        chip('tv|state', t('State'), () => ({ text: svc.names.state(app.getState(tv.id)) + (power().powered ? '' : ' · ' + t('not powered')), tone: showing() ? 'on' : 'off' })),
        chip('tv|channel', t('Channel'), () => { const c = CHANNELS[S.ch]; return { text: c.num + ' · ' + t(c.name), tone: 'off' }; }),
        chip('tv|signal', t('Signal'), () => { const r = reception(); return { text: r.status === 'none' ? t('no signal') : r.level != null ? `${r.level} dBµV · ${t('margin')} ${r.marginDb} dB` : t('HDMI input'), tone: tone(r.status) }; }),
        chip('tv|quality', t('Picture quality'), () => { const r = reception(); return { text: Math.round(r.q * 100) + ' %', tone: tone(r.status) }; }),
      ];
    } });
  };
  if (app.readings && app.readings.register) provide(); else app.on('readings-ready', provide);
  // the screen's own program, its first use and its texture are made when the page is idle after the load, not in the first frame after the switch-on (a program link is a task of its own: 0.2 to 0.4 s with a software driver)
  const prewarm = () => {
    try {
      const R = app.renderer; if (!R || !R.compile || !R.info.programs) return;
      const mini = new THREE.Scene(); mini.fog = app.scene.fog; mini.environment = app.scene.environment; mini.add(new THREE.Mesh(pg, scr.material));
      const gl = R.getContext(), n0 = R.info.programs.length; R.compile(mini, app.camera, app.scene);
      for (let k = n0; k < R.info.programs.length; k++) { const pr = R.info.programs[k]; if (pr && pr.program) gl.getProgramParameter(pr.program, gl.LINK_STATUS); }
      if (R.initTexture) R.initTexture(tex);
      // and one draw of it into a 2 x 2 target, in the page's own scene with everything else hidden (the program depends on the lights of the scene): the first use of a program
      // (the driver finishing it, the checks of three.js) is a stall too
      const rt = new THREE.WebGLRenderTarget(2, 2, { samples: 0 }); rt.texture.colorSpace = THREE.SRGBColorSpace; rt.isXRRenderTarget = true;
      const st = { rt: R.getRenderTarget(), ac: R.autoClear, ar: R.info.autoReset, su: R.shadowMap.autoUpdate, sn: R.shadowMap.needsUpdate, vis: scr.visible, fc: scr.frustumCulled }, hid = [];
      const keepUp = new Set(); for (let o = scr; o; o = o.parent) keepUp.add(o);
      app.scene.traverse(o => { if (!keepUp.has(o) && o.visible && (o.isMesh || o.isLine || o.isPoints || o.isSprite)) { o.visible = false; hid.push(o); } });
      try { scr.visible = true; scr.frustumCulled = false; R.autoClear = true; R.info.autoReset = false; R.shadowMap.autoUpdate = false; R.shadowMap.needsUpdate = false; R.setRenderTarget(rt); R.render(app.scene, app.camera); }
      finally { for (const o of hid) o.visible = true; scr.visible = st.vis; scr.frustumCulled = st.fc; R.setRenderTarget(st.rt); R.autoClear = st.ac; R.info.autoReset = st.ar; R.shadowMap.autoUpdate = st.su; R.shadowMap.needsUpdate = st.sn; rt.dispose(); }
    } catch (e) { /* the first frame does it */ }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(prewarm, { timeout: 5000 }); else setTimeout(prewarm, 2500);
  sync();
  app.tv = { info, setChannel, next, prev, signalInfo, canvas: () => cv, channels: () => CHANNELS.map(c => ({ ...c })), actions: id => (id === tv.id ? VERBS() : []), bake, reception: () => reception(), screen: scr, redraw: () => again(true) };
  return app.tv;
}
