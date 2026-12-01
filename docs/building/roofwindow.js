// The roof window of the gallery (data 2026-12-02 `roofWindow`, `openings[roof-window-1]`, system `roof-window`): a TOP-HUNG window with a cleaning pivot (2026-11-30: centre-pivot) in the north-west roof plane Dach-1.
//   cutRoof()          before the batches are built (main.js): a real hole in the triangles of the roof slab at the rough opening, with its four reveal faces, and the cut rafter
//                      clipped between its trimmers (roofwindow-geom.js). Picking, the shadow map, x-ray, the colour modes, a section cut and the thermal rays see the hole because
//                      it is the geometry of the roof element itself: the batches are made from it.
//   initRoofWindow()   after the services layer: the frame with its flashing, the sash that turns about its centre axis, the pane (the page's window glass), the handle bar,
//                      the vent flap, the interior reveal, the roller blind; the state `roof-window-1` (closed, vent, tilted, open) in the page's state store; the drive: the motor
//                      works only while the data's supply logic says it has power (battery ok, control on); the rain rule; hand operation at the handle bar.
// Behaviour (rules are evaluated on the weather, the clock and the states changing, never on a timer; the animation of the sash is a ticker that stops at rest):
//   a state set through app.setState (the context menu, the inspector, WebMCP, the radio switch) is a command to the MOTOR: it needs rw-motor live, else it throws with the
//   reason ("the battery is flat"). The handle bar moves the sash by hand: always possible (app.roofWindow.hand(state)). Vent <-> closed is the flap's own lever: no motor.
//   rule-roof-window-rain-close: rain at the rate of the rule while the state is vent, tilted or open and the battery is ok -> closed, one log line. A command to open given
//   while it rains starts the manual override (overrideMinutes of the clock, the data's warning) and the rule is paused; a flat battery or an override raises the warning.
// API: app.roofWindow = { id, state(), angle(), set(state, opts), hand(state), toggle(), drive(), blind(), setBlind(s), settle(), evaluate(), warnings(), override(), objects, cut }; event 'roofwindow'.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { t, L, dl } from './i18n.js';
import { rwData, planeOf, cutSlab, clipRafter } from './roofwindow-geom.js';
import { registerActions, registerStateMenu } from './thing-actions.js';

const V3 = THREE.Vector3, rad = d => d * Math.PI / 180;

// ---------- before the batches: the hole ----------
export function cutRoof() {
  const rw = rwData(); if (!rw || !rw.opening || !rw.plane) return null;
  const res = { hole: false, rafter: false, roof: rw.host && rw.host.roofElementName };
  const roof = rw.host && app.meshByGuid.get(rw.host.roofElement);
  if (roof && roof.isMesh) { const g = cutSlab(roof.geometry, rw); if (g) { roof.geometry.dispose(); roof.geometry = g; res.hole = true; res.triangles = g.attributes.position.count / 3; } }
  const cr = rw.structure && rw.structure.cutRafter, raf = cr && app.meshByGuid.get(cr.guid);
  if (raf && raf.isMesh) { const g = clipRafter(raf.geometry, rw); if (g) { raf.geometry.dispose(); raf.geometry = g; res.rafter = true; res.rafterTriangles = g.attributes.position.count / 3; } }
  app.roofCut = res; return res;
}

const box = (cu, cv, cz, su, sv, sz) => { const g = new THREE.BoxGeometry(su, sv, sz); g.translate(cu, cv, cz); return g; };
const merge = list => mergeGeometries(list.map(g => { g = g.index ? g.toNonIndexed() : g; return g; }), false);
const chainVisible = o => { for (; o; o = o.parent) if (o.visible === false) return false; return true; };

