// The 3D instruments held in the hand and their screens (tools.js draws them in a small scene of their own).
// buildModel(kind) -> { group, screen: {canvas, tex, W, H} | null, glow: Mesh | null }. An instrument points along -Z; its screen is on the top face.
// drawScreen(screen, sm) paints a screen model:
//   sm = { title, big, unit, level?: {text, color}, bar?: 0..1, spark?: number[], lines?: string[], status, tag?: 'simulated'|'estimated', frozen?: boolean,
//          scan?: {...}, rows?: [[label, value, level]], dots?: n }
// The screen is a canvas texture of 320 px or more per side, painted again only when its model changes (tools.js compares a key).
// screenText(sm) is the same model as plain text, in the page language: what a check reads instead of pixels.
import * as THREE from 'three';
import { t } from './i18n.js';
import { SCAN_R, SCAN_COLOR, tempBig, tempUnit } from './tool-samples.js';
import { PALS, palAt, W as TW, H as TH } from './thermalcam.js';

const col = c => new THREE.Color(c);
const std = (c, r = 0.55, m = 0.15) => new THREE.MeshStandardMaterial({ color: col(c), roughness: r, metalness: m });
const mats = new Map();
const mat = (c, r, m) => { const k = c + '|' + r + '|' + m; let x = mats.get(k); if (!x) { x = std(c, r, m); mats.set(k, x); } return x; };
function box(g, w, h, l, x, y, z, c, rx = 0) { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), mat(c)); m.position.set(x, y, z); m.rotation.x = rx; g.add(m); return m; }
function cyl(g, r, len, x, y, z, c, r2 = r) { const m = new THREE.Mesh(new THREE.CylinderGeometry(r2, r, len, 18), mat(c)); m.rotation.x = Math.PI / 2; m.position.set(x, y, z); g.add(m); return m; }

