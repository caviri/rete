// The Signals panel, the coverage heat map and everything that connects signals.js (the SIMULATED models) to the page: app.signals, the terminal commands,
// the state variables of the rooms, the readings card, the reset hooks, the phone on the hotbar (phone.js).
// Started once by shell-init.js (bootSignals): it only defines app.signals and registers; NOTHING IS COMPUTED until the phone is held, the panel is opened,
// a terminal command or a tool asks.
//
// app.signals = { at(point, opts), map(quantity, storey) -> Promise<grid>, params(), setParams(patch), reset(), satellites(dateTime), skyMask(point), openPanel(tab?),
//   closePanel(), overlay(quantity | null, {storey}), quantities(), summary(quantity, storey), assumptions(), receiver(), setReceiver(r), probes(), addProbe(o), removeProbe(id),
//   roomValue(variable, roomGuid), registerPhone(), phone: {app(id?), network(id?)}, webmcpTools(), uplink(), ready() }; event 'signals' {what: 'params'|'invalidate'|'map'|'overlay'|'reset'|'phone-app'}
// The heat map is ONE textured plane per storey (a canvas, 1 px per 0.5 m cell, nearest filtering), computed in slices of about 4 ms (signals.js map()), never a per-frame cost.
import * as THREE from 'three';
import { app } from './app.js';
import { t, lang, fmtNum } from './i18n.js';
import { esc } from './shared.js';
import { roomName, storeyName, elemName } from './classes.js';
import * as SG from './signals.js';
import * as PH from './phone.js';

const V3 = THREE.Vector3;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const nf = (v, d = 0) => (v == null || !Number.isFinite(v) ? '–' : fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d }));
const U = { panel: null, tab: 'here', recv: null, ov: null, tip: null, legend: null, probes: [], probeSeq: 0, sv: false, svBusy: false, mapStorey: 0, pinned: null, svRev: 0, hover: 0, started: false, regs: [] };
const NETNAME = n => t(n.name);
const barsWord = n => (n === 1 ? t('1 bar') : t('{n} bars', { n }));
const SIMW = () => t('SIMULATED');
const isWalking = () => app.mode === 'walk' && app.walk && app.walk.active;

// ---------- the receiver: where the numbers are read ----------
function roomCenter(r) {
  const xs = r.polygon.map(q => q[0]), ys = r.polygon.map(q => q[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  let sx = 0, sy = 0, n = 0;
  for (let i = 0; i < 12; i++) for (let j = 0; j < 12; j++) { const x = x0 + (i + 0.5) * (x1 - x0) / 12, y = y0 + (j + 0.5) * (y1 - y0) / 12; if (inPoly(r.polygon, x, y)) { sx += x; sy += y; n++; } }
  return n ? [sx / n, sy / n] : [(x0 + x1) / 2, (y0 + y1) / 2];
}
function inPoly(poly, x, y) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
const roomsList = () => ((app.systems && app.systems.rooms) || []);
const roomByKey = k => roomsList().find(r => r.guid === k || r.label === k || (r.labels && Object.values(r.labels).some(x => String(x).toLowerCase() === String(k).toLowerCase())));
function defaultRoom() { return roomByKey('Küche') || roomByKey('Kitchen') || roomsList()[0] || null; }
export function receiver() {
  const r = U.recv || {};
  if (r.type === 'point' && r.point) { const p = new V3(...r.point); return { point: p, label: r.label || t('a point') + ' (' + nf(p.x, 1) + ', ' + nf(p.y, 1) + ', ' + nf(p.z, 1) + ')', type: 'point' }; }
  if (r.type === 'lawn') { const o = r.at || [-8, 5]; return { point: new V3(o[0], o[1], SG.EYE), label: t('Lawn'), type: 'lawn' }; }
  if (r.type === 'room') { const rm = roomByKey(r.room); if (rm) { const c = roomCenter(rm); return { point: new V3(c[0], c[1], rm.z0 + SG.EYE), label: roomName(rm.guid, rm.label), type: 'room', room: rm }; } }
  if ((r.type === 'walker' || !r.type) && isWalking()) { const p = PH.hand(); return { point: p, label: t('You (in first person)'), type: 'walker' }; }
  const rm = defaultRoom(); if (!rm) return { point: new V3(5, 5, 1.3), label: '?', type: 'point' };
  const c = roomCenter(rm); return { point: new V3(c[0], c[1], rm.z0 + SG.EYE), label: roomName(rm.guid, rm.label), type: 'room', room: rm };
}
export function setReceiver(r) { U.recv = r; if (U.panel) render(); app.emit('signals', { what: 'receiver' }); return receiver().label; }

// ---------- colours ----------
const VIR = [[68, 1, 84], [59, 82, 139], [33, 144, 141], [93, 200, 99], [253, 231, 37]];
const viridis = k => { k = clamp(k, 0, 1) * 4; const i = Math.min(3, Math.floor(k)), f = k - i; return VIR[i].map((c, j) => Math.round(c + (VIR[i + 1][j] - c) * f)); };
const rgbCss = c => `rgb(${c[0]},${c[1]},${c[2]})`;
function colourOf(Q, v) {
  let k = (v - Q.min) / (Q.max - Q.min); if (Q.invert) k = 1 - k;
  if (Q.kind === 'bars' || Q.kind === 'tech') k = Math.round(clamp(k, 0, 1) * (Q.max - Q.min)) / (Q.max - Q.min);
  return viridis(k);
}
export function qLabel(Q) {
  const [k, a, b] = Q.id.split(':'), net = SG.params().networks.find(n => n.id === a), nn = net ? NETNAME(net) : '';
  if (Q.id === 'bars:best') return t('Best of the three networks: bars');
  if (k === 'bars' && net) return t('{net}: bars of the serving band', { net: nn });
  if (k === 'tech') return t('{net}: serving technology', { net: nn });
  if (k === 'rsrp') { const bd = net && net.bands.find(x => x.id === b); return t('{net}: {band} RSRP', { net: nn, band: bd ? bd.tech + ' ' + (bd.mhz >= 1000 ? bd.mhz / 1000 + ' GHz' : bd.mhz + ' MHz') : b }); }
  return { 'wifi:rssi': t('Wi-Fi: strongest signal (RSSI)'), 'wifi:bars': t('Wi-Fi: bars'), 'fm:field': t('FM radio: field strength'), 'dab:field': t('DAB+ radio: field strength'), 'gnss:tracked': t('GPS and Galileo: satellites tracked'), 'gnss:hdop': t('GPS and Galileo: HDOP') }[Q.id] || Q.label;
}
const unitOf = Q => (Q.unit === 'bars' ? t('bars') : Q.unit === 'satellites' ? t('satellites') : Q.unit);
const quantities = () => SG.QUANTITIES().map(Q => ({ id: Q.id, label: qLabel(Q), unit: Q.unit, min: Q.min, max: Q.max, kind: Q.kind }));
function valueText(Q, v) {
  if (v == null || !Number.isFinite(v)) return '–';
  if (Q.kind === 'tech') return [t('no service'), '2G', '4G', '5G'][Math.round(v)];
  if (Q.kind === 'bars') return barsWord(Math.round(v));
  return nf(v, Q.kind === 'dop' ? 1 : 0) + (Q.unit ? ' ' + unitOf(Q) : '');
}

// ---------- the heat map: one textured plane ----------
function disposeOv() {
  const o = U.ov; if (!o) return;
  if (o.mesh) { app.scene.remove(o.mesh); o.mesh.geometry.dispose(); o.mesh.material.map.dispose(); o.mesh.material.dispose(); }
  if (o.xrayWas === false && app.svc && app.svc.isXray()) app.svc.setXray(false);
  removeEventListener('keydown', onOvKey, true);
  if (o.ptr) { app.renderer.domElement.removeEventListener('pointermove', o.ptr); app.renderer.domElement.removeEventListener('pointerleave', hideTip); app.renderer.domElement.removeEventListener('click', o.clk); }
  U.ov = null;
}
function onOvKey() {}
function ensureMesh(o, g) {
  if (o.mesh && o.gridKey === g.key) return;
  if (o.mesh) { app.scene.remove(o.mesh); o.mesh.geometry.dispose(); o.mesh.material.map.dispose(); o.mesh.material.dispose(); }
  const cv = document.createElement('canvas'); cv.width = g.w; cv.height = g.h;
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.magFilter = THREE.NearestFilter; tex.minFilter = THREE.NearestFilter; tex.generateMipmaps = false;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(g.w * g.cell, g.h * g.cell), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.8, depthWrite: false, toneMapped: false, fog: false }));
  mesh.position.set(g.x0 + g.w * g.cell / 2, g.y0 + g.h * g.cell / 2, g.floorZ + 0.05); mesh.renderOrder = 6; mesh.frustumCulled = false; mesh.raycast = () => {}; mesh.name = 'signalsOverlay';
  app.scene.add(mesh); Object.assign(o, { mesh, canvas: cv, ctx: cv.getContext('2d'), img: new ImageData(g.w, g.h), gridKey: g.key, z: g.floorZ + 0.05 });
}
let paintT = 0;
function schedulePaint() { if (paintT) return; paintT = setTimeout(() => { paintT = 0; paintOv(); }, 70); }
function paintOv() {
  const o = U.ov; if (!o) return; const m = SG.mapState(o.q, o.storey), Q = SG.quantityById(o.q); if (!m || !Q) return;
  const g = m.grid; ensureMesh(o, g);
  const d = o.img.data; d.fill(0);
  for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) {
    const idx = j * g.w + i, v = m.values[idx]; if (g.kind[idx] === 0 || !Number.isFinite(v)) continue;
    const c = colourOf(Q, v), p = ((g.h - 1 - j) * g.w + i) * 4; d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2]; d[p + 3] = 255;
  }
  o.ctx.putImageData(o.img, 0, 0); o.mesh.material.map.needsUpdate = true; o.progress = m.progress; o.done = m.done;
  updateLegend(); app.requestRender();
}
export function overlay(q, opts = {}) {
  if (q == null || q === false || q === 'off') { const had = !!U.ov; disposeOv(); hideTip(); if (U.legend) U.legend.hidden = true; app.requestRender(); if (had) app.emit('signals', { what: 'overlay', quantity: null }); if (U.panel) render(); return null; }
  const Q = SG.quantityById(q); if (!Q) throw new Error('Unknown quantity "' + q + '". Known: ' + SG.QUANTITIES().map(x => x.id).join(', ') + '.');
  ensureCss();
  const storey = opts.storey != null ? +opts.storey : (isWalking() ? (app.walk.info().storey || 0) : U.mapStorey);
  if (!SG.storeysInfo().some(s => s.storey === storey)) throw new Error('No storey ' + storey + '.');
  U.mapStorey = storey;
  if (app.statevars && app.statevars.colouring && app.statevars.colouring()) app.statevars.colourBy(null);   // one overlay at a time
  if (U.ov) { const old = U.ov; U.ov = null; if (old.mesh) { app.scene.remove(old.mesh); old.mesh.geometry.dispose(); old.mesh.material.map.dispose(); old.mesh.material.dispose(); } old.xrayKeep = old.xrayWas; U.keepX = old.xrayWas; if (old.ptr) { app.renderer.domElement.removeEventListener('pointermove', old.ptr); app.renderer.domElement.removeEventListener('pointerleave', hideTip); app.renderer.domElement.removeEventListener('click', old.clk); } }
  const o = U.ov = { q, storey, mesh: null, progress: 0, done: false, xrayWas: U.keepX }; U.keepX = undefined;
  if (o.xrayWas === undefined && app.mode !== 'walk' && app.svc && !app.svc.isXray()) { o.xrayWas = false; app.svc.setXray(true); }   // orbit: the walls turn translucent so the floor can be seen
  o.ptr = e => hoverCell(e); o.clk = e => clickCell(e);
  const dom = app.renderer.domElement; dom.addEventListener('pointermove', o.ptr); dom.addEventListener('pointerleave', hideTip); dom.addEventListener('click', o.clk);
  ensureStateVarsSoon();
  const p = SG.map(q, storey).then(m => { schedulePaint(); return m; });
  app.emit('signals', { what: 'overlay', quantity: q, storey });
  schedulePaint(); if (U.panel) render();
  return p;
}
function onMap(e) { if (U.ov && e.what === 'map' && e.quantity === U.ov.q && e.storey === U.ov.storey) schedulePaint(); if (U.panel && U.tab === 'map' && e.what === 'map') updateMapStatus(); }
let rebuildT = 0;
function onWorldChange(slow) {   // a window opened, the router off, the time moved: the map is computed again, in place (old values stay on screen until replaced)
  if (!U.ov && !U.panel) return;
  clearTimeout(rebuildT); rebuildT = setTimeout(() => {
    if (U.ov) SG.map(U.ov.q, U.ov.storey).then(() => schedulePaint());
    if (U.panel && U.tab === 'here') renderHere();
    if (U.sv) refreshRoomMaps();
  }, slow ? 900 : 150);
}

