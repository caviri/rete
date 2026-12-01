// The drawing editor of the pictures (photos.js opens it). The picture is never changed: the drawing is a list of vector objects in image pixels, kept with the
// photo as JSON ({v, objects, crop, idc}); "Export" draws the picture and the objects into one PNG at the picture's full size.
//
// Objects (image pixels, origin top left; sizes of strokes and text are in "reference pixels" of a 1400 px wide picture and scale with the picture):
//   pts family  {t: 'pen' | 'hl' | 'line' | 'arrow' | 'measure' | 'poly', p: [[x, y, pressure?], ...], closed?, v? (measure: the text)}
//   box family  {t: 'rect' | 'ellipse' | 'text' | 'callout' | 'blur', cx, cy, w, h, rot, text?, n?, note?}
//   every object has id and s = style {c colour, w width, o opacity, d dash 0|1|2, f fill 0|1|2, h arrow head 0..4, sh shadow, size, b bold, bg box, mode, amt}
// The editor: createEditor via openEditor(opts) -> { key(e), close(), add(spec), objects(), select(ids), tool(id), undo(), redo(), exportBlob({caption}), save(), ... }.
// Every change goes through commit(label): the history is a stack of states (undo, redo, up to 200); Save keeps the state with the photo.
// Tools (keys in the tooltips): V select, A arrow, L line, P pen, H highlighter, R rectangle, O ellipse, G polygon, T text, N callout, D dimension, B blur, C crop, E eraser, I eyedropper.
import { app } from './app.js';
import { t } from './i18n.js';
import { esc } from './shared.js';

const FONT = 'ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif';
export const COLORS = ['#e5252a', '#ff8a00', '#ffd400', '#1fb34d', '#2d6cdf', '#d6279b', '#ffffff', '#111111'];
const REF = 1400, STYLES_KEY = 'reteBuilding.annotate.styles.v1';
const kOf = w => Math.max(0.5, w / REF);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const hyp = Math.hypot;
const strip = (k, v) => (k[0] === '_' ? undefined : v);
const clone = o => JSON.parse(JSON.stringify(o, strip));

const DEF = {
  pen: { c: COLORS[0], w: 4, o: 1, d: 0, sh: 1 }, hl: { c: COLORS[2], w: 22, o: 0.45, d: 0 }, line: { c: COLORS[0], w: 4, o: 1, d: 0, sh: 1 },
  arrow: { c: COLORS[0], w: 4, o: 1, d: 0, h: 1, sh: 1 }, rect: { c: COLORS[0], w: 4, o: 1, d: 0, f: 0, sh: 1 }, ellipse: { c: COLORS[0], w: 4, o: 1, d: 0, f: 0, sh: 1 },
  poly: { c: COLORS[0], w: 4, o: 1, d: 0, f: 1, sh: 1 }, text: { c: COLORS[0], size: 34, b: 1, bg: 0, o: 1 }, callout: { c: COLORS[0], size: 36, o: 1 },
  measure: { c: COLORS[2], w: 3, o: 1, size: 26 }, blur: { mode: 0, amt: 14 },
};
const TOOLS = [
  ['select', 'V', 'Select and move'], ['arrow', 'A', 'Arrow'], ['line', 'L', 'Line'], ['pen', 'P', 'Pen'], ['hl', 'H', 'Highlighter'], ['rect', 'R', 'Rectangle'], ['ellipse', 'O', 'Ellipse'], ['poly', 'G', 'Polygon'],
  ['text', 'T', 'Text'], ['callout', 'N', 'Numbered marker'], ['measure', 'D', 'Dimension'], ['blur', 'B', 'Blur or pixelate'], ['crop', 'C', 'Crop'], ['eraser', 'E', 'Eraser'], ['eyedrop', 'I', 'Eyedropper'],
];
const P = d => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const TI = {
  select: '<path d="M6 3l12 9-5.5 1 3 6-2.5 1.2-3-6L6 18z"/>', arrow: '<path d="M5 19L19 5M19 5h-8M19 5v8"/>', line: '<path d="M5 19L19 5"/>', pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/>',
  hl: '<path d="M5 18l4 2 9-9-4-4-9 9zM14 7l4 4M4 22h8"/>', rect: '<rect x="4" y="6" width="16" height="12" rx="1"/>', ellipse: '<ellipse cx="12" cy="12" rx="8" ry="6"/>', poly: '<path d="M5 17l3-11 10 2 1 9z"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>', callout: '<circle cx="12" cy="12" r="8"/><path d="M11 9l2-1v8"/>', measure: '<path d="M4 15h16M4 12v6M20 12v6M9 15v-2M14 15v-2"/>',
  blur: '<rect x="4" y="4" width="16" height="16" rx="1"/><path d="M4 9h5M13 9h7M4 14h9M16 14h4M9 19v-5"/>', crop: '<path d="M7 3v14h14M3 7h14v14"/>', eraser: '<path d="M4 16l8-9 7 6-5 6H8zM9 20h11"/>',
  eyedrop: '<path d="M14 5l5 5M16 3l5 5-3 3-5-5zM13 8L4 17v3h3l9-9"/>',
  undo: '<path d="M9 7L4 12l5 5M4 12h10a6 6 0 0 1 0 12"/>', redo: '<path d="M15 7l5 5-5 5M20 12H10a6 6 0 0 0 0 12"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>',
  save: '<path d="M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6"/>', down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>', copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  front: '<rect x="8" y="8" width="12" height="12" rx="1"/><path d="M4 16V6a2 2 0 0 1 2-2h10"/>', back: '<rect x="4" y="4" width="12" height="12" rx="1"/><path d="M8 20h10a2 2 0 0 0 2-2V8"/>',
  trash: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>', view: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>', plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>', fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  reset: '<path d="M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4"/>',
};

