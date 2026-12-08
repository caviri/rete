// The mobile phone: a handheld instrument of first person (tools.js) whose screen shows what signals.js SIMULATES at the walker's hand.
// Registered from outside with app.tools.register (registerPhone(), called by signals-ui.js when the hotbar exists): hotbar page 2.
//   R / Shift+R   next / previous app (home, field test, Wi-Fi, GPS, radio, speed test)        N   the SIM's network (A, B, C)        P   the Signals panel
//   left click    logs a sample (all the values and the place) to the Measurements list; in the speed test it starts the run
//   right button  held: zoom, as the other instruments
// The screen is a portrait canvas texture (384 x 800) painted again only when its content changes; the GPS screen and a running speed test ask for a few frames a
// second while they are on view, nothing else does. Every screen says SIMULATED: there is no measured coverage in this page, see signals.js.
// Screen text as plain text: app.tools.screen().text (the same model the screen is painted from).
import * as THREE from 'three';
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import * as SG from './signals.js';
import { roomName, elemName } from './classes.js';

const W = 384, H = 800, FONT = 'system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
export const APPS = ['home', 'field', 'wifi', 'gps', 'radio', 'speed'];
const ST = { app: 'home', net: null, canvas: null, tex: null, key: '', res: null, p: null, t: 0, dirty: true, sig: '', ticking: false, speed: { t0: 0, to: 0, done: false, via: '' }, measure: null, sky: null, skyKey: '', wob: 0, reg: false };
const nf = (v, d = 0) => (v == null || !Number.isFinite(v) ? '–' : fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d }));
const BANDWORD = b => (b.mhz >= 1000 ? nf(b.mhz / 1000, b.mhz % 1000 ? 1 : 0) + ' GHz' : b.mhz + ' MHz');
export const bandText = b => b.tech + ' ' + BANDWORD(b);
const barsWord = n => (n === 1 ? t('1 bar') : t('{n} bars', { n }));
const COL = { bg: '#0b1620', head: '#102536', fg: '#eaf6ff', dim: '#8aa2b4', accent: '#7fe3ff', ok: '#5dff8f', warn: '#ffcb3d', bad: '#ff6b6b', line: '#1d3a4f' };
const barColor = n => (n >= 3 ? COL.ok : n === 2 ? COL.warn : n === 1 ? '#ff9a52' : COL.bad);
const appName = id => ({ home: t('Home'), field: t('Field test'), wifi: t('Wi-Fi'), gps: t('GPS'), radio: t('Radio'), speed: t('Speed test') })[id];
const qualityWord = q => ({ stereo: t('STEREO'), mono: t('MONO'), noisy: t('NOISY'), none: t('NO SIGNAL'), fine: t('FINE'), dropouts: t('DROP-OUTS') })[q] || q;
const qualityColor = q => ({ stereo: COL.ok, fine: COL.ok, mono: COL.warn, dropouts: COL.warn, noisy: '#ff9a52', none: COL.bad })[q] || COL.fg;
const timeStr = () => ST.timeStr || (ST.timeStr = app.sun.get().timeStr);
const simNet = r => (r && r.sim) || null;
export const techText = n => (n && n.serving ? n.serving.tech : t('No service'));

// ---------- the 3D model ----------
const mats = new Map();
const mat = (c, r = 0.4, m = 0.3) => { const k = c + r + m; let x = mats.get(k); if (!x) { x = new THREE.MeshStandardMaterial({ color: new THREE.Color(c), roughness: r, metalness: m }); mats.set(k, x); } return x; };
export function buildPhoneModel() {
  const g = new THREE.Group(), ph = new THREE.Group(), BW = 0.074, BT = 0.0085, BL = 0.156;
  g.add(ph); ph.position.z = -0.045;   // the phone sits further up the view so that its lower end stays on the screen
  const body = new THREE.Mesh(new THREE.BoxGeometry(BW, BT, BL), mat('#20252c')); ph.add(body);
  const rim = new THREE.Mesh(new THREE.BoxGeometry(BW + 0.002, BT * 0.5, BL + 0.002), mat('#8d96a1', 0.3, 0.8)); ph.add(rim);
  const bezel = new THREE.Mesh(new THREE.BoxGeometry(BW - 0.002, 0.0006, BL - 0.002), mat('#06090c', 0.2, 0)); bezel.position.y = BT / 2 + 0.0001; ph.add(bezel);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const sw = 0.068, sh = sw * H / W, scr = new THREE.Mesh(new THREE.PlaneGeometry(sw, sh), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }));
  scr.rotation.x = -Math.PI / 2; scr.position.set(0, BT / 2 + 0.0006, 0.002); ph.add(scr);
  const cam = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.002, 0.03), mat('#0d0f12', 0.3, 0.2)); cam.position.set(-0.016, -BT / 2 - 0.001, -BL / 2 + 0.024); ph.add(cam);
  for (const [x, z] of [[-0.022, -0.06], [-0.012, -0.06], [-0.022, -0.05]]) { const l = new THREE.Mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.0016, 14), mat('#2a3038', 0.2, 0.6)); l.position.set(x + 0.004, -BT / 2 - 0.0022, z - 0.004); ph.add(l); }
  ST.canvas = cv; ST.tex = tex; ST.key = '';
  return { group: g, screen: null, glow: null, kind: 'phone', scale: 1.3, tilt: 1.12, lens: [0, 0, -BL / 2 - 0.005] };
}