// hover and click on a cell
const _ray = new THREE.Raycaster(), _pl = new THREE.Plane(new V3(0, 0, 1), 0), _pt = new V3();
function cellAt(e) {
  const o = U.ov; if (!o || !o.mesh) return null; const m = SG.mapState(o.q, o.storey); if (!m) return null;
  const dom = app.renderer.domElement, r = dom.getBoundingClientRect(); if (!r.width) return null;
  _ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1)), app.camera);
  _pl.constant = -o.z; if (!_ray.ray.intersectPlane(_pl, _pt)) return null;
  const g = m.grid, i = Math.floor((_pt.x - g.x0) / g.cell), j = Math.floor((_pt.y - g.y0) / g.cell);
  if (i < 0 || j < 0 || i >= g.w || j >= g.h) return null; const idx = j * g.w + i; if (g.kind[idx] === 0) return null;
  return { i, j, idx, x: g.x0 + (i + 0.5) * g.cell, y: g.y0 + (j + 0.5) * g.cell, v: m.values[idx], g, Q: SG.quantityById(o.q) };
}
function tipEl() { if (!U.tip) { U.tip = document.createElement('div'); U.tip.id = 'sigTip'; U.tip.hidden = true; U.tip.setAttribute('role', 'status'); (document.getElementById('stage') || document.body).appendChild(U.tip); } return U.tip; }
function hideTip() { if (U.tip) U.tip.hidden = true; }
function cellText(c) {
  const room = SG.roomAt(c.x, c.y, c.g.z), rs = room ? roomName(room.guid, room.label) : t('Outside');
  return rs + ' · ' + qLabel(c.Q) + ': ' + valueText(c.Q, c.v) + ' · ' + SIMW().toLowerCase();
}
function hoverCell(e) {
  const now = performance.now(); if (now - U.hover < 60) return; U.hover = now;
  const c = cellAt(e), tp = tipEl(); if (!c) { tp.hidden = true; return; }
  const st = document.getElementById('stage').getBoundingClientRect();
  tp.textContent = cellText(c); tp.hidden = false; tp.style.left = clamp(e.clientX - st.left + 14, 4, st.width - 260) + 'px'; tp.style.top = clamp(e.clientY - st.top + 14, 4, st.height - 40) + 'px';
}
function clickCell(e) {
  const c = cellAt(e); if (!c) return;
  U.recv = { type: 'point', point: [c.x, c.y, c.g.z], label: t('cell') + ' (' + nf(c.x, 1) + ', ' + nf(c.y, 1) + ')' }; U.pinned = cellText(c);
  if (app.notify) app.notify(U.pinned, { ms: 4000 });
  if (U.panel) render();
}

// the legend chip (a small floating label while an overlay is on)
function updateLegend() {
  const o = U.ov; if (!o) return; const Q = SG.quantityById(o.q); if (!Q) return;
  if (!U.legend) {
    const el = document.createElement('div'); el.id = 'sigLegend'; el.setAttribute('role', 'group'); (document.getElementById('stage') || document.body).appendChild(el); U.legend = el;
    el.addEventListener('click', e => { if (e.target.closest('[data-x]')) overlay(null); else openPanel('map'); });
  }
  const n = 5, stops = Array.from({ length: n }, (_, i) => rgbCss(colourOf(Q, Q.min + (Q.max - Q.min) * (Q.invert ? 1 - i / (n - 1) : i / (n - 1))))).join(',');
  const lo = Q.kind === 'bars' ? '0' : nf(Q.invert ? Q.max : Q.min, Q.kind === 'dop' ? 1 : 0), hi = Q.kind === 'bars' ? '4' : nf(Q.invert ? Q.min : Q.max, Q.kind === 'dop' ? 1 : 0);
  U.legend.hidden = false;
  U.legend.innerHTML = `<div class="sl-h"><b>${esc(qLabel(Q))}</b><button type="button" data-x aria-label="${esc(t('Close'))}">×</button></div><div class="sl-bar" style="background:linear-gradient(90deg,${stops})"></div><div class="sl-s"><span>${esc(lo)}</span><span>${esc(unitOf(Q))}</span><span>${esc(hi)}</span></div><div class="sl-t">${esc(SIMW())} · ${esc(storeyName(o.storey, o.storey ? t('Upper floor') : t('Ground floor')))}${o.done ? '' : ' · ' + Math.round((o.progress || 0) * 100) + ' %'}</div>`;
}