const SPECS = {   // body colour, screen size (m), canvas size (px)
  ir: { c: '#d9822b', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  air: { c: '#2f8f6b', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  laser: { c: '#c8372d', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  lux: { c: '#d9b52b', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  multi: { c: '#e0b020', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  scan: { c: '#2b5fa8', sw: 0.1, sh: 0.1, W: 320, H: 320 },
  geiger: { c: '#4d5a3a', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  anemo: { c: '#3b7fa8', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  level: { c: '#a8a02b', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  clamp: { c: '#555e6b', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  water: { c: '#2b78a8', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  moisture: { c: '#6b8f3a', sw: 0.088, sh: 0.055, W: 320, H: 200 },
  thermalcam: { c: '#3b4250', sw: 0.09, sh: 0.0675, W: 320, H: 240 },
};

export function buildModel(kind) {
  const g = new THREE.Group(), sp = SPECS[kind];
  let glow = null, screen = null;
  if (kind === 'flash') {
    cyl(g, 0.026, 0.17, 0, 0, 0, '#2c3138'); cyl(g, 0.026, 0.05, 0, 0, -0.1, '#8a929d', 0.04);
    glow = new THREE.Mesh(new THREE.CircleGeometry(0.038, 20), new THREE.MeshBasicMaterial({ color: 0x6a6a55, toneMapped: false })); glow.position.set(0, 0, -0.126); glow.rotation.y = Math.PI; g.add(glow);
    for (let i = 0; i < 4; i++) cyl(g, 0.028, 0.006, 0, 0, 0.02 + i * 0.03, '#15181c');
    return { group: g, screen: null, glow, kind, scale: 0.5, tilt: 0.2 };
  }
  const L = kind === 'scan' ? 0.17 : 0.16, Wd = kind === 'scan' ? 0.12 : 0.1, Hh = 0.034;
  box(g, Wd, Hh, L, 0, 0, 0, sp.c);
  box(g, Wd + 0.004, 0.006, L - 0.012, 0, -Hh / 2 + 0.002, 0, '#1d2127');   // rubber bumper
  // the screen: a bezel and the plane that carries the canvas
  box(g, sp.sw + 0.008, 0.003, sp.sh + 0.008, 0, Hh / 2 + 0.0016, kind === 'scan' ? -0.005 : 0.01, '#14181d');
  const canvas = document.createElement('canvas'); canvas.width = sp.W; canvas.height = sp.H;
  const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const scr = new THREE.Mesh(new THREE.PlaneGeometry(sp.sw, sp.sh), new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }));
  scr.rotation.x = -Math.PI / 2; scr.position.set(0, Hh / 2 + 0.0035, kind === 'scan' ? -0.005 : 0.01); g.add(scr);
  screen = { canvas, tex, W: sp.W, H: sp.H, key: '' };
  switch (kind) {
    case 'ir':   // the gun: a grip below the body, the lens at the front
      box(g, 0.036, 0.075, 0.04, 0, -0.052, 0.045, '#2a2f36', 0.25); cyl(g, 0.022, 0.04, 0, 0.002, -L / 2 - 0.014, '#20242a'); cyl(g, 0.014, 0.01, 0, 0.002, -L / 2 - 0.036, '#5a6470', 0.016);
      break;
    case 'air': for (let i = 0; i < 5; i++) box(g, 0.05, 0.004, 0.004, 0, Hh / 2 + 0.002, -L / 2 + 0.012 + i * 0.006, '#1a4a39'); box(g, 0.02, 0.012, 0.02, 0, 0.002, -L / 2 - 0.008, '#222831'); break;
    case 'laser': cyl(g, 0.009, 0.014, 0, 0.004, -L / 2 - 0.006, '#101214'); cyl(g, 0.004, 0.003, 0.03, 0.004, -L / 2 - 0.003, '#ff3b30'); box(g, 0.012, 0.004, 0.012, -0.03, Hh / 2 + 0.002, 0.065, '#701f1a'); break;
    case 'lux': { const d = new THREE.Mesh(new THREE.SphereGeometry(0.02, 18, 10, 0, Math.PI * 2, 0, Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xf4f1e6, roughness: 0.9 })); d.position.set(0, Hh / 2, -L / 2 + 0.018); g.add(d); break; }
    case 'multi': { cyl(g, 0.014, 0.01, -0.03, Hh / 2 + 0.005, 0.065, '#222'); box(g, 0.004, 0.002, 0.014, -0.03, Hh / 2 + 0.011, 0.065, '#e8e8e8'); for (const x of [-0.03, 0, 0.03]) cyl(g, 0.004, 0.012, x, -0.004, L / 2 + 0.004, '#c8c8c8'); box(g, 0.004, 0.004, 0.09, 0.056, 0.002, -L / 2 - 0.02, '#b33'); break; }
    case 'scan': box(g, 0.1, 0.004, 0.008, 0, Hh / 2 + 0.002, 0.075, '#0c0f13'); cyl(g, 0.012, 0.006, 0, 0.004, -L / 2 - 0.002, '#e8e8e8'); break;
    case 'geiger': cyl(g, 0.012, 0.11, 0.05, 0, -L / 2 - 0.045, '#c0c4c8'); cyl(g, 0.014, 0.006, 0.05, 0, -L / 2 + 0.006, '#202428'); box(g, 0.02, 0.006, 0.02, -0.03, Hh / 2 + 0.003, 0.065, '#e0c020'); break;
    case 'anemo': { const r = new THREE.Group(); r.position.set(0, Hh / 2 + 0.014, -L / 2 + 0.02); g.add(r); cyl(r, 0.003, 0.03, 0, 0, 0, '#aaa'); r.rotation.x = 0; for (let i = 0; i < 3; i++) { const c = new THREE.Mesh(new THREE.SphereGeometry(0.009, 8, 6), mat('#e8e8e8')); const a = i * 2.094; c.position.set(Math.cos(a) * 0.02, 0.012, Math.sin(a) * 0.02); g.add(c); c.position.add(r.position); } break; }
    case 'level': box(g, 0.004, 0.012, 0.15, -Wd / 2 + 0.004, 0.003, 0, '#c8c8c8'); box(g, 0.004, 0.012, 0.15, Wd / 2 - 0.004, 0.003, 0, '#c8c8c8'); break;
    case 'clamp': { const j = new THREE.Mesh(new THREE.TorusGeometry(0.026, 0.007, 8, 24, Math.PI * 1.5), mat('#2a2f36')); j.position.set(0, 0.0, -L / 2 - 0.02); j.rotation.y = 0; g.add(j); break; }
    case 'water': cyl(g, 0.01, 0.06, 0, -0.01, -L / 2 - 0.03, '#b8c0c8'); break;
    case 'thermalcam':   // a compact camera: a big lens with a blue-violet coating in front, a grip below, the screen on the back (the top face here)
      cyl(g, 0.034, 0.05, 0, 0.002, -L / 2 - 0.016, '#1c2025'); cyl(g, 0.026, 0.008, 0, 0.002, -L / 2 - 0.044, '#2b3a66'); cyl(g, 0.012, 0.004, 0, 0.002, -L / 2 - 0.05, '#7a8ab8');
      box(g, 0.038, 0.075, 0.045, 0, -0.052, 0.045, '#2a2f36', 0.25); box(g, 0.012, 0.004, 0.02, 0.04, Hh / 2 + 0.002, -L / 2 + 0.03, '#ff7a1a'); break;
    case 'moisture': box(g, 0.008, 0.004, 0.07, -0.014, -0.004, -L / 2 - 0.035, '#c0c0c0'); box(g, 0.008, 0.004, 0.07, 0.014, -0.004, -L / 2 - 0.035, '#c0c0c0'); break;
    default: break;
  }
  // lens: where the instrument's beam or probe leaves it (model space), for the beam of the laser meter and the pointers
  const lens = { laser: [0.03, 0.004, -L / 2 - 0.006], ir: [0, 0.002, -L / 2 - 0.042], scan: [0, 0.004, -L / 2 - 0.005], thermalcam: [0, 0.002, -L / 2 - 0.052] }[kind] || [0, 0, -L / 2 - 0.01];
  // raise: where the screen is in the model and how big, for the pose that holds the instrument up to the eye (tools.js, tools with `raise`)
  return { group: g, screen, glow, kind, lens, scale: kind === 'scan' ? 0.78 : 1, raise: { c: [0, Hh / 2 + 0.0035, kind === 'scan' ? -0.005 : 0.01], w: sp.sw, h: sp.sh } };
}

// ---------- the screen ----------
const FONT = 'system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif';
const fit = (g, text, size, maxW, weight = '700') => { let s = size; g.font = `${weight} ${s}px ${FONT}`; while (s > 9 && g.measureText(text).width > maxW) { s -= 2; g.font = `${weight} ${s}px ${FONT}`; } return s; };
export const tagText = tag => (tag === 'simulated' ? t('SIMULATED') : tag === 'estimated' ? t('ESTIMATED') : '');
export function screenText(sm) {
  const o = [];
  if (sm.title) o.push(sm.title);
  if (sm.tag) o.push(tagText(sm.tag));
  o.push(sm.big + (sm.unit ? ' ' + sm.unit : ''));
  if (sm.level && sm.level.text) o.push(sm.level.text);
  if (sm.rows) for (const r of sm.rows) o.push(r[0] + ' ' + r[1] + (r[2] ? ' · ' + r[2].label : ''));
  if (sm.lines) o.push(...sm.lines);
  if (sm.status) o.push(sm.status);
  if (sm.frozen) o.push(t('HOLD'));
  return o;
}
function sparkline(g, vals, x, y, w, h, color) {
  if (!vals || vals.length < 2) return;
  let lo = Math.min(...vals), hi = Math.max(...vals); if (hi - lo < 1e-9) { hi = lo + 1; }
  g.strokeStyle = color; g.lineWidth = 2; g.beginPath();
  vals.forEach((v, i) => { const px = x + (i / (vals.length - 1)) * w, py = y + h - ((v - lo) / (hi - lo)) * h; if (i) g.lineTo(px, py); else g.moveTo(px, py); });
  g.stroke();
}
export function drawScreen(screen, sm) {
  if (!screen) return;
  const { canvas: cv, W, H } = screen, g = cv.getContext('2d'), accent = '#7fe3ff', fg = '#eaf6ff', dim = '#8aa2b4';
  if (sm.kind === 'thermalcam' && sm.thermal) { drawThermal(g, screen, sm); return; }
  g.clearRect(0, 0, W, H); g.fillStyle = '#07121a'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#0f2230'; g.fillRect(0, 0, W, 30);
  g.textBaseline = 'middle'; g.textAlign = 'left'; g.fillStyle = accent; fit(g, (sm.title || '').toUpperCase(), 17, W * 0.58); g.fillText((sm.title || '').toUpperCase(), 10, 16);
  const tg = tagText(sm.tag);
  if (tg) { g.textAlign = 'right'; g.fillStyle = '#ffcb3d'; fit(g, tg, 15, W * 0.4); g.fillText(tg, W - 10, 16); }
  if (sm.frozen) { g.textAlign = 'right'; g.fillStyle = '#5dff8f'; g.font = `800 20px ${FONT}`; g.fillText('✓ ' + t('HOLD'), W - 10, 16); }
  if (sm.scan !== undefined && sm.scan !== null || sm.kind === 'scan') { drawScan(g, W, H, sm, fg, dim); return; }
  if (sm.rows) {   // three lines: label, value, level word (the air quality meter)
    let y = 52;
    for (const r of sm.rows) {
      g.textAlign = 'left'; g.fillStyle = dim; g.font = `600 17px ${FONT}`; g.fillText(r[0], 12, y);
      g.textAlign = 'right'; g.fillStyle = fg; const s = fit(g, r[1], 30, W * 0.48, '800'); g.fillText(r[1], W - 12, y - 4);
      void s;
      if (r[2]) { g.textAlign = 'right'; g.fillStyle = r[2].color || accent; fit(g, r[2].label, 15, W * 0.55, '700'); g.fillText(r[2].label, W - 12, y + 18); }
      y += 52;
    }
    g.textAlign = 'center'; g.fillStyle = dim; fit(g, sm.status || '', 15, W - 20, '600'); g.fillText(sm.status || '', W / 2, H - 12);
    return;
  }
  // the big value and its unit
  const big = String(sm.big ?? '--');
  g.textAlign = 'left'; g.fillStyle = fg; fit(g, big, 74, W - 24 - (sm.unit ? 96 : 0), '800'); g.fillText(big, 12, 70);
  if (sm.unit) { const bw = g.measureText(big).width; g.fillStyle = accent; fit(g, sm.unit, 28, W - bw - 30, '700'); g.fillText(sm.unit, 12 + bw + 8, 84); }
  let y = 112;
  if (sm.level && sm.level.text) { g.fillStyle = sm.level.color || accent; g.beginPath(); g.arc(19, y, 7, 0, 7); g.fill(); g.fillStyle = fg; fit(g, sm.level.text, 19, W - 48, '700'); g.fillText(sm.level.text, 33, y); y += 22; }
  g.fillStyle = dim; for (const l of (sm.lines || []).slice(0, 2)) { fit(g, l, 15, W - 20, '600'); g.fillText(l, 12, y); y += 20; }
  if (sm.bar != null) { g.fillStyle = '#16303f'; g.fillRect(12, H - 40, W - 24, 9); g.fillStyle = accent; g.fillRect(12, H - 40, (W - 24) * Math.max(0, Math.min(1, sm.bar)), 9); }
  else if (sm.spark) sparkline(g, sm.spark, 12, H - 42, W - 24, 14, '#4fb8e8');
  g.textAlign = 'left'; g.fillStyle = accent; fit(g, sm.status || '', 16, W - 24 - (sm.dots ? 30 : 0), '700'); g.fillText(sm.status || '', 12, H - 14);
  if (sm.dots) { g.fillStyle = '#ffcb3d'; g.beginPath(); g.arc(W - 20, H - 16, 7, 0, 7); g.fill(); }
}
// the thermal camera's screen: the 160 x 120 picture (painted by thermalcam.js) scaled up, the cross and the spot, the cold and hot markers, the scale, the words
function shadowText(g, s, x, y, align = 'left', color = '#fff') { g.textAlign = align; g.lineWidth = 3; g.strokeStyle = 'rgba(0,0,0,.85)'; g.strokeText(s, x, y); g.fillStyle = color; g.fillText(s, x, y); }
function drawThermal(g, screen, sm) {
  const { W, H } = screen, th = sm.thermal, k = W / TW, sc = screen.small || (screen.small = Object.assign(document.createElement('canvas'), { width: TW, height: TH }));
  sc.getContext('2d').putImageData(new ImageData(th.img, TW, TH), 0, 0);
  g.imageSmoothingEnabled = false; g.drawImage(sc, 0, 0, W, H); g.textBaseline = 'middle';
  const mark = (at, col, text, up) => { const x = at[0] * k + k / 2, y = at[1] * k + k / 2; g.fillStyle = col; g.strokeStyle = '#000'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(x, y + (up ? -7 : 7)); g.lineTo(x - 5, y + (up ? 2 : -2)); g.lineTo(x + 5, y + (up ? 2 : -2)); g.closePath(); g.fill(); g.stroke(); g.font = `700 13px ${FONT}`; shadowText(g, text, Math.min(W - 70, Math.max(4, x + 8)), Math.min(H - 20, Math.max(34, y + (up ? -8 : 10))), 'left', col); };
  mark(th.minAt, '#7fc4ff', tempBig(th.min), false); mark(th.maxAt, '#ff8a6a', tempBig(th.max), true);
  g.strokeStyle = 'rgba(0,0,0,.8)'; g.lineWidth = 3; g.beginPath(); g.moveTo(W / 2 - 12, H / 2); g.lineTo(W / 2 - 4, H / 2); g.moveTo(W / 2 + 4, H / 2); g.lineTo(W / 2 + 12, H / 2); g.moveTo(W / 2, H / 2 - 12); g.lineTo(W / 2, H / 2 - 4); g.moveTo(W / 2, H / 2 + 4); g.lineTo(W / 2, H / 2 + 12); g.stroke();
  g.strokeStyle = '#fff'; g.lineWidth = 1.2; g.stroke();
  g.font = `800 20px ${FONT}`; shadowText(g, sm.big + ' ' + sm.unit, W / 2 + 16, H / 2 - 14);
  // the scale: hot at the top
  const x0 = W - 20, y0 = 34, hh = H - 34 - 38; for (let y = 0; y < hh; y++) { const c = palAt(th.pal, 1 - y / (hh - 1)); g.fillStyle = `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`; g.fillRect(x0, y0 + y, 10, 1.2); }
  g.strokeStyle = '#fff'; g.lineWidth = 1; g.strokeRect(x0 - 0.5, y0 - 0.5, 11, hh + 1);
  g.font = `700 12px ${FONT}`; shadowText(g, tempBig(th.range[1]), x0 - 4, y0 + 6, 'right'); shadowText(g, tempBig((th.range[0] + th.range[1]) / 2), x0 - 4, y0 + hh / 2, 'right'); shadowText(g, tempBig(th.range[0]), x0 - 4, y0 + hh - 6, 'right');
  // the words: palette and range mode on top, the honest label, the surface and the emissivity at the bottom
  g.fillStyle = 'rgba(8,12,18,.72)'; g.fillRect(0, 0, W, 26); g.fillRect(0, H - 30, W, 30);
  g.textAlign = 'left'; g.fillStyle = '#eaf6ff'; g.font = `700 14px ${FONT}`; g.fillText(th.pal.toUpperCase() + ' · ' + (th.locked ? t('LOCK') : t('AUTO')) + ' · ' + tempUnit(), 8, 13);
  const tg = tagText(sm.tag); if (tg) { g.textAlign = 'right'; g.fillStyle = '#ffcb3d'; g.fillText(tg, W - 36, 13); }
  if (sm.frozen) { g.textAlign = 'center'; g.fillStyle = '#5dff8f'; g.font = `800 18px ${FONT}`; g.fillText('✓ ' + t('HOLD'), W / 2, 13); }
  g.textAlign = 'left'; g.fillStyle = '#9fd8ff'; g.font = `600 13px ${FONT}`; let s = sm.status || ''; while (s.length > 12 && g.measureText(s).width > W * 0.62) s = s.slice(0, -2); g.fillText(s, 8, H - 20);
  g.fillStyle = '#c3cfdb'; g.font = `600 11px ${FONT}`; g.fillText(t('emissivity {e} · glass shows its own surface · no sun boost', { e: 0.95 }), 8, H - 7);
}
function drawScan(g, W, H, sm, fg, dim) {
  const sc = sm.scan, cx = W / 2, cy = 30 + 125, R = 112;
  g.fillStyle = '#0b1c28'; g.beginPath(); g.arc(cx, cy, R, 0, 7); g.fill(); g.strokeStyle = '#2d5670'; g.lineWidth = 2; g.stroke();
  g.strokeStyle = '#1b3a4d'; g.lineWidth = 1; g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
  if (sc) {
    const p = sc.point, n = sc.normal, k = R / SCAN_R, floorLike = Math.abs(n[2]) > 0.7;
    const u = floorLike ? [1, 0, 0] : (() => { const x = -n[1], y = n[0], l = Math.hypot(x, y) || 1; return [x / l, y / l, 0]; })();
    const v = floorLike ? [0, 1, 0] : [0, 0, 1];
    const proj = q => { const d = [q.x - p[0], q.y - p[1], q.z - p[2]]; return [d[0] * u[0] + d[1] * u[1] + d[2] * u[2], d[0] * v[0] + d[1] * v[1] + d[2] * v[2], -(d[0] * n[0] + d[1] * n[1] + d[2] * n[2])]; };
    g.save(); g.beginPath(); g.arc(cx, cy, R - 1, 0, 7); g.clip();
    for (const r of sc.runs) {
      const c = SCAN_COLOR(r), w = Math.max(3, Math.min(8, r.d * 420)); g.strokeStyle = c; g.lineWidth = w; g.lineCap = 'round';
      if (!r.inWall) g.setLineDash([6, 5]); else g.setLineDash([]);
      let best = null;
      for (let i = 0; i + 1 < r.pts.length; i++) {
        const a = r.pts[i], b = r.pts[i + 1];
        for (let s = 0; s < 24; s++) {
          const q0 = a.clone().lerp(b, s / 24), q1 = a.clone().lerp(b, (s + 1) / 24), m = q0.clone().lerp(q1, 0.5), dd = Math.hypot(m.x - p[0], m.y - p[1], m.z - p[2]);
          if (dd > SCAN_R) continue;
          const a2 = proj(q0), b2 = proj(q1); g.beginPath(); g.moveTo(cx + a2[0] * k, cy - a2[1] * k); g.lineTo(cx + b2[0] * k, cy - b2[1] * k); g.stroke();
          if (!best || dd < best.dd) best = { dd, x: cx + (a2[0] + b2[0]) / 2 * k, y: cy - (a2[1] + b2[1]) / 2 * k, depth: (a2[2] + b2[2]) / 2 };
        }
      }
      if (best && sc.runs.length <= 4) { g.setLineDash([]); g.fillStyle = fg; g.font = `700 14px ${FONT}`; g.textAlign = 'center'; g.fillText(Math.round(best.depth * 100) + ' cm', Math.max(cx - R + 20, Math.min(cx + R - 20, best.x)), best.y - 10); }
    }
    g.restore(); g.setLineDash([]);
    for (const l of sc.loops) { g.fillStyle = 'rgba(255,176,32,.25)'; g.beginPath(); g.arc(cx, cy, R - 4, 0, 7); g.fill(); break; }
  }
  g.strokeStyle = '#ffffff'; g.lineWidth = 2; g.beginPath(); g.arc(cx, cy, 6, 0, 7); g.stroke();
  g.textAlign = 'left'; g.textBaseline = 'middle';
  const parts = [];
  if (sc) { const nc = sc.runs.filter(r => r.kind === 'cable').length, np = sc.runs.length - nc; if (nc) parts.push(nc === 1 ? t('1 cable') : t('{n} cables', { n: nc })); if (np) parts.push(np === 1 ? t('1 pipe') : t('{n} pipes', { n: np })); if (sc.loops.length) parts.push(sc.loops.length === 1 ? t('1 loop') : t('{n} loops', { n: sc.loops.length })); if (sc.members.length) parts.push(t('{n} structural', { n: sc.members.length })); }
  g.fillStyle = fg; const line = sm.scan ? (parts.length ? parts.join(' · ') : t('nothing inside')) : (sm.lines && sm.lines[0]) || t('no target');
  fit(g, line, 20, W - 24, '700'); g.fillText(line, 12, H - 40);
  g.fillStyle = '#7fe3ff'; fit(g, sm.status || '', 15, W - 24, '600'); g.fillText(sm.status || '', 12, H - 16);
  g.fillStyle = dim; g.font = `600 12px ${FONT}`; g.textAlign = 'right'; g.fillText(t('{r} cm radius', { r: Math.round(SCAN_R * 100) }), W - 10, 46);
}