// ---------- what the phone knows ----------
export const hand = ctx => { const p = ctx && ctx.eye ? ctx.eye.clone() : (SG.walkerPoint() || new THREE.Vector3(5, 5, 1.6)); p.z -= 0.3; return p; };
function measure(p) {
  const now = performance.now();
  const moved = ST.p ? ST.p.distanceTo(p) : 1e9;
  if (ST.res && !ST.dirty && moved < 0.25) return ST.res;
  if (ST.res && !ST.dirty && now - ST.t < 250) return ST.res;   // ~4 Hz while walking
  ST.res = SG.at(p); ST.p = p.clone(); ST.t = now; ST.dirty = false; ST.skyKey = '';
  return ST.res;
}
export const lastReading = () => ST.res;
const netIndex = res => { const i = res.mobile.findIndex(n => n.id === (ST.net || SG.params().simNetwork)); return i < 0 ? 0 : i; };
function techBandLine(n) { return n && n.serving ? bandText(n.serving) : t('No service'); }

// ---------- the screen model (plain text) and its painter ----------
function homeModel(res) {
  const sim = simNet(res), w = res.wifi && res.wifi.serving;
  const rows = res.mobile.map(n => [t(n.name) + (n.id === sim.id ? ' ★' : ''), n.serving ? bandText(n.serving) + ' · ' + nf(n.serving.rsrp) + ' dBm' : t('No service'), { label: barsWord(n.bars), color: barColor(n.bars) }]);
  return {
    title: t('Phone') + ' · ' + appName('home'), tag: 'simulated', big: techText(sim), unit: t(sim.name),
    level: { text: sim.serving ? barsWord(sim.bars) + ' · ' + nf(sim.serving.rsrp) + ' dBm' : t('No service'), color: barColor(sim.bars) }, rows,
    lines: [w ? 'Wi-Fi ' + w.ssid + ' ' + nf(w.rssi) + ' dBm' + (w.internet ? '' : ' · ' + t('no internet')) : 'Wi-Fi: ' + t('no network'), 'GPS ' + gnssWord(res.gnss) + ' · ' + radioWord(res.radio)],
    status: (res.room ? roomName(res.roomId, res.room) : t('Outside')) + ' · ' + t('simulated'),
  };
}
function gnssWord(g) { return g.fix ? t('{n} satellites, ±{m} m', { n: g.tracked, m: nf(g.errH) }) : t('{n} satellites, no fix', { n: g.tracked }); }
function radioWord(r) { return 'FM ' + qualityWord(r.fm.quality).toLowerCase() + ' · DAB ' + qualityWord(r.dab.quality).toLowerCase(); }
function throughText(list) { return list && list.length ? list.slice(0, 3).map(c => { const n = app.nodeByGuid.get(c.guid), nm = n ? elemName(n) : c.name; return c.note === 'open' ? t('{name} (open)', { name: nm }) : nm + ' ' + nf(c.db) + ' dB'; }).join(', ') : t('open air, nothing in the way'); }
function fieldModel(res) {
  const n = res.mobile[netIndex(res)], sv = n.serving;
  const rows = n.bands.filter(b => b.on).map(b => [bandText(b), nf(b.rsrp) + ' dBm · ' + nf(b.sinr) + ' dB', { label: barsWord(b.bars) + ' · ' + nf(b.mbps, b.mbps < 10 ? 1 : 0) + ' Mbit/s', color: barColor(b.bars) }]);
  const via = (sv && sv.crosses) || (n.bands.find(b => b.on) || {}).crosses || [];
  return { title: appName('field') + ' · ' + t(n.name), tag: 'simulated', big: nf(sv ? sv.rsrp : n.bands.reduce((m, b) => Math.max(m, b.rsrp), -200)), unit: 'dBm RSRP', level: { text: sv ? bandText(sv) + ' · ' + barsWord(n.bars) : t('No service'), color: barColor(n.bars) }, rows, lines: [t('through: {list}', { list: throughText(via) }), t('indicative rates, assumed network')], status: t('N: next network') + ' · ' + t('simulated') };
}
function wifiModel(res) {
  const wf = res.wifi, rows = [];
  for (const a of wf.aps) if (a.powered) for (const b of a.bands) rows.push([b.ssid, b.band + ' GHz · ' + nf(b.rssi) + ' dBm', { label: barsWord(b.bars) + ' · ' + nf(b.mbps) + ' Mbit/s', color: barColor(b.bars) }]);
  const s = wf.serving;
  return { title: appName('wifi'), tag: 'simulated', big: s ? nf(s.rssi) : '–', unit: s ? 'dBm' : '', level: s ? { text: s.internet ? t('connected to {ap}', { ap: s.ssid }) : t('connected, no internet'), color: s.internet ? COL.ok : COL.warn } : { text: t('no Wi-Fi network in reach'), color: COL.bad }, rows: rows.slice(0, 4),
    lines: [s ? (s.internet ? t('internet: yes') : t('internet: no') + ' · ' + t(s.why)) : t('the router or the access points are off'), s ? t('access point: {name}', { name: s.name }) : ''].filter(Boolean), status: t('rates are indicative') + ' · ' + t('simulated') };
}
function gpsModel(res) {
  const g = res.gnss, P = ST.p, pos = SG.fixPosition(P.x, P.y, g, Date.now() / 1000);
  const dop = g.dop;
  return { title: appName('gps'), tag: 'simulated', big: g.tracked + '/' + g.visible, unit: t('satellites'), level: { text: g.fix ? t('fix') + ' ±' + nf(g.errH) + ' m' : t('no fix'), color: g.fix ? (g.quality === 'good' ? COL.ok : COL.warn) : COL.bad },
    lines: ['HDOP ' + (dop ? nf(dop.hdop, 1) : '–') + ' · PDOP ' + (dop ? nf(dop.pdop, 1) : '–'), nf(pos.lat, 5) + '°  ' + nf(pos.lon, 5) + '°'], status: t('nominal constellation, not today\'s ephemeris') + ' · ' + t('simulated'), _pos: pos };
}
function radioModel(res) {
  const r = res.radio;
  return { title: appName('radio'), tag: 'simulated', big: nf(r.fm.fieldDbuvm), unit: 'dBµV/m FM', level: { text: qualityWord(r.fm.quality), color: qualityColor(r.fm.quality) },
    rows: [[r.fm.name, nf(r.fm.fieldDbuvm) + ' dBµV/m', { label: qualityWord(r.fm.quality), color: qualityColor(r.fm.quality) }], [r.dab.name, nf(r.dab.fieldDbuvm) + ' dBµV/m', { label: qualityWord(r.dab.quality) + (r.dab.quality === 'dropouts' ? ' ' + r.dab.dropoutPct + ' %' : ''), color: qualityColor(r.dab.quality) }]],
    lines: [t('invented stations')], status: t('stereo from {a} dBµV/m, DAB needs {b}', { a: SG.params().radio.fm.stereo, b: SG.params().radio.dab.minDbuv }) + ' · ' + t('simulated') };
}
// the connection a speed test would use: Wi-Fi with internet first, else the SIM's serving band
function speedTarget(res) {
  const w = res.wifi && res.wifi.serving, sim = simNet(res);
  if (w && w.internet) return { mbps: w.mbps, via: 'Wi-Fi ' + w.band + ' GHz' };
  if (sim && sim.serving) return { mbps: sim.serving.mbps, via: t(sim.name) + ' ' + bandText(sim.serving) };
  return { mbps: 0, via: t('no connection') };
}
const niceMax = v => { for (const m of [10, 25, 50, 100, 250, 500, 1000, 2000]) if (v <= m) return m; return 2000; };
function speedValue() {
  const s = ST.speed; if (!s.t0) return 0;
  const k = Math.min(1, (performance.now() - s.t0) / 2600); s.done = k >= 1;
  const e = 1 - Math.pow(1 - k, 3), jit = s.done ? 0 : Math.sin(performance.now() / 90) * 0.04 * s.to * (1 - k);
  return Math.max(0, s.to * e + jit);
}
function speedModel(res) {
  const tg = speedTarget(res), s = ST.speed;
  if (!s.t0 || s.to !== tg.mbps || s.via !== tg.via) { if (s.t0) { s.t0 = performance.now(); } s.to = tg.mbps; s.via = tg.via; if (!s.t0) s.t0 = performance.now(); }
  const v = speedValue();
  return { title: appName('speed'), tag: 'simulated', big: nf(v, v < 10 ? 1 : 0), unit: 'Mbit/s', level: { text: tg.mbps ? (s.done ? t('indicative rate') : t('testing…')) + ' · ' + tg.via : t('no connection'), color: tg.mbps ? COL.ok : COL.bad }, lines: [t('via {x}', { x: tg.via }), t('truncated Shannon rate, not measured')], status: t('click: run again') + ' · ' + t('simulated'), _v: v, _max: niceMax(tg.mbps) };
}
export function modelOf(appId, res) {
  switch (appId) { case 'field': return fieldModel(res); case 'wifi': return wifiModel(res); case 'gps': return gpsModel(res); case 'radio': return radioModel(res); case 'speed': return speedModel(res); default: return homeModel(res); }
}