// ---------- state variables of the rooms (registered when the signals are first used) ----------
const SV = [
  { id: 'signal-mobile-bars', q: 'bars:best', en: 'Mobile signal (best network, simulated)', es: 'Señal móvil (mejor red, simulada)', de: 'Mobilfunksignal (bestes Netz, simuliert)', unit: 'bars', lv: [['none', 'ninguna', 'kein', -100, 0.5], ['weak', 'débil', 'schwach', 0.5, 1.5], ['fair', 'aceptable', 'mäßig', 1.5, 2.5], ['good', 'buena', 'gut', 2.5, 3.5], ['excellent', 'excelente', 'ausgezeichnet', 3.5, 100]] },
  { id: 'signal-wifi-bars', q: 'wifi:bars', en: 'Wi-Fi signal (simulated)', es: 'Señal Wi-Fi (simulada)', de: 'WLAN-Signal (simuliert)', unit: 'bars', lv: [['none', 'ninguna', 'kein', -100, 0.5], ['weak', 'débil', 'schwach', 0.5, 1.5], ['fair', 'aceptable', 'mäßig', 1.5, 2.5], ['good', 'buena', 'gut', 2.5, 3.5], ['excellent', 'excelente', 'ausgezeichnet', 3.5, 100]] },
  { id: 'signal-gps-satellites', q: 'gnss:tracked', en: 'GPS availability (satellites tracked, simulated)', es: 'Disponibilidad GPS (satélites seguidos, simulada)', de: 'GPS-Verfügbarkeit (verfolgte Satelliten, simuliert)', unit: 'satellites', lv: [['no fix', 'sin posición', 'keine Position', -100, 3.5], ['poor', 'pobre', 'schlecht', 3.5, 8.5], ['good', 'buena', 'gut', 8.5, 100]] },
];
const SVTXT = { none: 'none', weak: 'weak', fair: 'fair', good: 'good', excellent: 'excellent', 'no fix': 'no fix', poor: 'poor' };
function svDefs() {
  const cols3 = ['#440154', '#21908d', '#fde725'], cols5 = ['#440154', '#3b528b', '#21908d', '#5dc863', '#fde725'];
  return SV.map(s => ({
    id: s.id, label: s.en, labels: { en: s.en, es: s.es, de: s.de }, variableKind: 'numeric', appliesTo: { kind: 'room' }, quantity: 'Count', unit: s.unit === 'bars' ? 'NUM' : 'NUM', unitLabel: s.unit, min: 0, max: s.unit === 'bars' ? 4 : 50, step: 1, setBy: 'simulation', default: 0,
    description: 'SIMULATED: the median over the room\'s 0.5 m cells of a coverage map computed from assumed transmitters (signals.js), not measured.',
    levels: s.lv.map((l, i) => ({ id: s.id + '-' + l[0].replace(' ', '-'), order: i + 1, label: l[0], min: l[3], max: l[4], color: (s.lv.length === 3 ? cols3 : cols5)[i], labels: { en: l[0], es: l[1], de: l[2] } })),
    live: tid => roomValue(s.id, tid), liveBy: 'signals',
  }));
}
function ensureStateVars() {
  if (U.sv || !app.statevars || !app.statevars.register) return; U.sv = true;
  try { app.statevars.register(svDefs()); } catch (e) { console.warn('[signals] state variables', e); U.sv = false; return; }
  refreshRoomMaps(true);
}
const ensureStateVarsSoon = () => { try { ensureStateVars(); } catch { /* no state variables */ } };
export function roomValue(vid, guid) {
  const s = SV.find(x => x.id === vid); if (!s) return null;
  const v = SG.roomMedian(s.q, guid); if (v == null) { refreshRoomMaps(); return null; }
  return Math.round(v);
}
let svRunning = false;
function refreshRoomMaps(first) {
  if (svRunning) return; svRunning = true;
  const sts = SG.storeysInfo().map(s => s.storey);
  (async () => { try { for (const s of SV) for (const st of sts) await SG.map(s.q, st, { indoor: true }); } catch (e) { console.warn('[signals] room maps', e); } svRunning = false; U.svRev++; app.emit('values', { source: 'signals', count: SV.length }); })();
}

// ---------- probes: fixed phones left on a surface (the hotbar's own placing does not know the phone) ----------
const probeGroup = new THREE.Group(); probeGroup.name = 'signalsProbes';
export function addProbe(o = {}) {
  let point = o.point, normal = o.normal;
  if (!point) {
    try { const S = app.tools && app.tools.samples, ray = app.tools && app.tools.aimRay && app.tools.aimRay(); const h = S && ray ? S.cast(ray.origin, ray.dir, 6) : null; if (h && h.kind !== 'ground') { point = h.point.toArray(); normal = h.normal.toArray(); } } catch { /* no aim */ }
    if (!point) { const p = receiver().point; point = [p.x, p.y, p.z - 0.4]; normal = [0, 0, 1]; }
  }
  const pr = { id: 'probe-' + (++U.probeSeq), name: o.name || t('Probe {n}', { n: U.probeSeq }), point: point.map(v => +(+v).toFixed(3)), normal: normal || [0, 0, 1] };
  const g = new THREE.Group(), body = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.01, 0.145), new THREE.MeshStandardMaterial({ color: 0x20252c, roughness: 0.4, metalness: 0.4 })), scr = new THREE.Mesh(new THREE.PlaneGeometry(0.062, 0.13), new THREE.MeshBasicMaterial({ color: 0x1f6f8f, toneMapped: false }));
  scr.rotation.x = -Math.PI / 2; scr.position.y = 0.0056; g.add(body, scr);
  const n = new V3(...pr.normal).normalize(); g.position.set(...pr.point).addScaledVector(n, 0.012); g.quaternion.setFromUnitVectors(new V3(0, 1, 0), n);
  probeGroup.add(g); pr.obj = g; if (!probeGroup.parent) app.scene.add(probeGroup);
  U.probes.push(pr); app.requestRender(); if (U.panel) render(); app.emit('signals', { what: 'probe', id: pr.id }); return { id: pr.id, name: pr.name, point: pr.point };
}
export function removeProbe(id) {
  const i = U.probes.findIndex(p => p.id === id); if (i < 0) return false;
  const [p] = U.probes.splice(i, 1); probeGroup.remove(p.obj); p.obj.traverse(x => { if (x.geometry) x.geometry.dispose(); if (x.material) x.material.dispose(); });
  app.requestRender(); if (U.panel) render(); return true;
}
export const probes = () => U.probes.map(p => ({ id: p.id, name: p.name, point: p.point.slice() }));
export const clearProbes = () => { for (const p of [...U.probes]) removeProbe(p.id); };
const probeRes = (p, what) => SG.at(new V3(p.point[0], p.point[1], p.point[2] + 0.05), { what });

// ---------- readings ----------
function registerReadings() {
  if (!app.readings || !app.readings.register || U.regs.includes('rd')) return; U.regs.push('rd');
  const sim = () => { try { const r = SG.at(receiver().point), n = r.sim; return { r, n }; } catch { return null; } };
  app.readings.register({ id: 'signals-here', type: 'instrument', name: () => t('Signals here (simulated)') + ' · ' + receiver().label, series: () => {
    const c = (key, label, f) => ({ kind: 'chip', key, label, get: () => { const x = sim(); return x ? f(x.r, x.n) : { text: '–', tone: 'off' }; } });
    return [
      c('mobile', t('Mobile'), (r, n) => ({ text: n.serving ? NETNAME(n) + ' ' + PH.bandText(n.serving) + ' ' + nf(n.serving.rsrp) + ' dBm' : t('No service'), tone: n.serving ? 'on' : 'bad' })),
      c('wifi', 'Wi-Fi', r => ({ text: r.wifi.serving ? nf(r.wifi.serving.rssi) + ' dBm' + (r.wifi.serving.internet ? '' : ' · ' + t('no internet')) : t('no network'), tone: r.wifi.serving ? 'on' : 'bad' })),
      c('gps', 'GPS', r => ({ text: r.gnss.fix ? r.gnss.tracked + ' · ±' + nf(r.gnss.errH) + ' m' : t('no fix'), tone: r.gnss.fix ? 'on' : 'bad' })),
      c('fm', 'FM · DAB', r => ({ text: r.radio.fm.quality + ' · ' + r.radio.dab.quality, tone: r.radio.fm.quality === 'none' ? 'bad' : 'on' })),
    ];
  } });
}