export function initRoofWindow(svc) {
  const rw = rwData(); if (!rw || !rw.opening || !rw.sash || app.roofWindow) return app.roofWindow || null;
  const data = svc.data, ID = rw.id, op = (data.openings || []).find(o => o.guid === ID) || {};
  const P = planeOf(rw), part = k => (rw.parts || []).find(x => x.kind === k) || {};
  const sashD = rw.sash.sashSizeM || [0.7, 1.52, 0.07], frameD = (part('frame').sizeM) || [0.78, 1.6, 0.14], paneD = (part('glazing pane').sizeM) || [0.64, 1.46, 0.036], handleP = part('handle bar');
  const profile = part('frame').visibleProfileWidthM || 0.07, [pu, pv] = rw.sash.pivotUV || [6.5, 2.263], hz = (handleP.sizeM || [0.4, 0.03, 0.03]), hv = handleP.centreUV ? handleP.centreUV[1] : pv - 0.765;
  const ANG = {}, FLAP = {}, AX = {}, HANDONLY = new Set(); for (const [s, o] of Object.entries(rw.sash.states)) { ANG[s] = o.angleDeg || 0; FLAP[s] = o.ventFlapOpen ? 1 : 0; AX[s] = rw.hingeAxis ? (o.axis === 'hinge' || o.axis === 'pivot' ? o.axis : null) : (ANG[s] ? 'pivot' : null); if (o.operatedBy === 'hand') HANDONLY.add(s); }   // 2026-12-02: top-hung with a cleaning pivot: `axis` is hinge (the top edge) or pivot (the centre); the 2026-11-30 data turns every angle about the pivot
  const values = (app.statevars && app.statevars.openingValues(ID, 'window', rw.operation)) || op.states || Object.keys(ANG);
  const BL = rw.blind || {}, capV = (BL.travel && BL.travel.cassetteUV ? BL.travel.cassetteUV[1] : pv + 0.77), travel = BL.fabricTravelM || 1.46, topV = capV - 0.03;
  const blindEdge = { up: topV, half: topV - travel / 2, down: topV - travel };
  const motorId = (rw.drive && rw.drive.supplyChain && rw.drive.supplyChain[rw.drive.supplyChain.length - 1]) || 'rw-motor', blindId = (BL.node) || 'rw-blind', batteryId = 'rw-battery';
  const frameCol = '#6f767d', pineCol = '#cfb48a';

  // ---------- materials ----------
  const mats = [];
  const M = (o, base = 1) => { const m = new THREE.MeshStandardMaterial(o); m.clippingPlanes = app.clipPlanes || null; m.clipShadows = true; m.userData.base = base; if (app.envTexture && o.envMapIntensity) m.envMap = app.envTexture; mats.push(m); return m; };
  const alu = M({ color: frameCol, roughness: 0.5, metalness: 0.35, envMapIntensity: 0.5 }), body = M({ color: '#ffffff', vertexColors: true, roughness: 0.58, metalness: 0.15 }), plaster = M({ color: '#f3efe6', roughness: 0.9, side: THREE.DoubleSide }),
    cloth = M({ color: '#f1ebd9', roughness: 0.95, side: THREE.DoubleSide });
  const glass = new THREE.MeshStandardMaterial({ color: '#a8cfe0', roughness: 0.04, metalness: 0.15, transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false, envMapIntensity: 1.6 });   // the page's window glass (materials.js glassD)
  glass.forceSinglePass = true; glass.clippingPlanes = app.clipPlanes || null; glass.clipShadows = true;   // one draw call for the double sided pane (batch.js does the same) if (app.envTexture) glass.envMap = app.envTexture;
  const mesh = (geo, m, name, cast = true) => { const o = new THREE.Mesh(geo, m); o.name = name; o.castShadow = cast; o.receiveShadow = true; return o; };
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  const hit = (su, sv, sz, cu, cv, cz, name) => { const o = new THREE.Mesh(new THREE.BoxGeometry(su, sv, sz), hitMat); o.position.set(cu, cv, cz); o.name = name; return o; };

  // ---------- the tree: root (world) > plane (x across = u, y up the slope = v, z out of the roof) > frame parts, pivot > sash ----------
  const root = new THREE.Group(); root.name = 'roofWindow'; root.userData.roofWindow = true;
  const plane = new THREE.Group(); plane.name = 'roofWindowPlane'; plane.matrixAutoUpdate = false; plane.matrix.copy(P.at(0, 0, 0)); root.add(plane);
  // the frame: a thin-walled box (the sash turns inside it), an aluminium cover on both sides and the head (the sash's lower edge swings out through the bottom)
  const fw = frameD[0], fl = frameD[1], fd = frameD[2], wall = 0.03;
  const sk = 0.004;   // the frame's walls stand 4 mm inside the nominal outline: the reveal board of the data starts on that outline (no shared plane)
  const frameBoxes = ([box(pu - fw / 2 + wall / 2 + sk, pv, -fd / 2, wall, fl - 2 * sk, fd), box(pu + fw / 2 - wall / 2 - sk, pv, -fd / 2, wall, fl - 2 * sk, fd), box(pu, pv + fl / 2 - wall / 2 - sk, -fd / 2, fw - 2 * wall - 2 * sk, wall, fd), box(pu, pv - fl / 2 + wall / 2 + sk, -fd / 2, fw - 2 * wall - 2 * sk, wall, fd)]);
  const cov = 0.035;
  const cz = -0.003, ch = cov - cz;   // the cover starts 3 mm under the roof plane: the cell and the rain sensor stand in it, not on a shared plane
  const cover = [box(pu - fw / 2 + profile / 2, pv, cz + ch / 2, profile, fl, ch), box(pu + fw / 2 - profile / 2, pv, cz + ch / 2, profile, fl, ch), box(pu, pv + fl / 2 - profile / 2, cz + ch / 2, fw - 2 * profile, profile, ch)];
  // the flashing: a flat apron on the tiles from the frame to the tile layer's own hole (layers[0].hole), with a lip at the head
  const L1 = rw.layers && rw.layers[0] && rw.layers[0].hole && rw.layers[0].hole.cornersUV, fr = L1 ? { u0: Math.min(...L1.map(c => c[0])), u1: Math.max(...L1.map(c => c[0])), v0: Math.min(...L1.map(c => c[1])), v1: Math.max(...L1.map(c => c[1])) } : { u0: pu - 0.49, u1: pu + 0.49, v0: pv - 0.9, v1: pv + 0.9 };
  const fz = 0.0015, ft = 0.006, inU0 = pu - fw / 2, inU1 = pu + fw / 2, inV0 = pv - fl / 2, inV1 = pv + fl / 2;
  const flash = [box((fr.u0 + inU0) / 2, (fr.v0 + fr.v1) / 2, fz + ft / 2, inU0 - fr.u0, fr.v1 - fr.v0, ft), box((fr.u1 + inU1) / 2, (fr.v0 + fr.v1) / 2, fz + ft / 2, fr.u1 - inU1, fr.v1 - fr.v0, ft),
    box(pu, (fr.v0 + inV0) / 2, fz + ft / 2, inU1 - inU0, inV0 - fr.v0, ft), box(pu, (fr.v1 + inV1) / 2, fz + ft / 2, inU1 - inU0, fr.v1 - inV1, ft), box(pu, inV1 + 0.005, fz + ft + 0.01, inU1 - inU0, 0.01, 0.02)];
  // the frame, its cover and the flashing are one mesh: pine and aluminium as vertex colours (one draw call)
  const paint = (g, hex) => { const c = new THREE.Color(hex), n = g.attributes.position.count, arr = new Float32Array(n * 3); for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; } g.setAttribute('color', new THREE.BufferAttribute(arr, 3)); return g; };
  plane.add(mesh(merge([...frameBoxes.map(g => paint(g, pineCol)), ...cover.map(g => paint(g, frameCol)), ...flash.map(g => paint(g, frameCol))]), body, 'rw-frame'));
  plane.add(hit(fw, fl, fd + cov, pu, pv, -fd / 2 + cov / 2, 'rw-hit-window'));
  // the vent flap on the head: hinged at its upper edge, its lower edge lifts when the state is `vent`
  const flapG = new THREE.Group(); flapG.name = 'rw-flap'; flapG.position.set(pu, inV1 - profile * 0.2, cov + 0.002); plane.add(flapG);
  flapG.add(mesh(box(0, -0.022, 0, fw * 0.62, 0.044, 0.006), alu, 'rw-flap-plate'));
  // the sash: pivots about the horizontal axis through the centre of the frame (the axis lies in the roof plane); positive angle: the top (up the slope) comes into the room
  // two axes (2026-12-02): the HINGE along the top edge of the sash (0.03 m below the frame's upper edge, 0.05 m below the outer face) turns the sash out (the bottom edge swings out); the PIVOT through the centre turns it
  // for cleaning. The sash hangs in the pivot group, which hangs in the hinge group: only one of them is turned at a time. Data without a hinge axis (2026-11-30): the hinge group sits on the pivot and stays still.
  const hg = rw.hingeAxis && rw.hingeAxis.p0 ? P.uvd(new V3(...rw.hingeAxis.p0)) : null, hgV = hg ? hg.v : pv, hgD = hg ? hg.d : 0;
  const hinge = new THREE.Group(); hinge.name = 'rw-hinge'; hinge.position.set(pu, hgV, -hgD); plane.add(hinge);
  const pivot = new THREE.Group(); pivot.name = 'rw-pivot'; pivot.position.set(0, pv - hgV, hgD); hinge.add(pivot);
  const sash = new THREE.Group(); sash.name = 'rw-sash'; pivot.add(sash);
  const sw = sashD[0], sl = sashD[1], sh = sashD[2], sring = (sw - paneD[0]) / 2, sz0 = -0.005 - sh / 2;
  const post = 0.07, hbz = -(0.005 + sh + post + hz[2] / 2), hy = hv - pv;   // the bar stands clear of the frame's room-side face on two posts
  sash.add(mesh(merge([box(-sw / 2 + sring / 2, 0, sz0, sring, sl, sh), box(sw / 2 - sring / 2, 0, sz0, sring, sl, sh), box(0, sl / 2 - sring / 2, sz0, paneD[0], sring, sh), box(0, -sl / 2 + sring / 2, sz0, paneD[0], sring, sh),
    box(0, hy, hbz, hz[0], hz[1], hz[2]), box(-hz[0] * 0.4, hy, -(0.005 + sh + post / 2), 0.015, 0.015, post), box(hz[0] * 0.4, hy, -(0.005 + sh + post / 2), 0.015, 0.015, post)]), alu, 'rw-sash'));
  const pane = mesh(box(0, 0, sz0, paneD[0], paneD[1], paneD[2]), glass, 'rw-glass', false); sash.add(pane);
  sash.add(hit(sw, sl, sh + 0.04, 0, 0, sz0, 'rw-hit-sash'));
  const handleHit = hit(hz[0] + 0.04, 0.07, 0.15, 0, hy, hbz + 0.03, 'rw-hit-handle'); sash.add(handleHit);
  // the roller blind: a cloth hung from the cassette at the head, guided behind the sash (it turns with it); the edge runs down to cover the pane
  const clothGeo = new THREE.PlaneGeometry(paneD[0] - 0.01, 1); clothGeo.translate(0, -0.5, 0);
  const fabric = mesh(clothGeo, cloth, 'rw-blind-cloth'); fabric.position.set(0, topV - pv, -(0.005 + sh + 0.012)); sash.add(fabric);
  // the interior reveal (plasterboard) from the data's faces: polygons in the model's own coordinates
  const rv = rw.reveal && rw.reveal.faces, revealGeo = [];
  if (rv) for (const f of Object.values(rv)) { const q = (f.polygon || []).map(p => new V3(...p)); for (let i = 1; i + 1 < q.length; i++) { const g = new THREE.BufferGeometry(); g.setFromPoints([q[0], q[i], q[i + 1]]); g.computeVertexNormals(); revealGeo.push(g); } }
  const reveal = revealGeo.length ? mesh(merge(revealGeo), plaster, 'rw-reveal', false) : null; if (reveal) root.add(reveal);
  app.house.add(root);
  app.meshByGuid.set(ID, root);   // the model's object of this opening: the inspector's "go to it", focus and the readings find it like a window of the IFC (ui.js applyVisibility gives it back its visibility through the 'visibility' event below)

  // ---------- state, animation ----------
  const cur = { a: 0, h: 0, f: 0, b: 0 }, tgt = { a: 0, h: 0, f: 0, b: 0 }; let off = null;
  const blindPos = s => (blindEdge[s] != null ? (topV - blindEdge[s]) : 0.03);
  const stateNow = () => app.getState(ID);
  const pose = () => {
    sash.rotation.x = -rad(cur.a);   // local x is the roof plane's u axis, opposite to the model's x: a turn by +a about model +x is -a about it (the pivot: the top edge in, the bottom edge out)
    hinge.rotation.x = -rad(cur.h);   // the same sense about the hinge: the bottom edge swings out
    flapG.rotation.x = -cur.f * 0.26;
    fabric.scale.y = Math.max(0.001, cur.b); 
    root.updateMatrixWorld(true);
  };
  const settle = () => { cur.a = tgt.a; cur.h = tgt.h; cur.f = tgt.f; cur.b = tgt.b; pose(); if (app.shadowDirty) app.shadowDirty(); app.requestRender(); };
  function kick() {
    if (off) return;
    off = app.addTicker(dt => {
      let mv = false;
      const step = (k, rate) => { const d = tgt[k] - cur[k]; if (Math.abs(d) > 1e-4) { cur[k] += Math.sign(d) * Math.min(Math.abs(d), rate * dt); mv = true; } else cur[k] = tgt[k]; };
      step('h', 45 / 1.1); step('a', 160 / 2.4); step('f', 1 / 0.45); step('b', 0.55);
      pose(); if (app.shadowDirty) app.shadowDirty();
      if (!mv) { off = null; app.emit('roofwindow', { rest: true, state: stateNow(), angle: cur.a }); return false; }
    });
  }
  const aim = () => { const s = stateNow(), b = app.getState(blindId); tgt.a = AX[s] === 'pivot' ? ANG[s] || 0 : 0; tgt.h = AX[s] === 'hinge' ? ANG[s] || 0 : 0; tgt.f = FLAP[s] || 0; tgt.b = blindPos(b || 'up'); };
  const goTo = () => { aim(); kick(); app.requestRender(); };

  app.registerStateful(ID, { values, initial: op.state && values.includes(op.state) ? op.state : values[0], kind: 'window', label: op.label || L(rw), onChange: (s, prev) => { goTo(); app.emit('roofwindow', { state: s, prev }); } });
  aim(); cur.a = tgt.a; cur.h = tgt.h; cur.f = tgt.f; cur.b = tgt.b; pose();
  app.on('state', e => { if (e && e.id === blindId) goTo(); });

  // ---------- the drive ----------
  const drive = () => {
    let ok = true, why = null;
    try { ok = svc.isLive(motorId); } catch { ok = true; }
    if (!ok) { const w = svc.names && svc.names.why ? svc.names.why(motorId) : null; why = w ? w.text : t('no power'); }
    return { ok, why, motor: motorId, battery: app.getState(batteryId) };
  };
  const noPower = (what, id) => {
    const d = id === blindId ? (() => { let ok = true; try { ok = svc.isLive(blindId); } catch { /* none */ } const w = !ok && svc.names.why ? svc.names.why(blindId) : null; return { ok, why: w ? w.text : null }; })() : drive();
    return d.ok ? null : new Error(t('{what} has no power ({why}). Operate the window by hand at the handle bar.', { what, why: d.why || t('no power') }));
  };
  const motorMoves = (from, to) => !((from === 'closed' && to === 'vent') || (from === 'vent' && to === 'closed'));   // the vent flap has its own lever
  // a person's open command while it rains starts the manual override
  const simMin = () => { const g = app.sun.get(); return Date.parse(g.date + 'T00:00:00Z') / 60000 + g.time * 60; };
  let overrideFrom = null;
  const rainRule = (data.rules || []).find(r => r.id === 'rule-roof-window-rain-close') || { threshold: 0.05, whenState: ['vent', 'tilted', 'open'], setState: 'closed', requiresState: { 'rw-battery': 'ok' } };
  const warnRule = (data.rules || []).find(r => r.id === 'rule-roof-window-override-warning') || {};
  const overrideMin = (rw.drive && rw.drive.overrideMinutes) || (warnRule.overrideMinutes) || 10;
  const rainRate = () => { const W = app.weather; if (!W || !W.active || !W.active()) return 0; try { const w = W.now(); return (w && w.precip) || 0; } catch { return 0; } };
  const overrideActive = () => { if (overrideFrom == null) return false; const d = simMin() - overrideFrom; if (d < 0 || d > overrideMin) { overrideFrom = null; return false; } return true; };

  const origSet = app.setState, origToggle = app.toggleState, origSettle = app.settleStates;
  app.setState = function (id, state, opts = {}) {
    if (id === ID && !opts.hand && !opts.auto && !app.batchChanging) {
      const from = app.getState(ID);
      if (from !== state && (HANDONLY.has(state) || HANDONLY.has(from))) { const e = new Error(t('{state} is operated by hand at the handle bar: the drive cannot move the sash to or from it. Use the handle.', { state: dl('stateValues', HANDONLY.has(state) ? state : from, HANDONLY.has(state) ? state : from) })); app.emit('roofwindow', { blocked: true, state: from, wanted: state, why: e.message }); throw e; }
      if (from !== state && motorMoves(from, state)) { const e = noPower(t('The drive of the roof window'), motorId); if (e) { app.emit('roofwindow', { blocked: true, state: from, wanted: state, why: e.message }); throw e; } }
      const r = origSet.call(this, id, state, opts);
      if (from !== state && rainRate() >= (rainRule.threshold || 0.05) && (rainRule.whenState || []).includes(state)) { overrideFrom = simMin(); app.log && app.log('warn', 'roof-window', t('The roof window was opened by command while it rains: the rain automation is paused for {min} minutes', { min: overrideMin })); }
      later(); return r;
    }
    if (id === blindId && !app.batchChanging && !opts.auto && app.getState(blindId) !== state && stateNow() === 'cleaning' && state !== 'up') { const e = new Error(t('The blind cannot be lowered while the sash is turned for cleaning')); app.emit('roofwindow', { blocked: true, blind: true, why: e.message }); throw e; }
    if (id === blindId && !app.batchChanging && !opts.auto && app.getState(blindId) !== state) { const e = noPower(t('The roller blind'), blindId); if (e) { app.emit('roofwindow', { blocked: true, blind: true, why: e.message }); throw e; } }
    return origSet.call(this, id, state, opts);
  };
  app.toggleState = function (id) {
    if (id !== ID) return origToggle.call(this, id);
    const next = app.getState(ID) === 'closed' ? 'open' : 'closed';
    try { return app.setState(ID, next); } catch (e) { try { app.notify(String(e.message || e), { ms: 7000 }); } catch { /* no status bar */ } return app.getState(ID); }
  };
  app.settleStates = function () { origSettle.call(this); aim(); settle(); };
  const hand = state => {
    if (!values.includes(state)) throw new Error(`"${state}" is not a state of the roof window (allowed: ${values.join(', ')}).`);
    // the cleaning turn needs the blind up (the cassette sits at the head where the arc of the top edge starts): refuse with the reason
    if (state === 'cleaning' && stateNow() !== 'cleaning' && app.getState(blindId) !== 'up') { const e = new Error(t('The blind must be up before the sash is turned for cleaning')); app.emit('roofwindow', { blocked: true, state: stateNow(), wanted: state, why: e.message }); throw e; }
    const r = app.setState(ID, state, { hand: true }); app.log && app.log('info', 'roof-window', t('The roof window was moved by hand at the handle bar: {state}', { state: dl('stateValues', state, state) })); return r; };
  const toggleHand = () => hand(app.getState(ID) === 'closed' ? 'open' : 'closed');
  const setBlind = s => app.setState(blindId, s);

  // ---------- the rain rule and its warnings ----------
  const warned = new Set(); const warnings = [];
  const say = (key, level, msg, data2) => { if (warned.has(key)) return; warned.add(key); warnings.push({ key, msg, at: Date.now() }); try { app.log && app.log(level, 'roof-window', msg, data2); } catch { /* none */ } if (level !== 'info') { try { app.notify && app.notify(msg, { ms: 9000 }); } catch { /* none */ } } app.emit('roofwindow', { message: msg, key }); };
  function evaluate() {
    const rate = rainRate(), raining = rate >= (rainRule.threshold ?? 0.05), st = stateNow();
    const closes = (rainRule.whenState || ['vent', 'tilted', 'open']).includes(st), warnOnly = !closes && (rainRule.warnOnlyStates || []).includes(st);   // 2026-12-02: wide and cleaning are by hand: the rule only warns
    if (!raining || !(closes || warnOnly)) { for (const k of [...warned]) if (k.startsWith('rain:')) warned.delete(k); return null; }
    if (warnOnly) { say('rain:warn:hand:' + st, 'warn', t('Rain on the roof window ({rate} mm/h) while it is {state}: the drive cannot close it, it is operated by hand. Close it at the handle. The rain wets the reveal and the floor.', { rate: (+rate).toFixed(2), state: dl('stateValues', st, st) }), { rate, st, rule: warnRule.id || 'rule-roof-window-override-warning' }); return 'warned'; }
    const batt = app.getState(batteryId), powered = batt === (rainRule.requiresState && rainRule.requiresState[batteryId] || 'ok') && drive().ok;
    if (powered && !overrideActive()) {
      const from = st; app.setState(ID, rainRule.setState || 'closed', { auto: true });
      say('rain:close:' + Date.now(), 'info', t('Rain ({rate} mm/h): the rain sensor closed the roof window ({from} to closed)', { rate: (+rate).toFixed(2), from: dl('stateValues', from, from) }), { rate, from, rule: rainRule.id });
      return 'closed';
    }
    const why = !powered ? t('the drive has no power (the battery is {state})', { state: dl('stateValues', batt, batt) }) : t('a manual override holds it for {min} minutes', { min: overrideMin });
    say('rain:warn:' + (powered ? 'override' : 'power'), 'warn', t('Rain on the open roof window ({rate} mm/h): it cannot close itself, {why}. The rain wets the reveal and the floor.', { rate: (+rate).toFixed(2), why }), { rate, st, rule: warnRule.id || 'rule-roof-window-override-warning' });
    return 'warned';
  }
  let pend = false; function later() { if (pend) return; pend = true; queueMicrotask(() => { pend = false; try { evaluate(); } catch (e) { console.warn('[building] roof window rule', e); } }); }
  for (const ev of ['weather', 'time', 'state', 'svclive']) app.on(ev, e => { if (ev === 'weather' && e && e.what === 'fx') return; later(); });

  // ---------- picking, use, info ----------
  const label = L(rw, op.label || ID), hint = () => t('Use the roof window');
  app.registerPickable(plane, ID, { label, kind: 'window', system: 'roof-window', hint });   // the frame; the sash and the handle below
  app.registerPickable(sash, ID, { label, kind: 'window', system: 'roof-window', hint });
  const handleLabel = t('Handle bar of the roof window');
  app.registerPickable(handleHit, ID + '-handle', { label: handleLabel, kind: 'handle', system: 'roof-window', hint: () => t('Move the roof window by hand') });
  app.on('interact', e => {
    if (!e) return;
    if (e.id === ID + '-handle') toggleHand();
    else if (e.id === ID) app.toggleState(ID);
    else if (e.id === 'rw-switch') app.toggleState(ID);
  });
  const STATE_NAME = s => dl('stateValues', s, s);
  app.registerInfo(thing => {
    if (thing.kind !== 'pickable' || ![ID, ID + '-handle', 'rw-switch', blindId].includes(thing.id)) return null;
    const box = document.createElement('div'), row = (txt, btns) => { const r = document.createElement('div'); r.className = 'kv'; const b = document.createElement('b'); b.textContent = txt + ' '; r.appendChild(b); for (const [lab, fn, dis] of btns) { const x = document.createElement('button'); x.type = 'button'; x.className = 'btn sm'; x.textContent = lab; if (dis) x.disabled = true; x.onclick = () => { try { fn(); } catch (e) { app.notify && app.notify(String(e.message || e), { ms: 7000 }); } app.refreshInfo && app.refreshInfo(); }; r.appendChild(x); r.appendChild(document.createTextNode(' ')); } return r; };
    const d = drive();
    if (thing.id === ID + '-handle' || thing.id === ID) box.appendChild(row(t('By hand:'), values.filter(v => v !== app.getState(ID)).map(v => [(({ open: t('Open'), closed: t('Close'), tilted: t('Tilt'), ajar: t('Ajar'), wide: t('Open wide'), cleaning: t('Cleaning position'), vent: t('Ventilate') })[v]) || t('Set to {state}', { state: STATE_NAME(v) }), () => hand(v)])));
    if (thing.id !== blindId) { const s = document.createElement('div'); s.className = 'kv'; s.textContent = d.ok ? t('Drive: ready') : t('Drive: no power ({why})', { why: d.why }); box.appendChild(s); }
    if (thing.id === 'rw-switch') {
      box.appendChild(row(t('Window:'), [[t('Open'), () => app.setState(ID, 'open')], [t('Close'), () => app.setState(ID, 'closed')]]));
      box.appendChild(row(t('Blind:'), ['up', 'half', 'down'].map(v => [STATE_NAME(v), () => setBlind(v)])));
    }
    return box;
  });

  // ---------- the look follows the page: x-ray, the roof's visibility ----------
  const syncVis = () => { const r = rw.host && app.meshByGuid.get(rw.host.roofElement), on = !r || chainVisible(r); if (root.visible !== on) { root.visible = on; app.requestRender(); } };
  const syncXray = () => { const x = !!(app.svc && app.svc.isXray()); for (const m of mats) { m.transparent = x; m.opacity = x ? 0.25 : 1; m.depthWrite = !x; m.needsUpdate = true; } app.requestRender(); };
  app.on('visibility', syncVis); app.on('xray', syncXray); app.on('isolate', syncXray); syncVis(); syncXray();
  app.registerReset('states', () => { const s0 = op.state || values[0]; if (app.getState(ID) === s0) return false; app.setState(ID, s0, { hand: true }); return true; }, 'roof window', () => app.getState(ID));
  app.house.updateMatrixWorld(true);

  const api = {
    id: ID, state: stateNow, angle: () => cur.a + cur.h, hingeAngle: () => cur.h, pivotAngle: () => cur.a, axisOf: s => AX[s || stateNow()] || null, handOnly: () => [...HANDONLY], target: () => ({ ...tgt }), angles: ANG, set: (s, o) => app.setState(ID, s, o), hand, toggle: () => app.toggleState(ID), toggleHand, drive, blind: () => app.getState(blindId), setBlind,
    blindEdges: () => ({ ...blindEdge }), blindLength: () => cur.b, flap: () => cur.f, settle: () => { aim(); settle(); }, evaluate, later, warnings: () => warnings.slice(), override: () => ({ active: overrideActive(), from: overrideFrom, minutes: overrideMin }), clearOverride: () => { overrideFrom = null; },
    animating: () => !!off, plane: P, root, objects: { root, plane, sash, pivot, hinge, glass: pane, fabric, flap: flapG, handleHit, reveal }, cut: app.roofCut || null, motorId, blindId, batteryId, label,
  };
  app.roofWindow = api;
  // The verbs of the context menu and the inspector. The plain state verbs (app.setState: the drive) are offered only where the drive can do it now: not to or
  // from a hand-only position (wide, cleaning), not without power (except the vent flap's own lever between closed and vent); 'tilted' is the data's alias of
  // 'ajar' and is not offered twice. Every other state is offered by hand (the handle bar), so each state is one click away from the menu: while the drive
  // can move, the hand-only ones; while it cannot (a hand-only position, no power), all of them. The cleaning turn needs the blind up: the verb raises it first.
  const alias = s => s === 'tilted' && values.includes('ajar');
  const motorCan = (from, to) => from !== to && !alias(to) && !HANDONLY.has(to) && !HANDONLY.has(from) && (!motorMoves(from, to) || drive().ok);
  registerStateMenu((id, vals, cur) => (id === ID ? vals.filter(v => v === cur || motorCan(cur, v)) : null));
  registerActions(id => {
    if (id !== ID && id !== ID + '-handle') return [];
    const cur = stateNow();
    return values.filter(s => s !== cur && !alias(s) && (HANDONLY.has(s) || !motorCan(cur, s) || id === ID + '-handle')).map(s => {
      const blindDown = s === 'cleaning' && app.getState(blindId) !== 'up';
      const label = s === 'wide' ? t('Open wide by hand') : s === 'cleaning' ? (blindDown ? t('Raise the blind and turn for cleaning by hand') : t('Turn for cleaning by hand')) : t('Set {state} by hand', { state: dl('stateValues', s, s) });
      return { id: 'hand-' + s, label, run: () => { if (blindDown) setBlind('up'); return hand(s); } };
    });
  });
  return api;
}