// ---------- painting ----------
function fit(g, s, size, maxW, weight = '700') { let z = size; g.font = `${weight} ${z}px ${FONT}`; while (z > 12 && g.measureText(s).width > maxW) { z -= 1; g.font = `${weight} ${z}px ${FONT}`; } return z; }
function txt(g, s, x, y, size, color, align = 'left', weight = '700', maxW = W - 32) { fit(g, String(s), size, maxW, weight); g.fillStyle = color; g.textAlign = align; g.textBaseline = 'middle'; g.fillText(String(s), x, y); }
function barsIcon(g, x, y, n, color, h = 22) { for (let i = 0; i < 4; i++) { g.fillStyle = i < n ? color : '#2b4254'; const bh = h * (0.35 + 0.22 * i); g.fillRect(x + i * 7, y + h - bh, 5, bh); } }
function wifiIcon(g, x, y, n, color) { g.lineWidth = 3; g.lineCap = 'round'; for (let i = 0; i < 3; i++) { g.strokeStyle = i < n ? color : '#2b4254'; g.beginPath(); g.arc(x, y + 16, 7 + i * 6, -Math.PI * 0.8, -Math.PI * 0.2); g.stroke(); } g.fillStyle = n > 0 ? color : '#2b4254'; g.beginPath(); g.arc(x, y + 16, 2.2, 0, 7); g.fill(); }
function statusBar(g, res) {
  const sim = simNet(res), w = res.wifi && res.wifi.serving;
  g.fillStyle = COL.head; g.fillRect(0, 0, W, 46);
  txt(g, timeStr(), 16, 24, 26, COL.fg, 'left', '800', 90);
  txt(g, (sim.serving ? sim.id + ' ' + sim.serving.tech : sim.id + ' ×'), 118, 24, 22, sim.serving ? COL.accent : COL.bad, 'left', '700', 110);
  barsIcon(g, 224, 11, sim.serving ? sim.bars : 0, sim.serving ? barColor(sim.bars) : COL.bad);
  wifiIcon(g, 286, 8, w ? Math.max(1, Math.min(3, Math.round(w.bars * 0.75))) : 0, w ? (w.internet ? COL.ok : COL.warn) : COL.dim);
  g.strokeStyle = COL.dim; g.lineWidth = 2; g.strokeRect(330, 14, 30, 16); g.fillStyle = COL.dim; g.fillRect(361, 19, 3, 6); g.fillStyle = COL.ok; g.fillRect(332, 16, 20, 12);
}
function footer(g, appId) {
  g.fillStyle = COL.head; g.fillRect(0, H - 54, W, 54);
  APPS.forEach((a, i) => { g.fillStyle = a === appId ? COL.accent : '#2b4254'; g.beginPath(); g.arc(W / 2 + (i - 2.5) * 30, H - 38, a === appId ? 6 : 4, 0, 7); g.fill(); });
  txt(g, appName(appId) + ' · ' + t('R: next app'), W / 2, H - 16, 18, COL.dim, 'center', '600');
}
function head(g, sm, y = 50) {
  g.fillStyle = COL.bg; g.fillRect(0, 46, W, H - 100);
  txt(g, sm.title, 16, y + 22, 26, COL.accent, 'left', '800', W - 150);
  const tg = t('SIMULATED'); txt(g, tg, W - 14, y + 22, 18, COL.warn, 'right', '800', 130);
}
function bigBlock(g, sm, y) {
  g.textBaseline = 'middle';
  const s = fit(g, String(sm.big), 72, W - 40 - (sm.unit ? 130 : 0), '800'); g.fillStyle = COL.fg; g.textAlign = 'left'; g.fillText(String(sm.big), 16, y + 40);
  const bw = g.measureText(String(sm.big)).width; void s;
  if (sm.unit) txt(g, sm.unit, 24 + bw, y + 54, 26, COL.accent, 'left', '700', W - bw - 40);
  if (sm.level) { g.fillStyle = sm.level.color; g.beginPath(); g.arc(24, y + 100, 9, 0, 7); g.fill(); txt(g, sm.level.text, 42, y + 100, 24, COL.fg, 'left', '700', W - 58); }
}
function rowsBlock(g, rows, y, step = 76) {
  rows.forEach((r, i) => { const yy = y + i * step; g.fillStyle = COL.line; g.fillRect(16, yy - 6, W - 32, 1);
    txt(g, r[0], 16, yy + 14, 23, COL.dim, 'left', '700', W - 32); txt(g, r[1], 16, yy + 42, 25, COL.fg, 'left', '800', W - 32);
    if (r[2]) txt(g, r[2].label, W - 16, yy + 14, 20, r[2].color || COL.accent, 'right', '700', 200); });
}
function linesBlock(g, lines, y, size = 23, color = COL.dim) { lines.forEach((l, i) => txt(g, l, 16, y + i * 30, size, color, 'left', '600', W - 32)); }
export function paintSkyPlot(g, res, p, cx, cy, R) {
  const gn = res.gnss, mask = p ? SG.skyMask(p) : null;
  g.fillStyle = '#0e2536'; g.beginPath(); g.arc(cx, cy, R, 0, 7); g.fill();
  if (mask) {   // the sky mask: the house as seen from here (1.575 GHz loss per sector)
    const margin = SG.params().gnss.cn0Zenith - SG.params().gnss.trackCn0, da = 2 * Math.PI / mask.azSteps, els = mask.elevations;
    for (let e = els.length - 1; e >= 0; e--) {
      const lo = e === 0 ? 0 : (els[e - 1] + els[e]) / 2, hi = e === els.length - 1 ? 90 : (els[e] + els[e + 1]) / 2, r0 = R * (90 - hi) / 90, r1 = R * (90 - lo) / 90;
      for (let a = 0; a < mask.azSteps; a++) {
        const l = mask.loss[e * mask.azSteps + a]; if (l < 3) continue;
        const a0 = a * da - Math.PI / 2, a1 = a0 + da;
        g.fillStyle = l >= margin ? 'rgba(255,90,90,.55)' : 'rgba(255,203,61,.38)';
        g.beginPath(); g.arc(cx, cy, r1, a0, a1); g.arc(cx, cy, r0, a1, a0, true); g.closePath(); g.fill();
      }
    }
  }
  g.strokeStyle = '#2f5069'; g.lineWidth = 1.5; for (const el of [0, 30, 60]) { g.beginPath(); g.arc(cx, cy, R * (90 - el) / 90, 0, 7); g.stroke(); }
  g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
  g.fillStyle = COL.dim; g.font = `700 20px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(t('N'), cx, cy - R - 13); g.fillText(t('E'), cx + R + 14, cy); g.fillText(t('S'), cx, cy + R + 13); g.fillText(t('W'), cx - R - 14, cy);
  for (const s of gn.sats) {
    if (!s.visible) continue; const r = R * (90 - s.el) / 90, x = cx + r * Math.sin(s.az * Math.PI / 180), y = cy - r * Math.cos(s.az * Math.PI / 180);
    const c = s.tracked ? (s.cn0 >= 40 ? COL.ok : COL.warn) : '#7d8a96';
    g.fillStyle = s.tracked ? c : 'rgba(0,0,0,0)'; g.strokeStyle = c; g.lineWidth = 2.5; g.beginPath(); if (s.system === 'GPS') g.arc(x, y, 8, 0, 7); else g.rect(x - 7, y - 7, 14, 14); if (s.tracked) g.fill(); g.stroke();
  }
}
function paintMiniMap(g, res, pos, x0, y0, w, h) {
  const rooms = (app.systems && app.systems.rooms) || [], st = res.storey != null ? res.storey : (ST.p && ST.p.z > 2.6 ? 1 : 0);
  g.fillStyle = '#0e2536'; g.fillRect(x0, y0, w, h); g.save(); g.beginPath(); g.rect(x0, y0, w, h); g.clip();
  let xs = [], ys = []; for (const r of rooms) for (const q of r.polygon) { xs.push(q[0]); ys.push(q[1]); }
  const bx0 = Math.min(...xs) - 3, bx1 = Math.max(...xs) + 3, by0 = Math.min(...ys) - 3, by1 = Math.max(...ys) + 3, k = Math.min(w / (bx1 - bx0), h / (by1 - by0));
  const X = x => x0 + w / 2 + (x - (bx0 + bx1) / 2) * k, Y = y => y0 + h / 2 - (y - (by0 + by1) / 2) * k;
  for (const r of rooms) { g.beginPath(); r.polygon.forEach((q, i) => (i ? g.lineTo(X(q[0]), Y(q[1])) : g.moveTo(X(q[0]), Y(q[1])))); g.closePath(); g.fillStyle = r.storey === st ? '#1d4058' : '#142c3d'; g.fill(); g.strokeStyle = '#3d6a8a'; g.lineWidth = 1.5; g.stroke(); }
  if (pos && ST.p) {
    const err = res.gnss.fix ? res.gnss.errH : 0, px = X(ST.p.x), py = Y(ST.p.y), fx = X(ST.p.x + (pos.dx || 0)), fy = Y(ST.p.y + (pos.dy || 0));
    if (err) { g.fillStyle = 'rgba(80,160,255,.20)'; g.strokeStyle = 'rgba(120,190,255,.9)'; g.lineWidth = 2; g.beginPath(); g.arc(fx, fy, Math.max(6, err * k), 0, 7); g.fill(); g.stroke(); }
    g.fillStyle = '#4aa3ff'; g.strokeStyle = '#fff'; g.lineWidth = 2.5; g.beginPath(); g.arc(res.gnss.fix ? fx : px, res.gnss.fix ? fy : py, 8, 0, 7); g.fill(); g.stroke();
    if (!res.gnss.fix) { g.fillStyle = 'rgba(8,16,24,.7)'; g.fillRect(x0, y0 + h / 2 - 16, w, 32); txt(g, t('no fix: position unknown'), x0 + w / 2, y0 + h / 2, 22, COL.bad, 'center', '700', w - 10); }
  }
  g.restore(); g.strokeStyle = COL.line; g.lineWidth = 1.5; g.strokeRect(x0, y0, w, h);
}
function meter(g, x, y, w, v, lo, hi, marks, color) {
  g.fillStyle = '#16303f'; g.fillRect(x, y, w, 22); const k = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  g.fillStyle = color; g.fillRect(x, y, w * k, 22);
  g.fillStyle = '#fff'; for (const m of marks) { const mx = x + w * (m - lo) / (hi - lo); g.fillRect(mx - 1, y - 4, 2, 30); }
}
function paintGauge(g, sm, cx, cy, R) {
  const a0 = Math.PI * 0.75, sweep = Math.PI * 1.5, v = Math.min(sm._max, sm._v), k = v / sm._max;
  g.lineWidth = 22; g.lineCap = 'butt'; g.strokeStyle = '#16303f'; g.beginPath(); g.arc(cx, cy, R, a0, a0 + sweep); g.stroke();
  g.strokeStyle = COL.accent; g.beginPath(); g.arc(cx, cy, R, a0, a0 + sweep * k); g.stroke();
  g.fillStyle = COL.dim; g.font = `700 18px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) { const a = a0 + sweep * i / 4, rr = R + 28; g.fillText(String(Math.round(sm._max * i / 4)), cx + Math.cos(a) * rr, cy + Math.sin(a) * rr); }
  const a = a0 + sweep * k; g.strokeStyle = COL.fg; g.lineWidth = 5; g.lineCap = 'round'; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * (R - 26), cy + Math.sin(a) * (R - 26)); g.stroke(); g.fillStyle = COL.fg; g.beginPath(); g.arc(cx, cy, 9, 0, 7); g.fill();
}
function paint(g, appId, sm, res) {
  g.clearRect(0, 0, W, H); g.fillStyle = COL.bg; g.fillRect(0, 0, W, H);
  statusBar(g, res); head(g, sm);
  if (appId === 'gps') {
    paintSkyPlot(g, res, ST.p, W / 2, 232, 128);
    txt(g, sm.big + ' ' + sm.unit, 16, 392, 28, COL.fg, 'left', '800', 190); txt(g, sm.level.text, W - 16, 392, 24, sm.level.color, 'right', '800', 180);
    linesBlock(g, sm.lines, 424, 24, COL.dim);
    paintMiniMap(g, res, sm._pos, 16, 482, W - 32, 196);
    txt(g, t('GPS ring, Galileo square · red: blocked sky'), W / 2, 698, 18, COL.dim, 'center', '600');
  } else if (appId === 'radio') {
    const r = res.radio, pr = SG.params().radio;
    for (const [i, key] of ['fm', 'dab'].entries()) {
      const y = 120 + i * 270, s = r[key];
      txt(g, s.name, 16, y + 10, 26, COL.fg, 'left', '800', W - 32); txt(g, nf(s.mhz, 1) + ' MHz', 16, y + 44, 21, COL.dim, 'left', '600');
      txt(g, nf(s.fieldDbuvm) + ' dBµV/m', W - 16, y + 44, 30, COL.fg, 'right', '800', 220);
      if (key === 'fm') meter(g, 16, y + 74, W - 32, s.fieldDbuvm, 20, 90, [pr.fm.noisy, pr.fm.mono, pr.fm.stereo], qualityColor(s.quality)); else meter(g, 16, y + 74, W - 32, s.fieldDbuvm, 30, 90, [pr.dab.minDbuv - pr.dab.cliffDb, pr.dab.minDbuv + pr.dab.cliffDb], qualityColor(s.quality));
      txt(g, qualityWord(s.quality) + (s.quality === 'dropouts' ? ' · ' + s.dropoutPct + ' %' : ''), W / 2, y + 140, 44, qualityColor(s.quality), 'center', '800');
      txt(g, key === 'fm' ? t('mono from {a}, stereo from {b}', { a: pr.fm.mono, b: pr.fm.stereo }) : t('cliff: below {a} the sound is gone', { a: pr.dab.minDbuv - pr.dab.cliffDb }), W / 2, y + 190, 19, COL.dim, 'center', '600');
    }
    txt(g, t('invented stations · simulated'), W / 2, 722, 18, COL.dim, 'center', '600');
  } else if (appId === 'speed') {
    paintGauge(g, sm, W / 2, 270, 120);
    txt(g, sm.big, W / 2, 262, 56, COL.fg, 'center', '800', 180); txt(g, sm.unit, W / 2, 312, 24, COL.accent, 'center', '700');
    txt(g, sm.level.text, W / 2, 420, 24, sm.level.color, 'center', '700', W - 32);
    linesBlock(g, sm.lines, 470, 22, COL.dim);
    txt(g, t('click to run again'), W / 2, 580, 22, COL.accent, 'center', '700');
  } else {
    bigBlock(g, sm, 96);
    rowsBlock(g, sm.rows || [], 232, appId === 'wifi' ? 76 : 76);
    const ry = 232 + (sm.rows || []).length * 76;
    linesBlock(g, sm.lines || [], Math.min(ry + 6, 640), 23, COL.dim);
  }
  txt(g, sm.status, W / 2, H - 70, 19, COL.warn, 'center', '600', W - 24);
  footer(g, appId);
}
function drawNow(res, sm) {
  if (!ST.canvas) return; const g = ST.canvas.getContext('2d');
  paint(g, ST.app, sm, res); ST.tex.needsUpdate = true;
}