// ---------- the panel ----------
const CSS = `#sigPanel{position:absolute;right:10px;top:56px;width:min(440px,calc(100% - 20px));max-height:calc(100% - 110px);overflow:auto;z-index:12;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);color:var(--ink);font-size:12px;padding:8px 10px}
#sigPanel[hidden]{display:none}
#sigPanel h4{margin:0 0 4px;font-size:14px;display:flex;justify-content:space-between;align-items:center;gap:6px}
#sigPanel .sg-sim{display:inline-block;font-size:10px;font-weight:800;letter-spacing:.06em;color:#3a2a00;background:#ffcb3d;border-radius:4px;padding:1px 6px;margin-left:6px;vertical-align:middle}
#sigPanel .sg-honest{margin:2px 0 8px;padding:6px 8px;border-left:3px solid #ffcb3d;background:var(--s2);color:var(--ink2);line-height:1.35}
#sigPanel .sg-tabs{display:flex;gap:4px;margin-bottom:8px;border-bottom:1px solid var(--line)}
#sigPanel .sg-tabs button{border:0;background:none;color:var(--ink2);padding:5px 9px;font:inherit;font-weight:600;border-bottom:2px solid transparent;cursor:pointer}
#sigPanel .sg-tabs button[aria-selected=true]{color:var(--ink);border-bottom-color:var(--accent,#4aa3ff)}
#sigPanel h5{margin:10px 0 3px;font-size:12px;color:var(--ink2);text-transform:uppercase;letter-spacing:.04em}
#sigPanel table{width:100%;border-collapse:collapse;margin-bottom:4px}
#sigPanel td,#sigPanel th{padding:2px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
#sigPanel td.n,#sigPanel th.n{text-align:right;white-space:nowrap}
#sigPanel td.p{color:var(--ink2);font-size:11px}
#sigPanel .sg-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:4px 0}
#sigPanel select,#sigPanel input[type=number],#sigPanel input[type=text]{background:var(--s2);color:var(--ink);border:1px solid var(--line2);border-radius:5px;padding:2px 4px;font:inherit}
#sigPanel input[type=number]{width:70px}
#sigPanel .btn{border:1px solid var(--line2);background:var(--s2);color:var(--ink);border-radius:5px;padding:3px 8px;font:inherit;cursor:pointer}
#sigPanel .note{color:var(--ink2);margin:2px 0}
#sigPanel .sg-bar{height:8px;border-radius:4px;background:var(--line);overflow:hidden}#sigPanel .sg-bar>i{display:block;height:100%;background:var(--accent,#4aa3ff)}
#sigPanel canvas{max-width:100%;border-radius:6px}
#sigPanel .sg-b{display:inline-block;min-width:2.6em;text-align:center;border-radius:4px;padding:0 4px;font-weight:700;color:#111}
#sigLegend{position:absolute;left:10px;top:10px;z-index:9;background:var(--overlay);border:1px solid var(--line);border-radius:8px;padding:5px 8px;font-size:12px;width:min(230px,calc(100% - 24px));cursor:pointer;backdrop-filter:blur(6px);color:var(--ink)}
#sigLegend[hidden]{display:none}#sigLegend .sl-h{display:flex;justify-content:space-between;gap:6px;align-items:center}#sigLegend button{border:0;background:none;color:var(--ink);font-size:16px;cursor:pointer}
#sigLegend .sl-bar{height:9px;border-radius:3px;margin:4px 0 2px}#sigLegend .sl-s{display:flex;justify-content:space-between;color:var(--ink2);font-size:11px}#sigLegend .sl-t{color:#ffcb3d;font-size:11px;font-weight:700;margin-top:2px}
#sigTip{position:absolute;z-index:13;pointer-events:none;background:rgba(7,18,26,.9);color:#eaf6ff;border:1px solid #7fe3ff;border-radius:6px;padding:3px 8px;font:600 12px system-ui,sans-serif;max-width:250px}#sigTip[hidden]{display:none}`;
function ensureCss() { if (document.getElementById('signalsStyle')) return; const s = document.createElement('style'); s.id = 'signalsStyle'; s.textContent = CSS; document.head.appendChild(s); }
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) { if (v == null || v === false) continue; if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'style') e.style.cssText = v; else e.setAttribute(k, v === true ? '' : v); }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const badge = (n, label) => h('span', { class: 'sg-b', style: `background:${rgbCss(viridis(n / 4))};${n <= 1 ? 'color:#fff' : ''}` }, label || String(n));
function pathText(list) {
  if (!list || !list.length) return t('nothing in the way');
  return list.slice(0, 4).map(c => { const n = app.nodeByGuid.get(c.guid); const nm = n ? elemName(n) : c.name; return c.note === 'open' ? t('{name} (open)', { name: nm }) : nm + ' ' + nf(c.db) + ' dB'; }).join(' · ');
}
export function openPanel(tab) {
  ensureCss(); ensureStateVarsSoon(); registerReadings();
  if (tab) U.tab = tab;
  if (!U.panel) {
    const p = h('div', { id: 'sigPanel', role: 'dialog', 'aria-label': t('Signals (simulated)') }); p.addEventListener('pointerdown', e => e.stopPropagation());
    (document.getElementById('stage') || document.body).appendChild(p); U.panel = p;
  }
  U.panel.hidden = false; render(); app.emit('signals', { what: 'panel', open: true });
  return U.panel;
}
export function closePanel() { if (U.panel) U.panel.hidden = true; app.emit('signals', { what: 'panel', open: false }); }
export const panelOpen = () => !!(U.panel && !U.panel.hidden);
function render() {
  if (!U.panel || U.panel.hidden) return;
  const keep = U.panel.scrollTop;
  U.panel.replaceChildren(
    h('h4', null, h('span', null, t('Signals'), h('span', { class: 'sg-sim' }, SIMW())), h('button', { type: 'button', class: 'btn', 'aria-label': t('Close'), onclick: closePanel }, '×')),
    h('p', { class: 'sg-honest' }, t('Everything here is SIMULATED from stated assumptions: invented networks and transmitters (no real operator, no real site), typical building losses, a nominal satellite constellation. No coverage was measured. The one real computation is the satellite geometry and which walls, roof and glass a straight path crosses.')),
    h('div', { class: 'sg-tabs', role: 'tablist' }, ...[['here', t('Here')], ['map', t('Map')], ['assume', t('Assumptions')]].map(([k, l]) => h('button', { type: 'button', role: 'tab', 'aria-selected': U.tab === k ? 'true' : 'false', onclick: () => { U.tab = k; render(); } }, l))),
    h('div', { id: 'sigBody' }));
  if (U.tab === 'here') renderHere(); else if (U.tab === 'map') renderMap(); else renderAssume();
  U.panel.scrollTop = keep;
}
const body = () => document.getElementById('sigBody');
function recvSelect() {
  const sel = h('select', { 'aria-label': t('Where') }), cur = receiver();
  const opts = []; if (isWalking()) opts.push(['walker', t('You (in first person)')]);
  opts.push(['lawn', t('Lawn')]); for (const r of roomsList()) opts.push(['room:' + r.guid, roomName(r.guid, r.label)]);
  const curKey = U.recv && U.recv.type === 'room' ? 'room:' + cur.room.guid : (U.recv && U.recv.type === 'lawn') ? 'lawn' : (U.recv && U.recv.type === 'point') ? 'point' : (cur.type === 'walker' ? 'walker' : cur.room ? 'room:' + cur.room.guid : 'lawn');
  if (curKey === 'point') opts.unshift(['point', cur.label]);
  for (const [v, l] of opts) { const o = h('option', { value: v }, l); if (v === curKey) o.selected = true; sel.append(o); }
  sel.onchange = () => { const v = sel.value; if (v === 'walker') U.recv = { type: 'walker' }; else if (v === 'lawn') U.recv = { type: 'lawn' }; else if (v.startsWith('room:')) U.recv = { type: 'room', room: v.slice(5) }; render(); };
  return sel;
}
function renderHere() {
  const b = body(); if (!b) return; const rc = receiver(), res = SG.at(rc.point);
  const rows = [];
  for (const n of res.mobile) {
    rows.push(h('tr', null, h('th', { colspan: 5 }, NETNAME(n) + (n.id === SG.params().simNetwork ? ' ★ ' + t('your SIM') : '') + ' · ' + t('{d} km to the assumed mast, bearing {b}°', { d: nf(n.distanceM / 1000, 1), b: nf(n.bearing) }))));
    for (const bd of n.bands) rows.push(h('tr', { style: bd.on ? '' : 'opacity:.45' }, h('td', null, (n.serving && n.serving.id === bd.id ? '▶ ' : '') + PH.bandText(bd)), h('td', { class: 'n' }, nf(bd.rsrp) + ' dBm'), h('td', { class: 'n' }, nf(bd.sinr) + ' dB'), h('td', null, badge(bd.bars, String(bd.bars))), h('td', { class: 'n' }, nf(bd.mbps, bd.mbps < 10 ? 1 : 0) + ' Mbit/s')), h('tr', null, h('td', { class: 'p', colspan: 5 }, t('through: {list}', { list: pathText(bd.crosses) }))));
  }
  const wf = res.wifi, wrows = [];
  for (const a of wf.aps) for (const bd of a.bands) wrows.push(h('tr', { style: a.powered ? '' : 'opacity:.45' }, h('td', null, (wf.serving && wf.serving.ap === a.id && wf.serving.band === bd.band ? '▶ ' : '') + bd.ssid), h('td', { class: 'n' }, a.powered ? nf(bd.rssi) + ' dBm' : t('off')), h('td', { class: 'n' }, a.powered ? nf(bd.mbps) + ' Mbit/s' : ''), h('td', { class: 'p' }, t('{n} m, walls {w} dB', { n: nf(a.distance, 1), w: nf(bd.wallDb) }))));
  const g = res.gnss, cv = h('canvas', { width: 220, height: 220, 'aria-label': t('Sky plot (simulated)') });
  const c2 = cv.getContext('2d'); c2.fillStyle = '#0b1620'; c2.fillRect(0, 0, 220, 220); PH.paintSkyPlot(c2, res, rc.point, 110, 110, 92);
  const fm = res.radio.fm, dab = res.radio.dab, W = (k, v) => v;
  b.replaceChildren(
    h('div', { class: 'sg-row' }, h('label', null, t('Where'), ' ', recvSelect()), h('button', { type: 'button', class: 'btn', onclick: () => { addProbe(); } }, t('Leave a phone here')), h('button', { type: 'button', class: 'btn', onclick: () => { if (app.readings) { registerReadings(); app.readings.open('signals-here'); } } }, t('Readings')), h('button', { type: 'button', class: 'btn', onclick: () => { U.recv = null; render(); } }, t('Reset place'))),
    h('p', { class: 'note' }, (res.room ? roomName(res.roomId, res.room) : t('Outside')) + ' · ' + t('receiver at {z} m', { z: nf(res.point[2], 1) }) + ' · ' + t('{n} rays in {ms} ms', { n: res.cost.rays, ms: nf(res.cost.ms) }) + (U.pinned ? ' · ' + U.pinned : '')),
    h('h5', null, t('Mobile networks (4G, 5G, 2G)')), h('table', null, h('thead', null, h('tr', null, h('th', null, t('Band')), h('th', { class: 'n' }, 'RSRP'), h('th', { class: 'n' }, 'SINR'), h('th', null, t('Bars')), h('th', { class: 'n' }, t('Indicative rate')))), h('tbody', null, rows)),
    h('h5', null, 'Wi-Fi'), h('table', null, h('tbody', null, wrows.length ? wrows : h('tr', null, h('td', null, t('no access point is on'))))),
    h('p', { class: 'note' }, wf.serving ? (wf.serving.internet ? t('connected to {ap}: internet yes', { ap: wf.serving.ssid }) : t('connected to {ap}: no internet ({why})', { ap: wf.serving.ssid, why: t(wf.serving.why) })) : t('not connected: no Wi-Fi network in reach')),
    h('h5', null, t('Broadcast radio')), h('table', null, h('tbody', null,
      h('tr', null, h('td', null, fm.name + ' · ' + nf(fm.mhz, 1) + ' MHz'), h('td', { class: 'n' }, nf(fm.fieldDbuvm) + ' dBµV/m'), h('td', null, h('b', null, { stereo: t('STEREO'), mono: t('MONO'), noisy: t('NOISY'), none: t('NO SIGNAL') }[fm.quality]))),
      h('tr', null, h('td', null, dab.name + ' · ' + nf(dab.mhz, 1) + ' MHz'), h('td', { class: 'n' }, nf(dab.fieldDbuvm) + ' dBµV/m'), h('td', null, h('b', null, { fine: t('FINE'), dropouts: t('DROP-OUTS') + ' ' + dab.dropoutPct + ' %', none: t('NO SIGNAL') }[dab.quality]))))),
    h('h5', null, t('Satellite navigation (nominal constellation)')),
    h('div', { class: 'sg-row' }, cv, h('div', null,
      h('div', null, t('{a} tracked of {b} above the mask', { a: g.tracked, b: g.visible })), h('div', null, g.fix ? 'HDOP ' + nf(g.dop.hdop, 1) + ' · PDOP ' + nf(g.dop.pdop, 1) + ' · VDOP ' + nf(g.dop.vdop, 1) : t('no fix')),
      h('div', null, g.fix ? t('estimated error ±{h} m horizontal, ±{v} m vertical', { h: nf(g.errH), v: nf(g.errV) }) : ''), h('div', { class: 'note' }, t('mean loss on tracked satellites: {n} dB', { n: nf(g.meanLossDb) })), h('div', { class: 'note' }, t('GPS ring, Galileo square; green: strong, amber: weak, grey: lost; red sectors: sky blocked by the house'))
    )),
    U.probes.length ? h('div', null, h('h5', null, t('Left phones')), h('table', null, h('tbody', null, U.probes.map(p => { const r = probeRes(p, ['mobile', 'wifi', 'gnss']), n = r.sim; return h('tr', null, h('td', null, p.name), h('td', null, n.serving ? PH.bandText(n.serving) + ' ' + nf(n.serving.rsrp) + ' dBm' : t('No service')), h('td', null, r.wifi.serving ? nf(r.wifi.serving.rssi) + ' dBm' : '–'), h('td', null, r.gnss.tracked + ' ' + t('sat.')), h('td', null, h('button', { type: 'button', class: 'btn', onclick: () => removeProbe(p.id) }, '×'))); })))) : null,
  );
  void W;
}
function renderMap() {
  const b = body(); if (!b) return; const qs = SG.QUANTITIES(), cur = U.ov ? U.ov.q : (U.mapQ || 'bars:A');
  const sel = h('select', { 'aria-label': t('Quantity') });
  const groups = [[t('Mobile networks'), qs.filter(q => /^(bars|tech|rsrp)/.test(q.id))], ['Wi-Fi', qs.filter(q => /^wifi/.test(q.id))], [t('Broadcast radio'), qs.filter(q => /^(fm|dab)/.test(q.id))], [t('Satellite navigation'), qs.filter(q => /^gnss/.test(q.id))]];
  for (const [gl, list] of groups) { const og = h('optgroup', { label: gl }); for (const q of list) { const o = h('option', { value: q.id }, qLabel(q)); if (q.id === cur) o.selected = true; og.append(o); } sel.append(og); }
  const st = h('select', { 'aria-label': t('Storey') }); for (const s of SG.storeysInfo()) { const o = h('option', { value: s.storey }, storeyName(s.storey, s.storey ? t('Upper floor') : t('Ground floor'))); if (s.storey === (U.ov ? U.ov.storey : U.mapStorey)) o.selected = true; st.append(o); }
  sel.onchange = () => { U.mapQ = sel.value; if (U.ov) overlay(sel.value, { storey: +st.value }); };
  st.onchange = () => { U.mapStorey = +st.value; if (U.ov) overlay(U.ov.q, { storey: +st.value }); };
  const stat = h('p', { class: 'note', id: 'sigMapStat' });
  b.replaceChildren(
    h('p', { class: 'note' }, t('A heat map of the floor in 0.5 m cells (and the garden around the house on the ground floor). It fills in while it is computed and updates when you open a window or switch the router off. Hover or click a cell to read it.')),
    h('div', { class: 'sg-row' }, sel, st), h('div', { class: 'sg-row' },
      h('button', { type: 'button', class: 'btn', onclick: () => { U.mapQ = sel.value; overlay(sel.value, { storey: +st.value }); } }, U.ov ? t('Show again') : t('Show on the floor')), h('button', { type: 'button', class: 'btn', onclick: () => overlay(null) }, t('Hide'))),
    stat, h('div', { class: 'sg-bar' }, h('i', { id: 'sigMapBar', style: 'width:0' })),
    h('p', { class: 'note' }, t('Only one overlay at a time: it replaces a colouring by a state variable. The rooms also carry three simulated state variables (mobile, Wi-Fi, GPS) with the median of their cells: see the States panel.')),
    U.pinned ? h('p', { class: 'note' }, h('b', null, U.pinned)) : null);
  updateMapStatus();
}
function updateMapStatus() {
  const s = document.getElementById('sigMapStat'), bar = document.getElementById('sigMapBar'); if (!s) return;
  if (!U.ov) { s.textContent = t('No overlay is shown.'); if (bar) bar.style.width = '0'; return; }
  const m = SG.mapState(U.ov.q, U.ov.storey), sm = SG.mapSummary(U.ov.q, U.ov.storey), Q = SG.quantityById(U.ov.q);
  if (bar) bar.style.width = Math.round((m ? m.progress : 0) * 100) + '%';
  s.textContent = (m && m.done ? t('done') : t('computing… {p} %', { p: Math.round((m ? m.progress : 0) * 100) })) + (sm && sm.indoorCells ? ' · ' + t('indoors: lowest {a}, median {b}, highest {c}', { a: valueText(Q, sm.min), b: valueText(Q, sm.median), c: valueText(Q, sm.max) }) : '') + (m ? ' · ' + t('{n} cells in {ms} ms', { n: m.cost.cells, ms: m.cost.ms }) : '');
}
function numInput(val, on, step = 1, w) { const i = h('input', { type: 'number', value: val, step, style: w ? 'width:' + w : null }); i.onchange = () => { const v = parseFloat(i.value); if (Number.isFinite(v)) on(v); }; return i; }
function renderAssume() {
  const b = body(); if (!b) return; const A = SG.assumptions(), P = SG.params(), tied = SG.tiedSites();
  const net = A.transmitters.map(n => h('div', null,
    h('div', { class: 'sg-row' }, h('b', null, NETNAME(n)), h('span', { class: 'note' }, t(n.site)), h('label', null, t('bearing'), ' ', numInput(n.bearing, v => SG.setParams({ networks: [{ id: n.id, bearing: v }] }), 1, '62px'), '°'), h('label', null, t('distance'), ' ', numInput(n.distanceM, v => SG.setParams({ networks: [{ id: n.id, distanceM: v }] }), 50, '70px'), ' m'), h('label', null, t('clutter'), ' ', numInput(n.clutterDb, v => SG.setParams({ networks: [{ id: n.id, clutterDb: v }] }), 1, '52px'), ' dB')),
    h('table', null, h('tbody', null, n.bands.map(bd => h('tr', null, h('td', null, h('label', null, h('input', { type: 'checkbox', checked: bd.on !== false, onchange: e => SG.setParams({ networks: [{ id: n.id, bands: [{ id: bd.id, on: e.target.checked }] }] }) }), ' ', PH.bandText(bd))), h('td', null, t('{n} MHz wide', { n: bd.bwMhz })), h('td', null, 'EIRP ', numInput(bd.eirpDbm, v => SG.setParams({ networks: [{ id: n.id, bands: [{ id: bd.id, eirpDbm: v }] }] }), 1, '56px'), ' dBm')))))));
  const R = P.radio, fmr = R.fm, dbr = R.dab;
  const glass = ['glass-plain-double', 'glass-double-lowe', 'glass-triple-lowe'].map(k => h('div', { class: 'sg-row' }, h('span', null, t(A.materials.labels.flat[k])), h('label', null, t('loss × {x}', { x: '' }), numInput(P.flatScale[k] == null ? 1 : P.flatScale[k], v => SG.setParams({ flatScale: { [k]: v } }), 0.1, '56px')), h('span', { class: 'note' }, A.materials.flat[k].map((v, i) => nf(v) + '@' + (A.materials.anchorsMhz[i] >= 1000 ? A.materials.anchorsMhz[i] / 1000 + 'G' : A.materials.anchorsMhz[i] + 'M')).join(' '))));
  const diel = Object.keys(A.materials.dielectric).map(k => h('tr', null, h('td', null, t(A.materials.labels.diel[k])), A.materials.dielectric[k].map(v => h('td', { class: 'n' }, nf(v, 2)))));
  const flat = Object.keys(A.materials.flat).map(k => h('tr', null, h('td', null, t(A.materials.labels.flat[k])), A.materials.flat[k].map(v => h('td', { class: 'n' }, nf(v)))));
  const fa = A.materials.anchorsMhz.map(f => (f >= 1000 ? f / 1000 + ' GHz' : f + ' MHz'));
  b.replaceChildren(
    h('p', { class: 'note' }, t('Change an assumption and every number, map and phone screen follows (a what-if). Reset puts the original values back.')),
    h('div', { class: 'sg-row' }, h('label', null, t('The phone\'s SIM'), ' ', (() => { const s = h('select', null, ...P.networks.map(n => { const o = h('option', { value: n.id }, NETNAME(n)); if (n.id === P.simNetwork) o.selected = true; return o; })); s.onchange = () => SG.setParams({ simNetwork: s.value }); return s; })()), h('button', { type: 'button', class: 'btn', onclick: () => { SG.reset(); render(); } }, t('Reset assumptions'))),
    h('h5', null, t('Mobile transmitters (invented)')), ...net,
    h('p', { class: 'note' }, t('RSRP = EIRP − 10 log10(resource elements) + device gain {g} dBi − free-space loss − clutter − tree loss − building loss. Bars: 4 from {a}, 3 from {b}, 2 from {c}, 1 from {d} dBm; the phone camps on 5G 3.6 GHz above {e} dBm, else 5G 700 above {f}, 4G 1800 above {g2}, 4G 800 above {h2}, 2G above {i2}; below {j} dBm no service. Rates: truncated Shannon, 0.6 efficiency, indicative.', { g: P.device.gainDbi, a: A.thresholds.bars.lte[0], b: A.thresholds.bars.lte[1], c: A.thresholds.bars.lte[2], d: A.thresholds.bars.lte[3], e: A.thresholds.select.nr3600, f: A.thresholds.select.nr700, g2: A.thresholds.select.lte1800, h2: A.thresholds.select.lte800, i2: A.thresholds.select.gsm900, j: A.thresholds.floorDbm })),
    h('h5', null, t('Radio transmitters (invented stations)')),
    h('div', { class: 'sg-row' }, h('b', null, fmr.name), h('label', null, 'ERP ', numInput(fmr.erpKw, v => SG.setParams({ radio: { fm: { erpKw: v } } }), 5, '60px'), ' kW'), h('label', null, t('bearing'), ' ', numInput(nf(fmr.bearing, 1), v => SG.setParams({ radio: { fm: { bearing: v } } }), 1, '62px'), '°'), h('label', null, t('distance'), ' ', numInput(fmr.distanceM, v => SG.setParams({ radio: { fm: { distanceM: v } } }), 500, '70px'), ' m'), tied.fm ? h('span', { class: 'note' }, t('tied to the landscape mast')) : null),
    h('div', { class: 'sg-row' }, h('b', null, dbr.name), h('label', null, 'ERP ', numInput(dbr.erpKw, v => SG.setParams({ radio: { dab: { erpKw: v } } }), 1, '60px'), ' kW'), h('label', null, t('bearing'), ' ', numInput(nf(dbr.bearing, 1), v => SG.setParams({ radio: { dab: { bearing: v } } }), 1, '62px'), '°'), h('label', null, t('distance'), ' ', numInput(dbr.distanceM, v => SG.setParams({ radio: { dab: { distanceM: v } } }), 500, '70px'), ' m')),
    h('p', { class: 'note' }, t('Field strength = 106.9 + 10 log10(ERP kW) − 20 log10(d km) − excess {a} dB − portable height {b} dB − building loss. FM: stereo from {c}, mono from {d}, noisy from {e} dBµV/m. DAB+: fine from {f} + {g} dBµV/m, a cliff of ±{g} dB around {f}.', { a: fmr.excessDb, b: fmr.portableDb, c: fmr.stereo, d: fmr.mono, e: fmr.noisy, f: dbr.minDbuv, g: dbr.cliffDb })),
    h('h5', null, t('Wi-Fi and satellites')),
    h('div', { class: 'sg-row' }, h('label', null, h('input', { type: 'checkbox', checked: P.gnss.gps, onchange: e => SG.setParams({ gnss: { gps: e.target.checked } }) }), ' GPS (24)'), h('label', null, h('input', { type: 'checkbox', checked: P.gnss.galileo, onchange: e => SG.setParams({ gnss: { galileo: e.target.checked } }) }), ' Galileo (24)'), h('label', null, t('mask'), ' ', numInput(P.gnss.maskDeg, v => SG.setParams({ gnss: { maskDeg: v } }), 1, '52px'), '°'), h('label', null, t('tracking from'), ' ', numInput(P.gnss.trackCn0, v => SG.setParams({ gnss: { trackCn0: v } }), 1, '52px'), ' dB-Hz')),
    h('p', { class: 'note' }, t('Wi-Fi: EIRP {a} dBm at 2.4 GHz, {b} dBm at 5 GHz, indoor exponent {n}, walls from the same ray casts. GPS and Galileo: a NOMINAL constellation (Walker 24/6/2 at 55°, 24/3/1 at 56°, circular orbits from the sidereal periods), not today\'s broadcast almanac, so single satellites differ from reality; the geometry statistics are right. C/N0 open sky {c} to {d} dB-Hz with elevation; open-air error {u} m (1 sigma) times DOP.', { a: P.wifi.eirp24, b: P.wifi.eirp5, n: P.wifi.n, c: P.gnss.cn0Horizon, d: P.gnss.cn0Zenith, u: P.gnss.uere })),
    h('h5', null, t('Glazing (the data says which glass each window has)')), ...glass,
    h('h5', null, t('Typical losses of building materials')),
    h('p', { class: 'note' }, t('TYPICAL values of the engineering literature (ITU-R P.2040 style plane-wave figures), not measurements of this house. Layers: specific attenuation x thickness / cos(angle of incidence); glazing, doors, frames, PV modules and steel: flat dB per crossing.')),
    h('table', null, h('thead', null, h('tr', null, h('th', null, t('Layered material, dB per cm')), ...['0.8', '1.8', '3.5', '5.5'].map(f => h('th', { class: 'n' }, f + ' GHz')))), h('tbody', null, diel)),
    h('table', null, h('thead', null, h('tr', null, h('th', null, t('Flat loss per crossing, dB')), ...fa.map(f => h('th', { class: 'n' }, f)))), h('tbody', null, flat)),
    h('p', { class: 'note' }, t('Multipath floor: indoors the loss is never more than the best of four side rays plus {a} dB, never more than {b} dB. Fading: ±{c} dB from a spatial hash (repeatable). An open window or door removes its loss; a tilted one keeps 40 %.', { a: P.detourDb, b: P.floorCapDb, c: P.fadingDb })));
}