// ---------------------------------------------------------------- the shapes
const MG = document.createElement('canvas').getContext('2d');
const lum = c => { const h = c.replace('#', ''), v = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
const ink = c => (lum(c) > 0.62 ? '#111111' : '#ffffff');
const BOX = new Set(['rect', 'ellipse', 'text', 'callout', 'blur']);
function layout(o, k) {   // text and callout take their size from the style
  if (o.t === 'text') {
    const sz = o.s.size * k; MG.font = `${o.s.b ? 700 : 500} ${sz}px ${FONT}`;
    const lines = String(o.text || '').split('\n'); let w = 0; for (const l of lines) w = Math.max(w, MG.measureText(l).width);
    o._lines = lines; o._sz = sz; o._pad = sz * 0.3; o.w = Math.max(sz * 0.7, w) + 2 * o._pad; o.h = lines.length * sz * 1.25 + 2 * o._pad - sz * 0.25;
  } else if (o.t === 'callout') { o.w = o.h = o.s.size * k; }
}
const rot = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
function segDist(px, py, ax, ay, bx, by) { const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy; let u = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0; u = clamp(u, 0, 1); return hyp(px - ax - u * dx, py - ay - u * dy); }
function inPoly(x, y, p) { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > y) !== (p[j][1] > y) && x < (p[j][0] - p[i][0]) * (y - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) c = !c; return c; }
const dashOf = (o, k) => { const w = (o.s.w || 4) * k; return o.s.d === 1 ? [w * 3, w * 2.2] : o.s.d === 2 ? [0.1, w * 2.1] : []; };
function strokeStyle(g, o, k) { g.strokeStyle = o.s.c; g.fillStyle = o.s.c; g.lineWidth = (o.s.w || 4) * k; g.lineCap = 'round'; g.lineJoin = 'round'; g.setLineDash(dashOf(o, k)); }
const shadow = (g, o, k) => { if (o.s.sh) { g.shadowColor = 'rgba(0,0,0,.38)'; g.shadowBlur = 5 * k; g.shadowOffsetY = 1.6 * k; } };
function smoothPath(g, p) {
  g.moveTo(p[0][0], p[0][1]);
  if (p.length < 3) { for (let i = 1; i < p.length; i++) g.lineTo(p[i][0], p[i][1]); return; }
  for (let i = 1; i < p.length - 1; i++) g.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
  g.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
}
function drawArrow(g, o, k) {
  const [a, b] = o.p, w = o.s.w * k, len = hyp(b[0] - a[0], b[1] - a[1]); if (len < 1) return;
  const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len, nx = -uy, ny = ux, L = Math.min(Math.max(12 * k, w * 4.6), len * 0.8), hw = L * 0.46, h = o.s.h ?? 1;
  strokeStyle(g, o, k); shadow(g, o, k);
  const head = (tx, ty, dx, dy) => {   // a head with its tip at (tx, ty) pointing along (dx, dy)
    const bx = tx - dx * L, by = ty - dy * L, nx2 = -dy, ny2 = dx;
    g.beginPath(); if (h === 2) { g.moveTo(bx + nx2 * hw, by + ny2 * hw); g.lineTo(tx, ty); g.lineTo(bx - nx2 * hw, by - ny2 * hw); g.setLineDash([]); g.stroke(); }
    else { g.moveTo(tx, ty); g.lineTo(bx + nx2 * hw, by + ny2 * hw); g.lineTo(bx - nx2 * hw, by - ny2 * hw); g.closePath(); g.setLineDash([]); g.fill(); g.stroke(); }
  };
  let sa = a, sb = b;
  if (h === 1 || h === 3 || h === 4) sb = [b[0] - ux * L * 0.8, b[1] - uy * L * 0.8];
  if (h === 3) sa = [a[0] + ux * L * 0.8, a[1] + uy * L * 0.8];
  g.beginPath(); g.moveTo(sa[0], sa[1]); g.lineTo(sb[0], sb[1]); g.stroke();
  if (h) head(b[0], b[1], ux, uy);
  if (h === 3) head(a[0], a[1], -ux, -uy);
  if (h === 4) { g.beginPath(); g.arc(a[0], a[1], Math.max(w * 1.5, 4 * k), 0, 7); g.fill(); }
  void nx; void ny;
}
function drawMeasure(g, o, k) {
  const [a, b] = o.p, w = o.s.w * k, len = hyp(b[0] - a[0], b[1] - a[1]); if (len < 1) return;
  const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len, tk = 9 * k + w;
  strokeStyle(g, o, k); shadow(g, o, k); g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]);
  for (const q of [a, b]) { g.moveTo(q[0] - uy * tk, q[1] + ux * tk); g.lineTo(q[0] + uy * tk, q[1] - ux * tk); } g.stroke();
  if (!o.v) return;
  const sz = o.s.size * k; let ang = Math.atan2(b[1] - a[1], b[0] - a[0]); if (ang > Math.PI / 2) ang -= Math.PI; if (ang < -Math.PI / 2) ang += Math.PI;
  g.save(); g.shadowColor = 'transparent'; g.translate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2); g.rotate(ang); g.font = `700 ${sz}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  const tw = g.measureText(o.v).width + sz * 0.7, th = sz * 1.35, oy = -(th / 2 + tk + 2 * k);
  g.globalAlpha = 0.82; g.fillStyle = '#10151c'; g.beginPath(); g.roundRect(-tw / 2, oy - th / 2, tw, th, th * 0.3); g.fill(); g.globalAlpha = 1; g.fillStyle = o.s.c; g.fillText(o.v, 0, oy + sz * 0.04); g.restore();
}
function drawBlur(g, o, k, img) {
  if (!img) return; const ps = Math.max(2, (o.s.amt || 14) * k), x0 = Math.max(0, o.cx - o.w / 2), y0 = Math.max(0, o.cy - o.h / 2), x1 = Math.min(img.width, o.cx + o.w / 2), y1 = Math.min(img.height, o.cy + o.h / 2);
  const w = x1 - x0, h = y1 - y0; if (w < 1 || h < 1) return;
  g.save(); g.beginPath(); g.rect(x0, y0, w, h); g.clip(); g.shadowColor = 'transparent';
  if (o.s.mode === 1 && typeof g.filter === 'string') { g.filter = `blur(${ps * 0.7}px)`; g.drawImage(img, 0, 0); g.filter = 'none'; }
  else { const tw = Math.max(1, Math.ceil(w / ps)), th = Math.max(1, Math.ceil(h / ps)), c = document.createElement('canvas'); c.width = tw; c.height = th; c.getContext('2d').drawImage(img, x0, y0, w, h, 0, 0, tw, th); g.imageSmoothingEnabled = false; g.drawImage(c, 0, 0, tw, th, x0, y0, tw * ps, th * ps); g.imageSmoothingEnabled = true; }
  g.restore();
}
function drawObj(g, o, c) {
  const k = c.k; g.save(); g.globalAlpha = o.s.o ?? 1; g.globalCompositeOperation = 'source-over';
  switch (o.t) {
    case 'pen': case 'hl': {
      strokeStyle(g, o, k); if (o.t === 'hl') { g.globalCompositeOperation = 'multiply'; g.lineCap = 'butt'; g.lineJoin = 'round'; } else shadow(g, o, k);
      const p = o.p; if (!p.length) break;
      if (p.length === 1) { g.beginPath(); g.arc(p[0][0], p[0][1], o.s.w * k / 2, 0, 7); g.fill(); break; }
      if (o.t === 'pen' && p.some(q => q[2] != null && q[2] !== 0.5)) {   // a pen with pressure: the width follows it
        for (let i = 1; i < p.length; i++) { g.lineWidth = o.s.w * k * (0.3 + 1.2 * (((p[i][2] ?? 0.5) + (p[i - 1][2] ?? 0.5)) / 2)); g.beginPath(); g.moveTo(p[i - 1][0], p[i - 1][1]); g.lineTo(p[i][0], p[i][1]); g.stroke(); }
      } else { g.beginPath(); smoothPath(g, p); g.stroke(); }
      break;
    }
    case 'line': { strokeStyle(g, o, k); shadow(g, o, k); g.beginPath(); g.moveTo(o.p[0][0], o.p[0][1]); g.lineTo(o.p[1][0], o.p[1][1]); g.stroke(); break; }
    case 'arrow': drawArrow(g, o, k); break;
    case 'measure': drawMeasure(g, o, k); break;
    case 'poly': {
      strokeStyle(g, o, k); shadow(g, o, k); g.beginPath(); o.p.forEach((q, i) => (i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]))); if (o.closed) g.closePath();
      if (o.closed && o.s.f) { g.save(); g.globalAlpha *= o.s.f === 1 ? 0.28 : 1; g.fill(); g.restore(); } g.stroke(); break;
    }
    case 'rect': case 'ellipse': {
      strokeStyle(g, o, k); shadow(g, o, k); g.translate(o.cx, o.cy); g.rotate(o.rot || 0); g.beginPath();
      if (o.t === 'rect') g.rect(-o.w / 2, -o.h / 2, o.w, o.h); else g.ellipse(0, 0, Math.abs(o.w / 2), Math.abs(o.h / 2), 0, 0, Math.PI * 2);
      if (o.s.f) { g.save(); g.globalAlpha *= o.s.f === 1 ? 0.28 : 1; g.shadowColor = 'transparent'; g.fill(); g.restore(); } g.stroke(); break;
    }
    case 'text': {
      layout(o, k); if (c.editing === o.id) break;
      g.translate(o.cx, o.cy); g.rotate(o.rot || 0); g.font = `${o.s.b ? 700 : 500} ${o._sz}px ${FONT}`; g.textBaseline = 'middle'; g.textAlign = 'left';
      if (o.s.bg) { g.fillStyle = o.s.c; g.beginPath(); g.roundRect(-o.w / 2, -o.h / 2, o.w, o.h, o._sz * 0.25); g.fill(); }
      const col = o.s.bg ? ink(o.s.c) : o.s.c; g.lineJoin = 'round';
      o._lines.forEach((l, i) => {
        const x = -o.w / 2 + o._pad, y = -o.h / 2 + o._pad + o._sz * 1.25 * (i + 0.5) - o._sz * 0.12;
        if (!o.s.bg) { g.strokeStyle = ink(o.s.c) === '#ffffff' ? 'rgba(255,255,255,.85)' : 'rgba(17,17,17,.85)'; g.lineWidth = o._sz * 0.2; g.strokeText(l, x, y); }
        g.fillStyle = col; g.fillText(l, x, y);
      });
      break;
    }
    case 'callout': {
      layout(o, k); const r = o.w / 2; g.translate(o.cx, o.cy); shadow(g, o, k);
      g.fillStyle = o.s.c; g.beginPath(); g.arc(0, 0, r, 0, 7); g.fill(); g.shadowColor = 'transparent'; g.lineWidth = r * 0.14; g.strokeStyle = ink(o.s.c) === '#ffffff' ? 'rgba(255,255,255,.95)' : 'rgba(17,17,17,.9)'; g.stroke();
      g.fillStyle = ink(o.s.c); g.font = `800 ${r * (o.n > 9 ? 0.95 : 1.15)}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(o.n), 0, r * 0.06); break;
    }
    case 'blur': drawBlur(g, o, k, c.img); break;
    default: break;
  }
  g.restore();
}
function drawAll(g, objs, c) { for (const o of objs) drawObj(g, o, c); }