// ---------- the tool definition ----------
const ICON = '<rect x="7" y="2" width="10" height="20" rx="2.2"/><path d="M11 5h2M12 19h.01"/><path d="M9.5 9.5a3.5 3.5 0 0 1 5 0M10.7 11.7a1.8 1.8 0 0 1 2.6 0"/>';
function wantTick() {
  if (ST.ticking) return;
  const on = () => app.tools && app.tools.selected && app.tools.selected() === 'phone' && app.tools.visible && app.tools.visible() && (ST.app === 'gps' || (ST.app === 'speed' && !ST.speed.done));
  if (!on()) return;
  ST.ticking = true;
  app.addTicker(() => { if (!on()) { ST.ticking = false; return false; } return true; }, { fps: ST.app === 'speed' ? 20 : 2, scope: '3d' });
}
function sample(ctx) {
  const p = hand(ctx), res = measure(p), sm = modelOf(ST.app, res);
  const sim = simNet(res);
  return {
    ok: true, value: sim.serving ? sim.serving.rsrp : null, unit: 'dBm', big: sm.big, lines: sm.lines, status: sm.status, tag: 'simulated', point: [p.x, p.y, p.z], res, sm,
    target: { name: '', room: res.room ? roomName(res.roomId, res.room) : t('Outside'), id: null },
  };
}
function screenOf(r) {
  const sm = r.sm || modelOf(ST.app, r.res), res = r.res;
  // paint when the content changed (the 3D side paints nothing for this tool: the screen is ours)
  const key = ST.app + '|' + JSON.stringify([sm.big, sm.unit, sm.level, sm.rows, sm.lines, sm.status, ST.app === 'gps' ? [res.gnss.sats.map(s => s.id + (s.tracked ? 1 : 0) + Math.round(s.az / 3) + Math.round(s.el / 3)).join(), ST.p && ST.p.x.toFixed(1), ST.p && ST.p.y.toFixed(1)] : '', ST.app === 'speed' ? Math.round(sm._v) : '', res.room, timeStr()]);
  if (key !== ST.key && ST.canvas) { ST.key = key; drawNow(res, sm); app.requestRender(); }
  wantTick();
  return { ...sm, kind: 'phone', rev: 0 };
}
function use(r) {
  const res = r.res, sim = simNet(res), g = res.gnss, w = res.wifi.serving, fm = res.radio.fm, dab = res.radio.dab;
  if (ST.app === 'speed') { ST.speed.t0 = performance.now(); ST.speed.done = false; ST.key = ''; wantTick(); app.requestRender(); }
  const txtS = [t(sim.name) + ' ' + (sim.serving ? bandText(sim.serving) + ' ' + nf(sim.serving.rsrp) + ' dBm (' + barsWord(sim.bars) + ')' : t('No service')), w ? 'Wi-Fi ' + nf(w.rssi) + ' dBm' + (w.internet ? '' : ' (' + t('no internet') + ')') : 'Wi-Fi: –', 'GPS ' + gnssWord(g), 'FM ' + qualityWord(fm.quality).toLowerCase(), 'DAB ' + qualityWord(dab.quality).toLowerCase()].join(' · ');
  return { value: sim.serving ? sim.serving.rsrp : null, unit: 'dBm', text: txtS + ' (' + t('simulated') + ')', point: r.point, extra: { signals: { room: res.room, networks: res.mobile.map(n => ({ id: n.id, serving: n.serving ? bandText(n.serving) : null, rsrp: n.serving ? n.serving.rsrp : null, bars: n.bars })), wifi: w, gnss: { tracked: g.tracked, visible: g.visible, hdop: g.dop ? g.dop.hdop : null, errH: g.errH }, fm: fm.quality, dab: dab.quality } } };
}
export function setApp(id, delta) {
  const i = APPS.indexOf(ST.app); const n = id ? (APPS.includes(id) ? id : null) : APPS[(i + (delta || 1) + APPS.length) % APPS.length];
  if (!n) throw new Error('Phone apps: ' + APPS.join(', ') + '.');
  ST.app = n; ST.key = ''; if (n === 'speed') { ST.speed.t0 = performance.now(); ST.speed.done = false; } wantTick(); app.requestRender(); app.emit('signals', { what: 'phone-app', app: n }); return n;
}
export const phoneApp = () => ST.app;
export function setNetwork(id) {
  const ids = SG.params().networks.map(n => n.id), cur = SG.params().simNetwork;
  const n = id && ids.includes(id) ? id : ids[(ids.indexOf(cur) + 1) % ids.length];
  SG.setParams({ simNetwork: n }); ST.net = null; ST.dirty = true; ST.key = ''; app.requestRender(); return n;
}
function onKey(e) {
  if (!app.tools || app.tools.selected() !== 'phone' || !app.tools.visible()) return;
  const a = document.activeElement; if (a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)) return;
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.key === 'r' || e.key === 'R') { e.preventDefault(); e.stopImmediatePropagation(); setApp(null, e.shiftKey ? -1 : 1); }
  else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); e.stopImmediatePropagation(); setNetwork(); }
  else if (e.key === 'p' || e.key === 'P') { e.preventDefault(); e.stopImmediatePropagation(); if (app.signals && app.signals.openPanel) app.signals.openPanel(); }
}
export function registerPhone() {
  if (ST.reg) return true;
  if (!app.tools || !app.tools.register) return false;
  if (app.tools.defOf && app.tools.defOf('phone')) { ST.reg = true; return true; }
  app.tools.register({
    id: 'phone', page: 2, labels: { en: 'Mobile phone', es: 'Teléfono móvil', de: 'Mobiltelefon' }, icon: ICON, model: buildPhoneModel, continuous: false,
    desc: () => t('SIMULATED: a phone that shows 4G and 5G coverage of three invented networks, Wi-Fi, FM and DAB radio and a GPS fix computed for this place. R changes app, N the network, P opens the Signals panel, click logs a sample'),
    sample, screen: (r) => screenOf(r), use,
    // not stuck on a wall: the phone shows the signals at the hand; a phone left in a place is a probe of the Signals panel (signals-ui.js), which keeps measuring there.
    // placed-tools.js refuses it by this flag (the T key, the Measurements panel's "Place:" list and app.tools.place say why), and the phone stays a known instrument everywhere else
    placeable: false, notPlaceable: 'The phone shows the signals at your hand: to leave one in a place, add a probe in the Signals panel',
  });
  addEventListener('keydown', onKey, true);
  for (const ev of ['time', 'state', 'svclive', 'signals', 'scenario']) app.on(ev, e => { if (ev === 'signals' && e && (e.what === 'map' || e.what === 'overlay' || e.what === 'phone-app')) return; ST.dirty = true; if (ev === 'time') ST.timeStr = null; if (app.tools.selected() === 'phone') app.requestRender(); });
  ST.reg = true; return true;
}
export const _state = ST;