// ---------- terminal ----------
const pos = a => (Array.isArray(a) ? a : (a && a._ ? a._ : []));
function netTable(io, res) {
  io.table(['', t('Band'), 'RSRP dBm', 'SINR dB', t('Bars'), 'Mbit/s'], res.mobile.flatMap(n => n.bands.map(b => ({ n: NETNAME(n) + (n.serving && n.serving.id === b.id ? ' ▶' : ''), b: PH.bandText(b) + (b.on ? '' : ' (' + t('off') + ')'), r: nf(b.rsrp), s: nf(b.sinr), k: b.bars, m: nf(b.mbps, b.mbps < 10 ? 1 : 0) }))), { keys: ['n', 'b', 'r', 's', 'k', 'm'] });
}
function wifiTable(io, res) {
  const w = res.wifi;
  io.table(['SSID', 'AP', 'RSSI dBm', t('Bars'), 'Mbit/s', t('walls dB')], w.aps.flatMap(a => a.bands.map(b => ({ s: b.ssid, a: a.id + (a.powered ? '' : ' (' + t('off') + ')'), r: a.powered ? nf(b.rssi) : '–', k: a.powered ? b.bars : 0, m: a.powered ? nf(b.mbps) : '–', w: nf(b.wallDb) }))), { keys: ['s', 'a', 'r', 'k', 'm', 'w'] });
  io.text(w.serving ? (w.serving.internet ? t('connected to {ap}: internet yes', { ap: w.serving.ssid }) : t('connected to {ap}: no internet ({why})', { ap: w.serving.ssid, why: t(w.serving.why) })) : t('not connected: no Wi-Fi network in reach'));
}
function gpsBlock(io, res, sky) {
  const g = res.gnss, rc = res.point;
  io.kv([[t('satellites tracked'), g.tracked + ' / ' + g.visible + ' ' + t('above the mask')], ['HDOP / PDOP / VDOP', g.dop ? [g.dop.hdop, g.dop.pdop, g.dop.vdop].join(' / ') : '–'], [t('fix'), g.fix ? t('yes') : t('no')], [t('estimated error'), g.fix ? '±' + g.errH + ' m / ±' + g.errV + ' m' : '–'], [t('mean loss'), g.meanLossDb + ' dB'], [t('position'), (() => { const p = SG.modelToLatLon(rc[0], rc[1]); return nf(p.lat, 6) + ', ' + nf(p.lon, 6); })()]]);
  if (sky) io.table(['id', 'az °', 'el °', 'C/N0', t('state')], g.sats.filter(s => s.visible).sort((a, b) => b.el - a.el).map(s => ({ i: s.id, a: nf(s.az), e: nf(s.el), c: s.cn0 == null ? '–' : nf(s.cn0, 1), s: s.tracked ? t('tracked') : t('lost') })), { keys: ['i', 'a', 'e', 'c', 's'] });
}
function pointFrom(args) {
  const w = pos(args).filter(x => !/^(here|map|panel|params|reset|off|sky)$/i.test(x)); if (!w.length) return receiver();
  const rm = roomByKey(w.join(' ')); if (rm) { const c = roomCenter(rm); return { point: new V3(c[0], c[1], rm.z0 + SG.EYE), label: roomName(rm.guid, rm.label) }; }
  if (/^(lawn|garden|outside|outdoors)$/i.test(w[0])) return { point: new V3(-8, 5, SG.EYE), label: t('Lawn') };
  throw new Error(t('No room "{q}". Rooms: {list}', { q: w.join(' '), list: roomsList().map(r => r.label).join(', ') }));
}
function registerTerminal() {
  const T = app.terminal; if (!T || !T.register || U.regs.includes('term')) return; U.regs.push('term');
  const run = (kind) => async (args, io) => {
    const words = pos(args);
    if (kind === 'signal') {
      const a = (words[0] || 'here').toLowerCase();
      if (a === 'panel') { openPanel(); io.ok(t('The Signals panel is open.')); return; }
      if (a === 'reset') { SG.reset(); io.ok(t('Assumptions reset.')); return; }
      if (a === 'params') { io.json(SG.params()); return; }
      if (a === 'map') {
        const q = words[1]; if (!q) { io.table([t('Quantity'), 'id'], quantities().map(x => ({ l: x.label, id: x.id })), { keys: ['id', 'l'] }); return; }
        if (q === 'off') { overlay(null); io.ok(t('Overlay hidden.')); return; }
        const st = words[2] != null ? +words[2] : undefined;
        try { await overlay(q, { storey: st }); } catch (e) { io.error(e.message); return; }
        const s = SG.mapSummary(q, st != null ? st : U.ov ? U.ov.storey : 0); io.ok(t('Map shown (simulated).')); if (s) io.kv(Object.entries(s).filter(([k]) => /min|p10|median|p90|max|indoorCells|unit/.test(k)));
        return;
      }
      try { const rc = pointFrom(args), res = SG.at(rc.point); io.dim(rc.label + ' · ' + t('SIMULATED') + ' · ' + res.cost.rays + ' ' + t('rays')); netTable(io, res); io.text('Wi-Fi: ' + (res.wifi.serving ? nf(res.wifi.serving.rssi) + ' dBm' + (res.wifi.serving.internet ? '' : ' · ' + t('no internet')) : t('no network'))); io.text('FM ' + res.radio.fm.quality + ' (' + nf(res.radio.fm.fieldDbuvm) + ' dBµV/m) · DAB ' + res.radio.dab.quality + ' (' + nf(res.radio.dab.fieldDbuvm) + ')'); io.text('GPS: ' + res.gnss.tracked + '/' + res.gnss.visible + (res.gnss.fix ? ' · ±' + res.gnss.errH + ' m' : ' · ' + t('no fix'))); } catch (e) { io.error(e.message); }
      return;
    }
    try {
      const rc = pointFrom(args), res = SG.at(rc.point); io.dim(rc.label + ' · ' + t('SIMULATED'));
      if (kind === 'gps') gpsBlock(io, res, words.includes('sky')); else if (kind === 'wifi') wifiTable(io, res);
      else io.table([t('Station'), 'MHz', 'dBµV/m', t('Quality')], ['fm', 'dab'].map(k => ({ s: res.radio[k].name, m: nf(res.radio[k].mhz, 1), f: nf(res.radio[k].fieldDbuvm), q: res.radio[k].quality })), { keys: ['s', 'm', 'f', 'q'] });
    } catch (e) { io.error(e.message); }
  };
  T.register({ name: 'signal', group: 'Signals', summary: t('SIMULATED signal strengths here, a coverage map, the what-ifs'), usage: 'signal [here|<room>|map <quantity> [storey]|map off|panel|params|reset]', run: run('signal') });
  T.register({ name: 'gps', group: 'Signals', summary: t('SIMULATED GPS and Galileo fix: satellites, DOP, error'), usage: 'gps [<room>] [sky]', run: run('gps') });
  T.register({ name: 'wifi', group: 'Signals', summary: t('SIMULATED Wi-Fi signal of the access points'), usage: 'wifi [<room>]', run: run('wifi') });
  T.register({ name: 'radio', group: 'Signals', summary: t('SIMULATED FM and DAB+ reception'), usage: 'radio [<room>]', run: run('radio') });
}