// ---- geometry: bounding boxes, hit tests, frames
function bbox(o, k) {
  if (BOX.has(o.t)) { layout(o, k); const a = o.rot || 0, cs = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => rot(x * o.w / 2, y * o.h / 2, a)); const xs = cs.map(q => o.cx + q[0]), ys = cs.map(q => o.cy + q[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; }
  const xs = o.p.map(q => q[0]), ys = o.p.map(q => q[1]), pad = ((o.s.w || 4) * k) / 2 + (o.t === 'measure' ? 12 * k : 0);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}
function hit(o, x, y, tol, k) {
  if (BOX.has(o.t)) {
    layout(o, k); const [lx, ly] = rot(x - o.cx, y - o.cy, -(o.rot || 0)), hw = o.w / 2, hh = o.h / 2;
    if (o.t === 'ellipse') { const r = hyp(lx / (hw || 1), ly / (hh || 1)), tn = tol / Math.max(1, Math.min(hw, hh)); return o.s.f ? r <= 1 + tn : Math.abs(r - 1) <= tn + (o.s.w * k / 2) / Math.max(1, Math.min(hw, hh)); }
    if (o.t === 'rect' && !o.s.f) { const sw = o.s.w * k / 2 + tol; return Math.abs(lx) <= hw + sw && Math.abs(ly) <= hh + sw && !(Math.abs(lx) < hw - sw && Math.abs(ly) < hh - sw); }
    return Math.abs(lx) <= hw + tol && Math.abs(ly) <= hh + tol;
  }
  const p = o.p, r = (o.s.w || 4) * k / 2 + tol;
  if (o.t === 'poly' && o.closed && o.s.f && inPoly(x, y, p)) return true;
  if (o.t === 'measure') { const m = bbox(o, k); if (segDist(x, y, p[0][0], p[0][1], p[1][0], p[1][1]) <= r) return true; return !!o.v && x >= m[0] && x <= m[2] && y >= m[1] - 30 * k && y <= m[3]; }
  if (p.length === 1) return hyp(x - p[0][0], y - p[0][1]) <= r + 2;
  for (let i = 1; i < p.length; i++) if (segDist(x, y, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) <= r) return true;
  return !!(o.t === 'poly' && o.closed && segDist(x, y, p[p.length - 1][0], p[p.length - 1][1], p[0][0], p[0][1]) <= r);
}
const twoPoint = o => o.t === 'line' || o.t === 'arrow' || o.t === 'measure';
function frameOf(o, k) {
  if (BOX.has(o.t)) { layout(o, k); return { cx: o.cx, cy: o.cy, w: o.w, h: o.h, rot: o.rot || 0 }; }
  const b = bbox(o, k); return { cx: (b[0] + b[2]) / 2, cy: (b[1] + b[3]) / 2, w: Math.max(2, b[2] - b[0]), h: Math.max(2, b[3] - b[1]), rot: 0 };
}
// put the object (a copy of the original, o0, with its frame f0) into the frame f1
function setFrame(o, o0, f0, f1, k) {
  if (BOX.has(o.t)) {
    o.cx = f1.cx; o.cy = f1.cy; o.rot = f1.rot;
    if (o.t === 'text') o.s.size = clamp(o0.s.size * (f1.h / f0.h), 8, 400); else if (o.t === 'callout') o.s.size = clamp(o0.s.size * (f1.w / f0.w), 10, 300); else { o.w = Math.max(2, f1.w); o.h = Math.max(2, f1.h); }
    return;
  }
  const sx = f1.w / f0.w, sy = f1.h / f0.h, d = f1.rot - f0.rot;
  o.p = o0.p.map(q => { const [rx, ry] = rot((q[0] - f0.cx) * sx, (q[1] - f0.cy) * sy, d); return [f1.cx + rx, f1.cy + ry, ...(q.length > 2 ? [q[2]] : [])]; });
}
const translate = (o, o0, dx, dy) => { if (BOX.has(o.t)) { o.cx = o0.cx + dx; o.cy = o0.cy + dy; } else o.p = o0.p.map(q => [q[0] + dx, q[1] + dy, ...(q.length > 2 ? [q[2]] : [])]); };

// ---------------------------------------------------------------- the flat picture
const clampCrop = (c, img) => { const x = clamp(Math.round(c.x), 0, img.width - 2), y = clamp(Math.round(c.y), 0, img.height - 2); return { x, y, w: clamp(Math.round(c.w), 2, img.width - x), h: clamp(Math.round(c.h), 2, img.height - y) }; };
// the picture and its drawing, cropped, with a strip under it for the caption and the notes of the numbered markers; caption null: none
export function renderFlat(img, ann, o = {}) {
  const k = kOf(img.width), objs = ann && ann.objects ? ann.objects : [], crop = ann && ann.crop ? clampCrop(ann.crop, img) : { x: 0, y: 0, w: img.width, h: img.height };
  const notes = o.notes === false ? [] : objs.filter(x => x.t === 'callout' && x.note).sort((a, b) => a.n - b.n);
  const fs = Math.max(14, Math.round(crop.w / 58)), rows = (o.caption ? 1 : 0) + notes.length, stripH = rows ? Math.round(fs * 1.7 * rows + fs * 0.9) : 0;
  const c = document.createElement('canvas'); c.width = crop.w; c.height = crop.h + stripH; const g = c.getContext('2d');
  g.drawImage(img, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
  g.save(); g.beginPath(); g.rect(0, 0, crop.w, crop.h); g.clip(); g.translate(-crop.x, -crop.y); drawAll(g, objs, { k, img }); g.restore();
  if (stripH) {
    g.fillStyle = '#101822'; g.fillRect(0, crop.h, crop.w, stripH); g.textBaseline = 'middle'; g.textAlign = 'left'; let y = crop.h + fs * 0.45 + fs * 0.85;
    if (o.caption) {
      let s = fs; g.font = `600 ${s}px ${FONT}`; while (s > 10 && g.measureText(o.caption).width > crop.w - 2 * fs) { s -= 1; g.font = `600 ${s}px ${FONT}`; }
      let txt = o.caption; while (txt.length > 4 && g.measureText(txt).width > crop.w - 2 * fs) txt = txt.slice(0, -2); if (txt !== o.caption) txt = txt.trimEnd() + '…';
      g.fillStyle = '#ffffff'; g.fillText(txt, fs, y); y += fs * 1.7;
    }
    for (const n of notes) {
      g.fillStyle = n.s.c; g.beginPath(); g.arc(fs * 1.4, y, fs * 0.62, 0, 7); g.fill(); g.fillStyle = ink(n.s.c); g.font = `800 ${fs * 0.8}px ${FONT}`; g.textAlign = 'center'; g.fillText(String(n.n), fs * 1.4, y + 1); g.textAlign = 'left';
      g.fillStyle = '#e8eef6'; g.font = `500 ${fs}px ${FONT}`; g.fillText(n.note, fs * 2.5, y); y += fs * 1.7;
    }
  }
  return c;
}
// shapes from outside (the WebMCP tool): {type, from, to | x, y, w, h | x, y, text | x, y, n, note, color, width}; coordinates in picture pixels
export function addObjects(ann, shapes, imgW) {
  const out = { v: 1, objects: clone((ann && ann.objects) || []), crop: ann && ann.crop ? { ...ann.crop } : null, idc: (ann && ann.idc) || 0 }; const k = kOf(imgW);
  let idc = Math.max(out.idc, ...out.objects.map(o => +String(o.id).slice(1) || 0));
  for (const sp of shapes || []) {
    const ty = { box: 'rect', circle: 'ellipse', polygon: 'poly', marker: 'callout' }[sp.type] || sp.type, st = { ...DEF[ty] };
    if (!DEF[ty]) throw new Error('Unknown shape type "' + sp.type + '". Types: arrow, line, rect, ellipse, text, callout, blur, pen, polygon.');
    if (sp.color) st.c = String(sp.color); if (sp.width) st.w = +sp.width; if (sp.size) st.size = +sp.size;
    const o = { id: 'a' + (++idc), t: ty, s: st };
    if (twoPoint(o)) { o.p = [sp.from, sp.to].map(q => [+q[0], +q[1]]); if (ty === 'measure') o.v = sp.value || ''; }
    else if (ty === 'pen' || ty === 'poly') { o.p = (sp.points || []).map(q => [+q[0], +q[1]]); if (ty === 'poly') o.closed = true; }
    else if (ty === 'text') { o.text = String(sp.text || ''); o.rot = 0; layout(o, k); o.cx = +sp.x + o.w / 2; o.cy = +sp.y + o.h / 2; }
    else if (ty === 'callout') { o.n = sp.n || 1 + Math.max(0, ...out.objects.filter(x => x.t === 'callout').map(x => x.n)); o.note = sp.note || ''; o.cx = +sp.x; o.cy = +sp.y; o.rot = 0; }
    else { o.w = Math.abs(+sp.w); o.h = Math.abs(+sp.h); o.cx = +sp.x + o.w / 2; o.cy = +sp.y + o.h / 2; o.rot = 0; }
    out.objects.push(o);
  }
  out.idc = idc; return clone(out);
}

// ---------------------------------------------------------------- the editor
export function openEditor(opts) {
  const img = opts.image, K = kOf(img.width), IW = img.width, IH = img.height;
  let styles = clone(DEF); try { const s = JSON.parse(localStorage.getItem(STYLES_KEY) || '{}'); for (const key of Object.keys(s)) if (styles[key]) Object.assign(styles[key], s[key]); } catch { /* no storage */ }
  const saveStyles = () => { try { localStorage.setItem(STYLES_KEY, JSON.stringify(styles)); } catch { /* no storage */ } };
  const doc = { objects: opts.ann && opts.ann.objects ? clone(opts.ann.objects) : [], crop: opts.ann && opts.ann.crop ? { ...opts.ann.crop } : null };
  let idc = Math.max((opts.ann && opts.ann.idc) || 0, ...doc.objects.map(o => +String(o.id).slice(1) || 0));
  const E = { tool: 'arrow', sel: new Set(), view: { s: 1, ox: 0, oy: 0 }, fitted: true, tmp: null, editing: null, clip: null, pasteN: 0, savedAt: 0, dirty: false, closed: false, caption: !!opts.captionDefault };
  const nid = () => 'a' + (++idc);
  // ---- history: a stack of states
  const snap = () => JSON.stringify({ o: doc.objects, c: doc.crop }, strip);
  let hist = [{ label: 'open', state: snap() }], hi = 0, savedHi = 0;
  function load(state) { const s = JSON.parse(state); doc.objects = s.o; doc.crop = s.c; for (const id of [...E.sel]) if (!doc.objects.some(o => o.id === id)) E.sel.delete(id); }
  function commit(label) {
    const s = snap(), now = Date.now(); if (s === hist[hi].state) return false;
    if (label === 'style' && hist[hi].label === 'style' && now - hist[hi].t < 900 && hi > savedHi) { hist[hi] = { label, state: s, t: now }; afterChange(); return true; }   // a slider is one step, not one per tick
    hist.length = hi + 1; hist.push({ label, state: s, t: now }); hi++; if (hist.length > 200) { hist.shift(); hi--; savedHi--; } afterChange(); return true; }
  function undo() { if (hi <= 0) return false; finishEdit(true); hi--; load(hist[hi].state); afterChange(); return true; }
  function redo() { if (hi >= hist.length - 1) return false; hi++; load(hist[hi].state); afterChange(); return true; }
  function afterChange() { E.dirty = hi !== savedHi; syncBar(); redraw(); }

  // ---- the page
  const root = document.createElement('div'); root.className = 'ann'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', t('Draw on a picture'));
  const btn = (id, icon, label, extra = '') => `<button type="button" class="ab" data-id="${id}" title="${esc(label)}" aria-label="${esc(label)}"${extra}>${P(icon)}</button>`;
  root.innerHTML = `<style>${EDITOR_CSS}</style>
    <div class="ann-top" role="toolbar" aria-label="${t('Picture')}">
      ${btn('close', TI.x, t('Close') + ' (Esc)')}<input class="an-name" type="text" aria-label="${t('Name')}" value="${esc(opts.name || '')}">
      <span class="sp"></span>${btn('undo', TI.undo, t('Undo') + ' (Ctrl+Z)')}${btn('redo', TI.redo, t('Redo') + ' (Ctrl+Shift+Z)')}
      <span class="sp"></span>${btn('zout', TI.minus, t('Zoom out') + ' (-)')}<button type="button" class="ab zr" data-id="z100" title="${t('Actual size')} (1)" aria-label="${t('Actual size')}">100%</button>${btn('zin', TI.plus, t('Zoom in') + ' (+)')}${btn('fit', TI.fit, t('Fit to the window') + ' (0)')}
      <span class="sp"></span>${opts.hasView ? btn('view', TI.view, t('Go back to this view')) : ''}${btn('reset', TI.reset, t('Remove all drawing'))}
      <label class="cap"><input type="checkbox" class="an-cap" aria-label="${t('Caption')}"${E.caption ? ' checked' : ''}> <span>${t('Caption')}</span></label>
      <button type="button" class="ab wide" data-id="png" title="${t('Export a PNG with the drawing')}">${P(TI.down)}<span>PNG</span></button>${btn('copy', TI.copy, t('Copy to the clipboard'))}
      <button type="button" class="ab wide pri" data-id="save" title="${t('Save the drawing with the picture')} (Ctrl+S)">${P(TI.save)}<span>${t('Save')}</span></button><span class="an-st" role="status" aria-live="polite"></span>
    </div>
    <div class="ann-stage"><canvas class="an-cv" role="img" aria-label="${esc(opts.name || t('Picture'))}" tabindex="0"></canvas></div>
    <div class="ann-style" role="toolbar" aria-label="${t('Style')}"></div>
    <div class="ann-tools" role="toolbar" aria-label="${t('Tools')}" aria-orientation="vertical">${TOOLS.map(([id, key, name]) => `<button type="button" class="ab tl" data-tool="${id}" title="${esc(t(name))} (${key})" aria-label="${esc(t(name))}" aria-pressed="false">${P(TI[id])}</button>`).join('')}
      <span class="sp"></span>${btn('front', TI.front, t('Bring to the front') + ' (])')}${btn('back', TI.back, t('Send to the back') + ' ([)')}${btn('del', TI.trash, t('Delete') + ' (Del)')}</div>`;
  document.body.appendChild(root);
  const $ = s => root.querySelector(s), cv = $('.an-cv'), g = cv.getContext('2d'), stage = $('.ann-stage'), bar = $('.ann-style'), st = $('.an-st');
  const say = m => { st.textContent = m; };

  // ---- the view
  const V = E.view, dpr = () => Math.min(2, devicePixelRatio || 1);
  const toImg = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left - V.ox) / V.s, (e.clientY - r.top - V.oy) / V.s]; };
  const toScr = (x, y) => { const r = cv.getBoundingClientRect(); return [r.left + V.ox + x * V.s, r.top + V.oy + y * V.s]; };
  function fit() { const r = cv.getBoundingClientRect(), s = Math.min(r.width / IW, r.height / IH) * 0.96; V.s = s || 1; V.ox = (r.width - IW * V.s) / 2; V.oy = (r.height - IH * V.s) / 2; E.fitted = true; redraw(); }
  function zoomAt(f, cx, cy) { const r = cv.getBoundingClientRect(); cx = cx ?? r.width / 2; cy = cy ?? r.height / 2; const s = clamp(V.s * f, 0.04, 24), q = s / V.s; V.ox = cx - (cx - V.ox) * q; V.oy = cy - (cy - V.oy) * q; V.s = s; E.fitted = false; redraw(); }
  function resize() { const r = stage.getBoundingClientRect(), d = dpr(); cv.style.width = r.width + 'px'; cv.style.height = r.height + 'px'; cv.width = Math.max(1, Math.round(r.width * d)); cv.height = Math.max(1, Math.round(r.height * d)); if (E.fitted) fit(); else redraw(); }
  let raf = 0; function redraw() { if (E.closed || raf) return; raf = requestAnimationFrame(() => { raf = 0; paint(); }); }
  const dark = () => (document.documentElement.dataset.theme !== 'light');

  // ---- painting
  function paint() {
    if (E.closed) return; const d = dpr();
    g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = dark() ? '#0b0f15' : '#d9e0ea'; g.fillRect(0, 0, cv.width, cv.height);
    g.setTransform(d * V.s, 0, 0, d * V.s, d * V.ox, d * V.oy); g.imageSmoothingEnabled = V.s < 3; g.imageSmoothingQuality = 'high';
    g.shadowColor = 'rgba(0,0,0,.5)'; g.shadowBlur = 18; g.fillStyle = '#000'; g.fillRect(0, 0, IW, IH); g.shadowColor = 'transparent';
    g.drawImage(img, 0, 0);
    const c = { k: K, img, editing: E.editing && E.editing.id };
    drawAll(g, doc.objects, c); if (E.tmp) drawObj(g, E.tmp, c);
    if (E.poly && E.polyHover) drawObj(g, { t: 'line', p: [E.poly.p[E.poly.p.length - 1], E.polyHover], s: { ...E.poly.s, d: 1 } }, c);
    const cr = E.cropDrag || doc.crop;
    if (cr) { g.save(); g.fillStyle = 'rgba(0,0,0,.55)'; g.beginPath(); g.rect(0, 0, IW, IH); g.rect(cr.x, cr.y, cr.w, cr.h); g.fill('evenodd'); g.strokeStyle = '#fff'; g.lineWidth = 1.5 / V.s; g.setLineDash([6 / V.s, 4 / V.s]); g.strokeRect(cr.x, cr.y, cr.w, cr.h); g.restore(); }
    g.setTransform(d, 0, 0, d, 0, 0); g.setLineDash([]);
    const accent = getComputedStyle(root).getPropertyValue('--accent').trim() || '#5aa9ff';
    const objs = doc.objects.filter(o => E.sel.has(o.id));
    for (const o of objs) { const b = bbox(o, K), p0 = toLocal(b[0], b[1]), p1 = toLocal(b[2], b[3]); g.strokeStyle = accent; g.lineWidth = 1; g.setLineDash([4, 3]); if (!BOX.has(o.t) || objs.length > 1) g.strokeRect(p0[0], p0[1], p1[0] - p0[0], p1[1] - p0[1]); g.setLineDash([]); }
    if (objs.length === 1 && E.tool === 'select') for (const h of handlesOf(objs[0])) { g.beginPath(); if (h.kind === 'rot') g.arc(h.x, h.y, 6, 0, 7); else g.rect(h.x - 5, h.y - 5, 10, 10); g.fillStyle = '#fff'; g.fill(); g.strokeStyle = accent; g.lineWidth = 1.6; g.stroke(); }
    if (objs.length === 1 && E.tool === 'select' && BOX.has(objs[0].t)) { const f = frameOf(objs[0], K), cs = [[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]].map(([x, y]) => { const [rx, ry] = rot(x * f.w / 2, y * f.h / 2, f.rot); return toLocal(f.cx + rx, f.cy + ry); }); g.strokeStyle = accent; g.lineWidth = 1; g.beginPath(); cs.forEach((q, i) => (i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]))); g.stroke(); }
    if (E.marquee) { const m = E.marquee, a = toLocal(Math.min(m[0], m[2]), Math.min(m[1], m[3])), b = toLocal(Math.max(m[0], m[2]), Math.max(m[1], m[3])); g.fillStyle = 'rgba(90,169,255,.14)'; g.strokeStyle = accent; g.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); g.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); }
    $('[data-id=z100]').textContent = Math.round(V.s * 100) + '%';
  }
  const toLocal = (x, y) => [V.ox + x * V.s, V.oy + y * V.s];   // image -> canvas css px
  function handlesOf(o) {
    if (twoPoint(o)) return o.p.map((q, i) => ({ kind: 'pt', i, x: toLocal(q[0], q[1])[0], y: toLocal(q[0], q[1])[1] }));
    const f = frameOf(o, K), hs = [], defs = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
    for (const [hx, hy] of defs) { const [rx, ry] = rot(hx * f.w / 2, hy * f.h / 2, f.rot), q = toLocal(f.cx + rx, f.cy + ry); hs.push({ kind: 'size', hx, hy, x: q[0], y: q[1] }); }
    if (o.t !== 'blur') { const [rx, ry] = rot(0, -f.h / 2, f.rot), q = toLocal(f.cx + rx, f.cy + ry), ux = Math.sin(f.rot), uy = -Math.cos(f.rot); hs.push({ kind: 'rot', x: q[0] + ux * 26, y: q[1] + uy * 26 }); }
    return hs;
  }
  const handleAt = (o, e) => { const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top, rad = e.pointerType === 'touch' ? 16 : 9; return handlesOf(o).reverse().find(h => hyp(h.x - x, h.y - y) <= rad) || null; };

  // ---- objects
  const objById = id => doc.objects.find(o => o.id === id);
  const newObj = (ty, geom, over) => ({ id: nid(), t: ty, ...geom, s: { ...styles[ty === 'hl' ? 'hl' : ty], ...(over || {}) } });
  function add(spec, label) {   // spec: an object, or {type, ...} as addObjects takes it
    let o = spec;
    if (!spec.t && spec.type) { const a = addObjects({ objects: doc.objects, idc }, [spec], IW); o = a.objects[a.objects.length - 1]; idc = Math.max(idc, a.idc - 1); o.id = nid(); }
    else { o = clone(spec); if (!o.id) o.id = nid(); if (!o.s) o.s = { ...styles[o.t] }; }
    doc.objects.push(o); commit(label || 'add'); return o.id;
  }
  const pickObj = (x, y, tol) => { for (let i = doc.objects.length - 1; i >= 0; i--) if (hit(doc.objects[i], x, y, tol, K)) return doc.objects[i]; return null; };
  function removeIds(ids, label) { doc.objects = doc.objects.filter(o => !ids.has(o.id)); for (const i of ids) E.sel.delete(i); commit(label || 'delete'); }
  const sorted = () => doc.objects.filter(o => E.sel.has(o.id));
  function setSel(ids) { E.sel = new Set(ids); syncBar(); redraw(); }

  // ---- text in place
  let ta = null;
  function startEdit(o, isNew) {
    finishEdit(); layout(o, K); o.rot = 0; E.editing = { id: o.id, isNew, was: o.text }; setSel([o.id]);
    ta = document.createElement('textarea'); ta.className = 'an-ta'; ta.value = o.text || ''; ta.setAttribute('aria-label', t('Text')); stage.appendChild(ta);
    const place = () => { const f = frameOf(o, K), p = toLocal(f.cx - f.w / 2, f.cy - f.h / 2); ta.style.left = p[0] + 'px'; ta.style.top = p[1] + 'px'; ta.style.fontSize = o._sz * V.s + 'px'; ta.style.padding = o._pad * V.s + 'px'; ta.style.lineHeight = '1.25'; ta.style.fontWeight = o.s.b ? 700 : 500; ta.style.color = o.s.bg ? ink(o.s.c) : o.s.c; ta.style.background = o.s.bg ? o.s.c : 'rgba(10,14,20,.55)'; ta.style.borderRadius = o._sz * 0.25 * V.s + 'px'; ta.style.width = Math.max(o.w * V.s, 60) + 'px'; ta.style.height = o.h * V.s + 'px'; };
    place();
    ta.addEventListener('input', () => { const old = o.cx - o.w / 2, oy = o.cy - o.h / 2; o.text = ta.value; layout(o, K); o.cx = old + o.w / 2; o.cy = oy + o.h / 2; place(); });
    ta.addEventListener('blur', () => finishEdit()); ta.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); finishEdit(); cv.focus(); } });
    ta.focus(); ta.select();
  }
  function finishEdit(silent) {
    if (!E.editing) return; const ed = E.editing, o = objById(ed.id); E.editing = null; const el = ta; ta = null; if (el) { el.onblur = null; el.remove(); }
    if (!o) return;
    if (!String(o.text || '').trim()) { doc.objects = doc.objects.filter(x => x !== o); E.sel.delete(o.id); if (!ed.isNew) commit('delete'); else { redraw(); syncBar(); } return; }
    if (ed.isNew) commit('text'); else if (o.text !== ed.was) commit('text'); else if (!silent) redraw();
    syncBar();
  }

  // ---- the pointer
  const ptrs = new Map(); let drag = null, gest = null, penAt = 0, penDown = false, space = false;
  const snapAng = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = hyp(dx, dy), ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4); return [a[0] + l * Math.cos(ang), a[1] + l * Math.sin(ang)]; };
  function shapeFrom(tool, a, b, shift) {
    if (tool === 'line' || tool === 'arrow' || tool === 'measure') return { p: [a, shift ? snapAng(a, b) : b] };
    let w = b[0] - a[0], h = b[1] - a[1]; if (shift) { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
    return { cx: a[0] + w / 2, cy: a[1] + h / 2, w: Math.abs(w), h: Math.abs(h), rot: 0 };
  }
  const tiny = (a, b) => hyp(a[0] - b[0], a[1] - b[1]) * V.s < 4;
  function onDown(e) {
    const now = performance.now(); if (e.pointerType === 'touch' && (penDown || now - penAt < 700)) return;   // palm rejection
    if (e.pointerType === 'pen') { penDown = true; penAt = now; }
    if (E.editing) finishEdit();
    try { cv.setPointerCapture(e.pointerId); } catch { /* none */ }
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    const touches = [...ptrs.values()].filter(p => p.type === 'touch');
    if (touches.length === 2) { drag = null; E.tmp = null; E.marquee = null; const [a, b] = touches; gest = { d: hyp(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, s: V.s, ox: V.ox, oy: V.oy }; return; }
    if (ptrs.size > 1) return;
    e.preventDefault();
    if (e.button === 1 || (e.button === 0 && space)) { drag = { type: 'pan', x: e.clientX, y: e.clientY, ox: V.ox, oy: V.oy }; return; }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    down(toImg(e), e);
  }
  function down(p, e) {
    const tool = E.tool;
    if (tool === 'select') {
      const one = sorted().length === 1 ? sorted()[0] : null;
      if (one) { const h = handleAt(one, e); if (h) { startHandle(one, h, p, e); return; } }
      const o = pickObj(p[0], p[1], (e.pointerType === 'touch' ? 14 : 7) / V.s);
      if (o) { if (e.shiftKey) { if (E.sel.has(o.id)) E.sel.delete(o.id); else E.sel.add(o.id); } else if (!E.sel.has(o.id)) E.sel = new Set([o.id]); syncBar(); startMove(p); }
      else { if (!e.shiftKey) E.sel.clear(); E.marquee = [p[0], p[1], p[0], p[1]]; drag = { type: 'marquee', base: new Set(E.sel) }; syncBar(); }
      redraw(); return;
    }
    if (tool === 'eraser') { drag = { type: 'erase', ids: new Set() }; eraseAt(p); return; }
    if (tool === 'eyedrop') { pickColour(e); return; }
    if (tool === 'text') { const o = newObj('text', { text: '', cx: p[0], cy: p[1], w: 10, h: 10, rot: 0 }); doc.objects.push(o); layout(o, K); o.cx = p[0] + o.w / 2; o.cy = p[1] + o.h / 2; startEdit(o, true); return; }
    if (tool === 'callout') { const n = 1 + Math.max(0, ...doc.objects.filter(o => o.t === 'callout').map(o => o.n || 0)); const o = newObj('callout', { cx: p[0], cy: p[1], w: 10, h: 10, rot: 0, n, note: '' }); doc.objects.push(o); commit('marker'); setSel([o.id]); return; }
    if (tool === 'poly') { polyClick(p, e); return; }
    if (tool === 'pen' || tool === 'hl') { const pt = q => (e.pointerType === 'pen' ? [...q, +e.pressure.toFixed(2)] : q); E.tmp = newObj(tool, { p: [pt(p)] }); drag = { type: 'draw', pt }; redraw(); return; }
    if (tool === 'crop') { drag = { type: 'crop', a: p }; E.cropDrag = null; return; }
    drag = { type: 'shape', tool, a: p }; E.tmp = newObj(tool, tool === 'text' ? {} : shapeFrom(tool, p, p, false));
  }
  function startMove(p) { drag = { type: 'move', a: p, orig: sorted().map(o => clone(o)), moved: false }; }
  function startHandle(o, h, p, e) {
    const f0 = frameOf(o, K), o0 = clone(o);
    if (h.kind === 'pt') { drag = { type: 'pt', id: o.id, i: h.i, o0 }; return; }
    drag = { type: 'frame', id: o.id, h, f0, o0, a0: Math.atan2(p[1] - f0.cy, p[0] - f0.cx), e0: e.shiftKey };
  }
  function polyClick(p, e) {
    let pl = E.poly; if (!pl) { pl = E.poly = newObj('poly', { p: [p], closed: false }); E.tmp = pl; redraw(); return; }
    const first = pl.p[0]; if (pl.p.length >= 3 && hyp(first[0] - p[0], first[1] - p[1]) * V.s < 10) { closePoly(); return; }
    const last = pl.p[pl.p.length - 1]; pl.p.push(e.shiftKey ? snapAng(last, p) : p); redraw();
  }
  function closePoly() { const pl = E.poly; E.poly = null; E.tmp = null; if (pl && pl.p.length >= 3) { pl.closed = true; doc.objects.push(pl); commit('polygon'); setSel([]); } else redraw(); }
  function eraseAt(p) { const o = pickObj(p[0], p[1], 6 / V.s); if (o && !drag.ids.has(o.id)) { drag.ids.add(o.id); doc.objects = doc.objects.filter(x => x !== o); redraw(); } }
  function pickColour(e) {
    paint(); const r = cv.getBoundingClientRect(), d = dpr(); const px = g.getImageData(Math.round((e.clientX - r.left) * d), Math.round((e.clientY - r.top) * d), 1, 1).data;
    const hex = '#' + [px[0], px[1], px[2]].map(v => v.toString(16).padStart(2, '0')).join(''); applyStyle({ c: hex }); setTool(E.prevTool || 'arrow'); say(hex);
  }
  function onMove(e) {
    const rec = ptrs.get(e.pointerId); if (rec) { rec.x = e.clientX; rec.y = e.clientY; }
    if (gest) { const ts = [...ptrs.values()].filter(p => p.type === 'touch'); if (ts.length >= 2) { const [a, b] = ts, d = hyp(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2, r = cv.getBoundingClientRect(), s = clamp(gest.s * d / (gest.d || 1), 0.04, 24), q = s / gest.s; V.s = s; V.ox = (cx - r.left) - ((gest.cx - r.left) - gest.ox) * q; V.oy = (cy - r.top) - ((gest.cy - r.top) - gest.oy) * q; E.fitted = false; redraw(); } return; }
    if (!drag) { if (E.poly && ptrs.size === 0) { E.polyHover = toImg(e); redraw(); } return; }
    if (!rec) return; const p = toImg(e);
    switch (drag.type) {
      case 'pan': V.ox = drag.ox + e.clientX - drag.x; V.oy = drag.oy + e.clientY - drag.y; E.fitted = false; redraw(); break;
      case 'draw': {
        const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e]; const pts = E.tmp.p;
        for (const ev of evs.length ? evs : [e]) { const q = toImg(ev), l = pts[pts.length - 1]; if (hyp(q[0] - l[0], q[1] - l[1]) * V.s >= 1.8) pts.push(drag.pt(q)); }
        redraw(); break;
      }
      case 'shape': { Object.assign(E.tmp, shapeFrom(drag.tool, drag.a, p, e.shiftKey)); redraw(); break; }
      case 'crop': { const a = drag.a, x0 = clamp(Math.min(a[0], p[0]), 0, IW), y0 = clamp(Math.min(a[1], p[1]), 0, IH), x1 = clamp(Math.max(a[0], p[0]), 0, IW), y1 = clamp(Math.max(a[1], p[1]), 0, IH); E.cropDrag = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; redraw(); break; }
      case 'erase': eraseAt(p); break;
      case 'marquee': { E.marquee[2] = p[0]; E.marquee[3] = p[1]; const m = E.marquee, x0 = Math.min(m[0], m[2]), x1 = Math.max(m[0], m[2]), y0 = Math.min(m[1], m[3]), y1 = Math.max(m[1], m[3]); E.sel = new Set([...drag.base, ...doc.objects.filter(o => { const b = bbox(o, K); return b[0] >= x0 && b[2] <= x1 && b[1] >= y0 && b[3] <= y1; }).map(o => o.id)]); redraw(); break; }
      case 'move': { let dx = p[0] - drag.a[0], dy = p[1] - drag.a[1]; if (!drag.moved && hyp(dx, dy) * V.s < 3) break; drag.moved = true; if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; } drag.orig.forEach(o0 => { const o = objById(o0.id); if (o) translate(o, o0, dx, dy); }); redraw(); break; }
      case 'pt': { const o = objById(drag.id); if (!o) break; const fixed = o.p[1 - drag.i]; let q = p; if (e.shiftKey) q = snapAng(fixed, p); o.p[drag.i] = q; redraw(); break; }
      case 'frame': {
        const o = objById(drag.id); if (!o) break; const f0 = drag.f0, h = drag.h;
        if (h.kind === 'rot') { let a = Math.atan2(p[1] - f0.cy, p[0] - f0.cx) - drag.a0; if (e.shiftKey) a = Math.round((f0.rot + a) / (Math.PI / 12)) * (Math.PI / 12) - f0.rot; setFrame(o, drag.o0, f0, { ...f0, rot: f0.rot + a }, K); }
        else {
          const [lx, ly] = rot(p[0] - f0.cx, p[1] - f0.cy, -f0.rot); let w = f0.w, hh = f0.h, cxl = 0, cyl = 0;
          if (h.hx) { w = Math.max(4, h.hx * lx + f0.w / 2); cxl = -h.hx * f0.w / 2 + h.hx * w / 2; } if (h.hy) { hh = Math.max(4, h.hy * ly + f0.h / 2); cyl = -h.hy * f0.h / 2 + h.hy * hh / 2; }
          if ((e.shiftKey || o.t === 'text' || o.t === 'callout') && h.hx && h.hy) { const s = Math.max(w / f0.w, hh / f0.h); w = f0.w * s; hh = f0.h * s; cxl = -h.hx * f0.w / 2 + h.hx * w / 2; cyl = -h.hy * f0.h / 2 + h.hy * hh / 2; }
          else if (o.t === 'callout' || (o.t === 'text' && (!h.hx || !h.hy))) { const s = h.hx ? w / f0.w : hh / f0.h; w = f0.w * s; hh = f0.h * s; cxl = h.hx ? -h.hx * f0.w / 2 + h.hx * w / 2 : 0; cyl = h.hy ? -h.hy * f0.h / 2 + h.hy * hh / 2 : 0; }
          const [rx, ry] = rot(cxl, cyl, f0.rot); setFrame(o, drag.o0, f0, { cx: f0.cx + rx, cy: f0.cy + ry, w, h: hh, rot: f0.rot }, K);
        }
        redraw(); break;
      }
      default: break;
    }
  }
  function onUp(e) {
    const had = ptrs.delete(e.pointerId); if (e.pointerType === 'pen') { penDown = false; penAt = performance.now(); }
    if (gest) { if ([...ptrs.values()].filter(p => p.type === 'touch').length < 2) gest = null; return; }
    if (!drag || !had) return; const d = drag; drag = null; const p = toImg(e);
    switch (d.type) {
      case 'draw': { const o = E.tmp; E.tmp = null; o.p = simplify(o.p, 0.7 / V.s); doc.objects.push(o); commit(o.t === 'hl' ? 'highlight' : 'pen'); break; }
      case 'shape': {
        const o = E.tmp; E.tmp = null; const a = d.a, b = o.p ? o.p[1] : [o.cx, o.cy];
        const big = o.p ? !tiny(a, o.p[1]) : o.w * V.s >= 4 && o.h * V.s >= 4; void b;
        if (big) {
          if (o.t === 'measure') { o.v = (opts.measure && safe(() => opts.measure(o.p[0], o.p[1]))) || ''; }
          doc.objects.push(o); commit(o.t); if (o.t === 'blur') setSel([]); } else redraw(); break;
      }
      case 'crop': { const c = E.cropDrag; E.cropDrag = null; if (c && c.w * V.s > 6 && c.h * V.s > 6) { doc.crop = { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.w), h: Math.round(c.h) }; commit('crop'); } else redraw(); break; }
      case 'erase': { if (d.ids.size) commit('erase'); break; }
      case 'marquee': { E.marquee = null; syncBar(); redraw(); break; }
      case 'move': case 'pt': case 'frame': { if (d.type === 'pt') { const o = objById(d.id); if (o && o.t === 'measure' && opts.measure) { const m = safe(() => opts.measure(o.p[0], o.p[1])); if (m) o.v = m; } } commit(d.type === 'move' ? 'move' : d.type === 'pt' ? 'edit' : 'resize'); syncBar(); break; }
      default: break;
    }
    void p;
  }
  const safe = f => { try { return f(); } catch { return ''; } };
  function simplify(pts, eps) {   // Ramer-Douglas-Peucker, keeping the pressure of the points that stay
    if (pts.length < 4) return pts; const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1; const stack = [[0, pts.length - 1]];
    while (stack.length) { const [a, b] = stack.pop(); let m = 0, mi = -1; for (let i = a + 1; i < b; i++) { const dd = segDist(pts[i][0], pts[i][1], pts[a][0], pts[a][1], pts[b][0], pts[b][1]); if (dd > m) { m = dd; mi = i; } } if (m > eps && mi > 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); } }
    return pts.filter((_, i) => keep[i]);
  }
  cv.addEventListener('pointerdown', onDown); cv.addEventListener('pointermove', onMove); cv.addEventListener('pointerup', onUp); cv.addEventListener('pointercancel', e => { onUp(e); });
  cv.addEventListener('contextmenu', e => e.preventDefault());
  cv.addEventListener('dblclick', e => { if (E.tool === 'poly' && E.poly) { closePoly(); return; } if (E.tool !== 'select') return; const p = toImg(e), o = pickObj(p[0], p[1], 6 / V.s); if (o && o.t === 'text') startEdit(o, false); else if (o && o.t === 'callout') { const n = $('.an-note'); if (n) n.focus(); } });
  cv.addEventListener('wheel', e => { e.preventDefault(); const r = cv.getBoundingClientRect(); zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  const onKeyUp = e => { if (e.key === ' ') { space = false; cv.style.cursor = E.tool === 'select' ? '' : 'crosshair'; } };
  addEventListener('keyup', onKeyUp);

  // ---- tools and the style bar
  function setTool(id) { finishEdit(); if (E.tool !== id) E.prevTool = E.tool; E.tool = id; if (id !== 'select') E.sel.clear(); if (id !== 'poly') { E.poly = null; E.tmp = null; } E.cropDrag = null; root.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tool === id))); cv.style.cursor = id === 'select' ? '' : id === 'eyedrop' ? 'copy' : 'crosshair'; syncBar(); redraw(); say(t(TOOLS.find(x => x[0] === id)[2])); }
  const styleKey = () => { const o = sorted(); return E.tool === 'select' ? (o.length === 1 ? o[0].t : null) : E.tool; };
  const styleOf = () => { const o = sorted(); return E.tool === 'select' && o.length === 1 ? o[0].s : styles[E.tool === 'select' ? 'arrow' : E.tool] || {}; };
  function applyStyle(patch) {
    const key = styleKey(); if (key && styles[key]) { Object.assign(styles[key], patch); saveStyles(); }
    const os = sorted().filter(o => E.tool === 'select' || o.t === key); if (os.length) { for (const o of os) Object.assign(o.s, patch); commit('style'); }
    syncBar(); redraw();
  }
  function syncBar() {
    root.querySelector('[data-id=undo]').disabled = hi <= 0; root.querySelector('[data-id=redo]').disabled = hi >= hist.length - 1;
    for (const id of ['front', 'back', 'del']) root.querySelector(`[data-id=${id}]`).disabled = !sorted().length;
    st.textContent = E.dirty ? t('Not saved') : (E.savedAt ? t('Saved') : '');
    const key = styleKey(); if (key === bar._key && bar._sel === [...E.sel].join()) { bar.querySelectorAll('[data-c]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.c === (styleOf().c || '')))); return; }
    bar._key = key; bar._sel = [...E.sel].join(); const s = styleOf(), has = k => key && ['pen', 'line', 'arrow', 'rect', 'ellipse', 'poly', 'measure', 'hl'].includes(key) && k;
    const sw = COLORS.map(c => `<button type="button" class="sw" data-c="${c}" style="background:${c}" title="${c}" aria-label="${c}" aria-pressed="${s.c === c}"></button>`).join('');
    const rng = (k, lab, min, max, v, step = 1) => `<label class="rg"><span>${lab}</span><input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${v}"><output>${Math.round(v * 100) / 100}</output></label>`;
    const sel = (k, lab, opts2, v) => `<label class="rg"><span>${lab}</span><select data-k="${k}">${opts2.map(([a, b]) => `<option value="${a}"${+v === a ? ' selected' : ''}>${esc(b)}</option>`).join('')}</select></label>`;
    let h = '';
    if (key === 'crop') h = `<span class="hint">${t('Drag over the picture to keep a part of it. The rest stays in the file and can be brought back.')}</span><button type="button" class="ph-b" data-id="uncrop"${doc.crop ? '' : ' disabled'}>${t('Reset the crop')}</button>`;
    else if (key === 'eraser' || key === 'eyedrop' || !key) h = `<span class="hint">${key === 'eraser' ? t('Click a drawing to remove it, or drag across several.') : key === 'eyedrop' ? t('Click the picture or the drawing to take its colour.') : E.tool === 'select' ? t('Click a drawing to select it. Drag to move it; the handles resize and turn it. Shift adds to the selection.') : ''}</span>`;
    else {
      if (key !== 'blur') h += `<span class="sws" role="group" aria-label="${t('Colour')}">${sw}<label class="cu" title="${t('Custom colour')}"><input type="color" data-k="c" value="${/^#[0-9a-f]{6}$/i.test(s.c || '') ? s.c : '#e5252a'}" aria-label="${t('Custom colour')}"></label></span>`;
      if (has(1) && key !== 'measure') h += rng('w', t('Width'), 1, key === 'hl' ? 80 : 40, s.w);
      if (key === 'measure') h += rng('w', t('Width'), 1, 14, s.w) + rng('size', t('Size'), 12, 80, s.size) + `<label class="rg"><span>${t('Value')}</span><input type="text" class="an-v" size="9" value="${esc((sorted().length === 1 && sorted()[0].v) || '')}"${sorted().length === 1 ? '' : ' disabled'} placeholder="3.20 m"></label>`;
      if (has(1) && key !== 'measure') h += rng('o', t('Opacity'), 10, 100, Math.round((s.o ?? 1) * 100));
      if (has(1) && key !== 'hl' && key !== 'measure') h += sel('d', t('Line'), [[0, t('Solid')], [1, t('Dashed')], [2, t('Dotted')]], s.d || 0);
      if (key === 'rect' || key === 'ellipse' || key === 'poly') h += sel('f', t('Fill'), [[0, t('None')], [1, t('Translucent')], [2, t('Solid')]], s.f || 0);
      if (key === 'arrow') h += sel('h', t('Head'), [[1, t('Triangle')], [2, t('Open')], [3, t('Both ends')], [4, t('Dot at the tail')], [0, t('None')]], s.h ?? 1);
      if (key === 'text') h += rng('size', t('Size'), 12, 160, s.size) + `<label class="tg"><input type="checkbox" data-k="b"${s.b ? ' checked' : ''}> ${t('Bold')}</label><label class="tg"><input type="checkbox" data-k="bg"${s.bg ? ' checked' : ''}> ${t('Box')}</label>`;
      if (key === 'callout') h += rng('size', t('Size'), 18, 120, s.size) + `<label class="rg"><span>${t('Note')}</span><input type="text" class="an-note" size="22" value="${esc((sorted().length === 1 && sorted()[0].note) || '')}"${sorted().length === 1 && sorted()[0].t === 'callout' ? '' : ' disabled'} placeholder="${t('shown under the picture on export')}"></label>`;
      if (key === 'blur') h += sel('mode', t('Mode'), [[0, t('Pixelate')], [1, t('Blur')]], s.mode || 0) + rng('amt', t('Strength'), 4, 60, s.amt || 14);
      if (key === 'poly') h += `<span class="hint">${t('Click the corners, double-click or click the first one to close. Esc cancels.')}</span>`;
    }
    bar.innerHTML = h;
  }
  bar.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-c]'); if (b) { applyStyle({ c: b.dataset.c }); return; }
    if (e.target.closest && e.target.closest('[data-id=uncrop]')) { doc.crop = null; commit('crop'); syncBar(); }
  });
  bar.addEventListener('input', e => {
    const el = e.target; if (el.classList.contains('an-v')) { const o = sorted()[0]; if (o) { o.v = el.value; redraw(); } return; }
    if (el.classList.contains('an-note')) { const o = sorted()[0]; if (o) { o.note = el.value; } return; }
    const k = el.dataset.k; if (!k) return; let v = el.type === 'checkbox' ? (el.checked ? 1 : 0) : el.type === 'range' || el.tagName === 'SELECT' ? +el.value : el.value;
    if (k === 'o') v = v / 100; const out = el.nextElementSibling; if (out && out.tagName === 'OUTPUT') out.textContent = el.value;
    applyStyle({ [k]: v });
  });
  bar.addEventListener('change', e => { const el = e.target; if (el.classList.contains('an-v') || el.classList.contains('an-note')) { commit('text'); } });

  // ---- the buttons
  async function exportBlob(o = {}) { const cap = o.caption != null ? o.caption : E.caption; return new Promise((res, rej) => renderFlat(img, ann(), { caption: cap ? opts.caption() : null }).toBlob(b => (b ? res(b) : rej(new Error('encode'))), 'image/png')); }
  const ann = () => ({ v: 1, objects: clone(doc.objects), crop: doc.crop ? { ...doc.crop } : null, idc });
  async function save() { finishEdit(); await opts.save(ann(), renderFlat(img, ann(), { caption: null, notes: false })); savedHi = hi; E.dirty = false; E.savedAt = Date.now(); syncBar(); say(t('Saved')); return true; }
  async function close() {
    if (E.closed) return; finishEdit(); if (E.dirty) { try { await save(); } catch (e) { console.warn('[photos] the drawing could not be saved', e); } }
    E.closed = true; ro.disconnect(); removeEventListener('keyup', onKeyUp); root.remove(); opts.onClose && opts.onClose();
  }
  root.addEventListener('click', async e => {
    const b = e.target.closest && e.target.closest('[data-id], [data-tool]'); if (!b) return;
    if (b.dataset.tool) { setTool(b.dataset.tool); return; }
    try {
      switch (b.dataset.id) {
        case 'close': await close(); break; case 'undo': undo(); break; case 'redo': redo(); break;
        case 'zin': zoomAt(1.25); break; case 'zout': zoomAt(0.8); break; case 'fit': fit(); break; case 'z100': { const r = cv.getBoundingClientRect(); V.s = 1; V.ox = (r.width - IW) / 2; V.oy = (r.height - IH) / 2; E.fitted = false; redraw(); break; }
        case 'reset': if (doc.objects.length || doc.crop) { doc.objects = []; doc.crop = null; E.sel.clear(); commit('reset'); } break;
        case 'save': await save(); break;
        case 'png': { const bl = await exportBlob(); opts.download(bl, (opts.name || 'photo') + ' (annotated).png'); break; }
        case 'copy': await opts.copy(await exportBlob()); break;
        case 'front': { const s = sorted(); doc.objects = doc.objects.filter(o => !E.sel.has(o.id)).concat(s); commit('front'); break; }
        case 'back': { const s = sorted(); doc.objects = s.concat(doc.objects.filter(o => !E.sel.has(o.id))); commit('back'); break; }
        case 'del': removeIds(new Set(E.sel)); break;
        case 'view': await close(); await opts.toView(); break;
        default: break;
      }
    } catch (err) { say(String(err && err.message || err)); }
  });
  $('.an-name').addEventListener('change', e => { const v = e.target.value.trim(); if (v && opts.rename) { opts.name = v; opts.rename(v); } });
  $('.an-name').addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') { e.target.blur(); cv.focus(); } });
  $('.an-cap').addEventListener('change', e => { E.caption = e.target.checked; });

  // ---- the keys (called first by photos-boot.js while the editor is open)
  function copySel() { E.clip = sorted().map(o => clone(o)); E.pasteN = 0; }
  function paste() { if (!E.clip || !E.clip.length) return; E.pasteN++; const off = 20 * K * E.pasteN, ids = []; for (const c of E.clip) { const o = clone(c); o.id = nid(); translate(o, c, off, off); if (o.t === 'callout') o.n = 1 + Math.max(0, ...doc.objects.filter(x => x.t === 'callout').map(x => x.n)); doc.objects.push(o); ids.push(o.id); } commit('paste'); E.tool = 'select'; setTool('select'); setSel(ids); }
  function key(e) {
    e.stopPropagation();
    const tag = e.target && e.target.tagName, typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag || '') && !(e.target.type === 'range' || e.target.type === 'checkbox' || e.target.type === 'color');
    const k = e.key, mod = e.ctrlKey || e.metaKey;
    // this listener runs before the page's (photos-boot.js) and stops the event, so a field gets its characters from the browser's default action, and its own keys are handled here
    if (typing) { if (k === 'Escape' || (k === 'Enter' && (tag === 'INPUT' || ((e.ctrlKey || e.metaKey) && tag === 'TEXTAREA')))) { e.preventDefault(); if (E.editing) finishEdit(); else e.target.blur(); cv.focus(); } return; }
    if (mod) {
      const l = k.toLowerCase();
      if (l === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); } else if (l === 'y') { e.preventDefault(); redo(); } else if (l === 's') { e.preventDefault(); save(); }
      else if (l === 'c') { if (sorted().length) { e.preventDefault(); copySel(); } } else if (l === 'x') { if (sorted().length) { e.preventDefault(); copySel(); removeIds(new Set(E.sel), 'cut'); } }
      else if (l === 'v') { if (E.clip) { e.preventDefault(); paste(); } } else if (l === 'd') { e.preventDefault(); copySel(); paste(); } else if (l === 'a') { e.preventDefault(); setTool('select'); setSel(doc.objects.map(o => o.id)); }
      else if (k === ']') { e.preventDefault(); root.querySelector('[data-id=front]').click(); } else if (k === '[') { e.preventDefault(); root.querySelector('[data-id=back]').click(); }
      return;
    }
    if (e.altKey) return;
    if (k === 'Escape') {
      e.preventDefault();
      if (E.poly) { E.poly = null; E.tmp = null; redraw(); } else if (drag && drag.type !== 'pan') { drag = null; E.tmp = null; E.marquee = null; E.cropDrag = null; load(hist[hi].state); redraw(); }
      else if (E.sel.size) setSel([]); else if (E.tool !== 'select') setTool('select'); else close();
      return;
    }
    if (k === ' ') { e.preventDefault(); space = true; cv.style.cursor = 'grab'; return; }
    if (k === 'Enter' && E.poly) { e.preventDefault(); closePoly(); return; }
    if (k === 'Delete' || k === 'Backspace') { if (E.sel.size) { e.preventDefault(); removeIds(new Set(E.sel)); } return; }
    if (k.startsWith('Arrow')) {
      if (!sorted().length) return; e.preventDefault(); const st2 = e.shiftKey ? 10 : 1, dx = k === 'ArrowLeft' ? -st2 : k === 'ArrowRight' ? st2 : 0, dy = k === 'ArrowUp' ? -st2 : k === 'ArrowDown' ? st2 : 0;
      for (const o of sorted()) translate(o, clone(o), dx, dy); clearTimeout(E.nudgeT); E.nudgeT = setTimeout(() => commit('nudge'), 350); redraw(); return;
    }
    if (k === '+' || k === '=') { zoomAt(1.25); return; } if (k === '-') { zoomAt(0.8); return; } if (k === '0') { fit(); return; } if (k === '1') { root.querySelector('[data-id=z100]').click(); return; }
    if (k === ']') { root.querySelector('[data-id=front]').click(); return; } if (k === '[') { root.querySelector('[data-id=back]').click(); return; }
    const tl = TOOLS.find(x => x[1] === k.toUpperCase()); if (tl) { e.preventDefault(); setTool(tl[0]); }
  }

  const ro = new ResizeObserver(() => resize()); ro.observe(stage);
  resize(); setTool('arrow'); syncBar(); cv.focus();
  const api = {
    root, canvas: cv, key, close, save, undo, redo, add, exportBlob, commit, state: () => E, view: () => ({ ...V }),
    objects: () => clone(doc.objects), crop: () => (doc.crop ? { ...doc.crop } : null), ann, history: () => ({ index: hi, length: hist.length, labels: hist.map(h => h.label) }),
    tool: id => { if (id) setTool(id); return E.tool; }, select: ids => setSel(ids), selection: () => [...E.sel], style: () => ({ ...styleOf() }), setStyle: applyStyle,
    toClient: (x, y) => toScr(x, y), toImage: (cx, cy) => toImg({ clientX: cx, clientY: cy }), frame: id => { const o = objById(id); return o ? frameOf(o, K) : null; },
    handles: id => { const o = objById(id), r = cv.getBoundingClientRect(); return o ? handlesOf(o).map(h => ({ ...h, clientX: r.left + h.x, clientY: r.top + h.y })) : []; },
    zoomTo: s => { const r = cv.getBoundingClientRect(); V.s = s; V.ox = (r.width - IW * s) / 2; V.oy = (r.height - IH * s) / 2; E.fitted = false; redraw(); }, fit, size: () => [IW, IH], dirty: () => E.dirty, isSaved: () => !E.dirty,
    edit: id => { const o = objById(id); if (o && o.t === 'text') startEdit(o, false); }, finishEdit, zoom: () => V.s,
  };
  return api;
}