// ---------- WebMCP tool definitions (for the integrator to add to webmcp-features.js: featureTools) ----------
export function webmcpTools() {
  const rcFrom = a => { if (a && Array.isArray(a.point)) return { point: new V3(...a.point), label: 'point' }; if (a && a.room) { const rm = roomByKey(a.room); if (!rm) throw new Error('No room "' + a.room + '". Rooms: ' + roomsList().map(r => r.label).join(', ') + '.'); const c = roomCenter(rm); return { point: new V3(c[0], c[1], rm.z0 + SG.EYE), label: rm.label }; } return receiver(); };
  return [
    { name: 'get_signal_at', description: 'SIMULATED signals at a room (its centre, 1.3 m above the floor) or a point [x, y, z]: mobile RSRP, SINR, bars and indicative rate of three invented networks per band, Wi-Fi, FM and DAB+ field strength, and a computed GNSS fix. Not measured data.',
      inputSchema: { type: 'object', properties: { room: { type: 'string' }, point: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 } } }, annotations: { readOnlyHint: true },
      async execute(a) { const rc = rcFrom(a), r = SG.at(rc.point, { fading: true }); return { simulated: true, place: rc.label, room: r.room, point: r.point, mobile: r.mobile.map(n => ({ network: n.name, serving: n.serving ? { tech: n.serving.tech, mhz: n.serving.mhz, rsrp: n.serving.rsrp, sinr: n.serving.sinr, bars: n.bars, mbps: n.serving.mbps } : null, bands: n.bands.map(b => ({ id: b.id, tech: b.tech, mhz: b.mhz, rsrp: b.rsrp, sinr: b.sinr, bars: b.bars, mbps: b.mbps, through: b.crosses.map(c => c.name + ' ' + c.db + ' dB') })) })), wifi: { serving: r.wifi.serving, aps: r.wifi.aps.map(x => ({ id: x.id, powered: x.powered, bands: x.bands.map(b => ({ ssid: b.ssid, rssi: b.rssi, bars: b.bars, mbps: b.mbps })) })) }, radio: { fm: { quality: r.radio.fm.quality, fieldDbuvm: r.radio.fm.fieldDbuvm }, dab: { quality: r.radio.dab.quality, fieldDbuvm: r.radio.dab.fieldDbuvm } }, gnss: { tracked: r.gnss.tracked, visible: r.gnss.visible, fix: r.gnss.fix, dop: r.gnss.dop, errH: r.gnss.errH, errV: r.gnss.errV } }; } },
    { name: 'get_coverage_map', description: 'SIMULATED coverage map summary (not the grid): minimum, median and maximum over the indoor 0.5 m cells of one storey for a quantity (bars:A, rsrp:A:nr3600, wifi:rssi, fm:field, dab:field, gnss:tracked, gnss:hdop, ...). Computed in slices; the call returns when it is done.',
      inputSchema: { type: 'object', properties: { quantity: { type: 'string' }, storey: { type: 'integer', minimum: 0 } }, required: ['quantity'] }, annotations: { readOnlyHint: true },
      async execute(a) { const st = a.storey || 0; await SG.map(a.quantity, st); const s = SG.mapSummary(a.quantity, st); return { simulated: true, ...s, quantities: s ? undefined : quantities().map(q => q.id) }; } },
    { name: 'get_gnss_sky', description: 'Nominal GPS and Galileo satellites at the page time as seen from the site (azimuth from true north, elevation) and, from a room or point, which are tracked, the DOP and the sky mask fraction. The constellation is nominal, not today\'s almanac.',
      inputSchema: { type: 'object', properties: { room: { type: 'string' }, point: { type: 'array', items: { type: 'number' } } } }, annotations: { readOnlyHint: true },
      async execute(a) { const rc = rcFrom(a), r = SG.at(rc.point, { what: ['gnss'] }), m = SG.skyMask(rc.point); return { simulated: true, place: rc.label, utc: new Date(r.gnss.utc).toISOString(), tracked: r.gnss.tracked, visible: r.gnss.visible, fix: r.gnss.fix, dop: r.gnss.dop, errH: r.gnss.errH, skyOpenFraction: m.openFraction, skyUsableFraction: m.usableFraction, satellites: r.gnss.sats.filter(s => s.visible).map(s => ({ id: s.id, system: s.system, az: s.az, el: s.el, cn0: s.cn0, tracked: s.tracked })) }; } },
    { name: 'set_signal_params', description: 'Change a what-if of the SIMULATION: e.g. {"networks":[{"id":"A","bearing":225,"bands":[{"id":"nr3600","on":false}]}],"flatScale":{"glass-double-lowe":0.5},"gnss":{"galileo":false}}; {"reset":true} puts the originals back. Returns the parameters.',
      inputSchema: { type: 'object', properties: { reset: { type: 'boolean' } }, additionalProperties: true }, annotations: { readOnlyHint: false },
      async execute(a) { if (a && a.reset) return SG.reset(); const { reset, ...patch } = a || {}; return SG.setParams(patch); } },
  ];
}