const EDITOR_CSS = `
.ann{position:fixed;inset:0;z-index:88;display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto;grid-template-areas:"top top" "tools stage" "tools style";background:var(--bg);color:var(--ink);font-size:var(--fs-sm)}
.ann-top{grid-area:top;display:flex;align-items:center;gap:4px;padding:6px 8px;border-bottom:1px solid var(--line);background:var(--s1);overflow-x:auto;scrollbar-width:thin}
.ann-top .sp{flex:0 0 8px} .ann-top .an-name{flex:1 1 120px;min-width:90px;max-width:260px;height:var(--hit);background:var(--s2);color:var(--ink);border:1px solid var(--line);border-radius:var(--r2);padding:0 8px;font:inherit}
.ann-top .an-st{color:var(--dim);font-size:var(--fs-xs);white-space:nowrap;min-width:54px} .ann-top .cap{display:flex;align-items:center;gap:4px;white-space:nowrap;color:var(--ink2)}
.ann-tools{grid-area:tools;display:flex;flex-direction:column;gap:3px;padding:6px;border-right:1px solid var(--line);background:var(--s1);overflow-y:auto}
.ann-tools .sp{flex:0 0 8px}
.ann-stage{grid-area:stage;position:relative;min-width:0;min-height:0;overflow:hidden}
.an-cv{position:absolute;inset:0;touch-action:none;outline:none;display:block}
.ann-style{grid-area:style;display:flex;align-items:center;gap:12px;padding:6px 10px;border-top:1px solid var(--line);background:var(--s1);overflow-x:auto;min-height:46px;scrollbar-width:thin}
.ann .ab{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;min-width:var(--hit);height:var(--hit);padding:0 6px;border:1px solid transparent;border-radius:var(--r2);background:transparent;color:var(--ink);cursor:pointer;font:inherit}
.ann .ab:hover:not(:disabled){background:var(--s3)} .ann .ab:disabled{opacity:.4;cursor:default} .ann .ab:focus-visible,.ann .sw:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.ann .ab[aria-pressed=true]{background:var(--accent-weak);border-color:var(--accent);color:var(--accent)} .ann .ab.wide{padding:0 10px;border-color:var(--line);background:var(--s2)} .ann .ab.pri{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.ann .ab.zr{min-width:54px;font-variant-numeric:tabular-nums}
.ann .sws{display:flex;align-items:center;gap:4px;flex:none} .ann .sw{width:24px;height:24px;border-radius:50%;border:2px solid var(--line2);cursor:pointer;padding:0;flex:none} .ann .sw[aria-pressed=true]{outline:2px solid var(--accent);outline-offset:2px}
.ann .cu{position:relative;width:24px;height:24px;border-radius:50%;overflow:hidden;border:2px solid var(--line2);background:conic-gradient(red,yellow,lime,cyan,blue,magenta,red);flex:none} .ann .cu input{position:absolute;inset:-6px;width:40px;height:40px;opacity:0;cursor:pointer}
.ann .rg{display:flex;align-items:center;gap:6px;white-space:nowrap;color:var(--ink2);flex:none} .ann .rg input[type=range]{width:96px} .ann .rg output{min-width:26px;color:var(--dim);font-variant-numeric:tabular-nums}
.ann .rg select,.ann .rg input[type=text]{height:28px;background:var(--s2);color:var(--ink);border:1px solid var(--line);border-radius:var(--r2);padding:0 6px;font:inherit}
.ann .tg{display:flex;align-items:center;gap:4px;white-space:nowrap;flex:none} .ann .hint{color:var(--dim);white-space:nowrap} .ann .ph-b{flex:none;height:28px;padding:0 10px;border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);color:var(--ink);cursor:pointer;font:inherit}
.an-ta{position:absolute;z-index:3;border:1px solid var(--accent);resize:none;overflow:hidden;font-family:${FONT};min-width:60px;outline:none;white-space:pre}
@media (max-width:640px){
  .ann{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto auto;grid-template-areas:"top" "stage" "style" "tools"}
  .ann-tools{flex-direction:row;border-right:0;border-top:1px solid var(--line);overflow-x:auto;overflow-y:hidden;padding:4px 6px} .ann-tools .sp{flex:0 0 10px}
  .ann .ab{min-width:40px;height:40px} .ann-top .an-name,.ann-top [data-id=zin],.ann-top [data-id=zout],.ann-top [data-id=z100],.ann-top [data-id=reset],.ann-top .sp,.ann-top .ab.wide span,.ann-top .cap span,.ann-top .an-st{display:none} .ann-top .ab.wide{padding:0 6px}
}`;