// ---------- reset, boot ----------
function registerResets() {
  if (U.regs.includes('rst') || !app.registerReset) return; U.regs.push('rst');
  app.registerReset('view', () => { const had = !!U.ov || panelOpen(); overlay(null); if (U.panel) closePanel(); return had ? 'signal overlay' : false; }, 'signal overlay', () => ({ overlay: U.ov ? U.ov.q : null, panel: panelOpen() }));
  app.registerReset('simulation', () => { const ch = SG.params().rev !== SG.paramsDefault().rev || U.probes.length > 0; if (!ch && SG.params().rev === 0) return false; SG.reset(); clearProbes(); U.recv = null; U.pinned = null; return 'signal what-ifs'; }, 'signal what-ifs', () => ({ params: JSON.stringify(SG.params()).length > 0 ? SG.params().simNetwork : null, probes: U.probes.length }));
}
let regTries = 0;
function tryPhone() { try { if (PH.registerPhone()) return true; } catch (e) { console.warn('[signals] the phone did not register', e); } return false; }
export function bootSignals() {
  if (U.started) return app.signals; U.started = true;
  app.signals = {
    at: SG.at, params: SG.params, setParams: SG.setParams, reset: () => { const r = SG.reset(); clearProbes(); U.recv = null; return r; }, satellites: SG.satellites, skyMask: SG.skyMask,
    map: async (q, storey = 0) => { ensureStateVarsSoon(); const m = await SG.map(q, storey); return { quantity: q, storey, values: m.values, w: m.grid.w, h: m.grid.h, cell: m.grid.cell, x0: m.grid.x0, y0: m.grid.y0, z: m.grid.z, kind: m.grid.kind, done: m.done, summary: SG.mapSummary(q, storey) }; },
    openPanel, closePanel, panelOpen, overlay, overlayInfo: () => ({ on: !!U.ov, quantity: U.ov ? U.ov.q : null, storey: U.ov ? U.ov.storey : null, planes: U.ov && U.ov.mesh ? 1 : 0, drawCalls: U.ov && U.ov.mesh && U.ov.mesh.visible ? 1 : 0, done: U.ov ? !!(SG.mapState(U.ov.q, U.ov.storey) || {}).done : null, progress: U.ov ? (SG.mapState(U.ov.q, U.ov.storey) || {}).progress ?? null : null, gridCells: U.ov && U.ov.mesh ? U.ov.mesh.geometry.parameters.width / 0.5 * (U.ov.mesh.geometry.parameters.height / 0.5) : 0 }),
    quantities, summary: SG.mapSummary, assumptions: SG.assumptions, receiver, setReceiver, probes, addProbe, removeProbe, roomValue: (v, g) => roomValue(v, g), stateVariables: () => SV.map(s => s.id), ensureStateVars,
    registerPhone: tryPhone, phone: { app: id => (id ? PH.setApp(id) : PH.phoneApp()), network: id => PH.setNetwork(id), apps: PH.APPS, reading: PH.lastReading },
    webmcpTools, uplink: SG.uplinkState, busy: SG.busy, mapState: SG.mapState, modelInfo: SG.modelInfo, houseBox: SG.houseBox, roomMedian: SG.roomMedian, dopOf: SG.dopOf, fspl: SG.fspl, fieldStrengthFS: SG.fieldStrengthFS, flatTable: SG.flatTable, fixPosition: SG.fixPosition,
    ready: () => true, stats: SG.stats, dirOf: SG.dirOf, bearingOfDir: SG.bearingOfDir, utcOf: SG.utcOf,
  };
  registerTerminal(); registerResets(); tryPhone();
  app.on('mode', () => { tryPhone(); if (U.panel && !U.panel.hidden && U.tab === 'here') renderHere(); });
  if (!app.tools) { const tick = () => { if (tryPhone() || ++regTries > 40) return; setTimeout(tick, 1500); }; setTimeout(tick, 1500); }
  for (const ev of ['state', 'svclive', 'scenario', 'time', 'weather']) app.on(ev, () => { if (U.ov || panelOpen() || U.sv) onWorldChange(ev === 'time' || ev === 'weather'); });
  app.on('signals', e => { if (e && e.what === 'map') onMap(e); else if (e && (e.what === 'params' || e.what === 'reset')) { if (U.ov) SG.map(U.ov.q, U.ov.storey).then(schedulePaint); if (panelOpen() && U.tab === 'here') renderHere(); if (U.sv) refreshRoomMaps(); } });
  app.on('colour', e => { if (e && e.variable && U.ov) overlay(null); });
  app.on('readings-ready', registerReadings); registerReadings();
  let lastMove = 0;   // the "Here" table follows the walker (4 times a second at most)
  let lastAt = null;
  app.on('render', () => { if (!panelOpen() || U.tab !== 'here' || !isWalking() || (U.recv && U.recv.type && U.recv.type !== 'walker')) return; const now = performance.now(); if (now - lastMove < 400) return; const p = PH.hand(); if (lastAt && lastAt.distanceTo(p) < 0.3) return; lastMove = now; lastAt = p; renderHere(); });
  return app.signals;
}
