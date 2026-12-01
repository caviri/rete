// Material samples drawn on 2D canvases, from the `swatch` of a material in the services file (materials.catalogue[].swatch):
//   { color, roughness, metalness, pattern, params }. The patterns are the keywords of the data (`materials.patterns`).
// This is the page's own small 2D version of the textures the 3D view paints (materials.js), so a material looks alike in both places; it does not import
// that module. Deterministic: the random numbers come from the material's id, so a sample is the same on every visit; crisp at device pixel ratio 2.
//   swatchCanvas(mat, size)        a new <canvas> (CSS size x size, 2x pixels) with the sample of a catalogue entry; cached drawing, cheap copy
//   paintSwatch(ctx, sw, key, x, y, w, h)   draws the sample into a rectangle of a canvas (clipped); the scale is that of a 0.6 m square
//   swatchUrl(mat, size)           the same as a data: URL (for SVG patterns), cached
//   swatchColour(mat)              the base colour
//   swatchStats(canvas)            { mean, variance } of the grey values, for tests

function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function rgb(hex) { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex || '#888888') || [0, '88', '88', '88']; return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]; }
const css = (c, k = 1, a = 1) => `rgba(${clamp(Math.round(c[0] * k), 0, 255)},${clamp(Math.round(c[1] * k), 0, 255)},${clamp(Math.round(c[2] * k), 0, 255)},${a})`;
const M = 0.6;   // the sample shows a square of 0.6 m

// what a pattern draws, one function each: (ctx, c = base colour [r,g,b], p = params, w, h, R = random, S = px per metre, sw)
const DRAW = {
  plain(g, c, p, w, h, R, S, sw) {
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    for (let i = 0; i < w * h / 40; i++) { g.fillStyle = css(c, 0.97 + R() * 0.06, 0.5); g.fillRect(R() * w, R() * h, 1.2, 1.2); }
  },
  plaster(g, c, p, w, h, R) {
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    const gr = p.grain == null ? 0.2 : p.grain;
    for (let i = 0; i < w * h * (0.15 + gr * 0.9); i++) { g.fillStyle = css(c, 0.9 + R() * 0.16, 0.35 + gr * 0.5); const s = 0.8 + R() * (1 + gr * 2.2); g.fillRect(R() * w, R() * h, s, s); }
    for (let i = 0; i < 5; i++) { const x = R() * w, y = R() * h, r = 14 + R() * 26; const gg = g.createRadialGradient(x, y, 0, x, y, r); gg.addColorStop(0, css(c, 0.97, 0.18)); gg.addColorStop(1, css(c, 0.97, 0)); g.fillStyle = gg; g.fillRect(x - r, y - r, 2 * r, 2 * r); }
  },
  concrete(g, c, p, w, h, R) {
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    for (let i = 0; i < 9; i++) { const x = R() * w, y = R() * h, r = 20 + R() * 40, k = 0.93 + R() * 0.12; const gg = g.createRadialGradient(x, y, 0, x, y, r); gg.addColorStop(0, css(c, k, 0.5)); gg.addColorStop(1, css(c, k, 0)); g.fillStyle = gg; g.fillRect(x - r, y - r, 2 * r, 2 * r); }
    const sp = p.speckle == null ? 0.5 : p.speckle;
    for (let i = 0; i < w * h * (0.04 + sp * 0.18); i++) { g.fillStyle = css(c, R() < 0.5 ? 0.62 + R() * 0.2 : 1.1 + R() * 0.12, 0.35 + R() * 0.5); const s = 0.6 + R() * 1.6; g.fillRect(R() * w, R() * h, s, s); }
    for (let i = 0; i < 4; i++) { g.fillStyle = css(c, 0.55, 0.5); g.beginPath(); g.arc(R() * w, R() * h, 0.8 + R() * 1.6, 0, 7); g.fill(); }
  },
  block(g, c, p, w, h, R, S) {
    const L = (p.unitLengthM || 0.5) * S, H = (p.unitHeightM || 0.25) * S, j = Math.max(1.5, (p.jointM || 0.01) * S), jc = rgb(p.jointColor || '#a7a39a'), v = p.variation == null ? 0.05 : p.variation;
    g.fillStyle = css(jc); g.fillRect(0, 0, w, h);
    for (let row = 0, y = 0; y < h + H; row++, y += H) for (let x = -(row % 2 ? L / 2 : 0); x < w; x += L) {
      const k = 1 - v + R() * v * 2; g.fillStyle = css(c, k); g.fillRect(x + j / 2, y + j / 2, L - j, H - j);
      for (let i = 0; i < 26; i++) { g.fillStyle = css(c, 0.8 + R() * 0.35, 0.4); g.fillRect(x + j + R() * (L - 2 * j), y + j + R() * (H - 2 * j), 1.3, 1.3); }
      const gg = g.createLinearGradient(0, y, 0, y + H); gg.addColorStop(0, 'rgba(255,255,255,.07)'); gg.addColorStop(1, 'rgba(0,0,0,.09)'); g.fillStyle = gg; g.fillRect(x + j / 2, y + j / 2, L - j, H - j);
    }
  },
  timber(g, c, p, w, h, R) {
    const vert = p.grainDirection === 'vertical', sz = (p.grainSize || 1) * 5;
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    grain(g, c, w, h, R, vert, sz, 1);
  },
  planks(g, c, p, w, h, R, S) {
    const pw = clamp((p.plankWidthM || 0.12) * S, 9, 40), len = pw * 6;
    g.fillStyle = css(c, 0.8); g.fillRect(0, 0, w, h);
    for (let row = 0, y = 0; y < h; row++, y += pw) {
      let x = -R() * len; while (x < w) {
        const k = 0.88 + R() * 0.24, l = len * (0.8 + R() * 0.5); g.save(); g.beginPath(); g.rect(x + 0.5, y + 0.5, l - 1, pw - 1); g.clip();
        g.fillStyle = css(c, k); g.fillRect(x, y, l, pw); g.translate(x, y); grain(g, c.map(v => v * k), l, pw, R, false, 2.2, 0.8); g.restore();
        g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(x, y + pw - 1, l, 1); g.fillRect(x + l - 1, y, 1, pw); x += l;
      }
    }
  },
  tiles(g, c, p, w, h, R, S) {
    const T = clamp((p.tileSizeM || 0.3) * S, 20, 70), j = Math.max(1.4, (p.groutM || 0.003) * S * 1.6), gc = rgb(p.groutColor || '#8f8c85'), v = p.variation == null ? 0.06 : p.variation;
    g.fillStyle = css(gc); g.fillRect(0, 0, w, h);
    for (let y = 0; y < h; y += T) for (let x = 0; x < w; x += T) {
      const k = 1 - v + R() * v * 2; g.fillStyle = css(c, k); g.fillRect(x + j, y + j, T - j, T - j);
      const gg = g.createLinearGradient(x, y, x + T, y + T); gg.addColorStop(0, 'rgba(255,255,255,.22)'); gg.addColorStop(0.5, 'rgba(255,255,255,0)'); gg.addColorStop(1, 'rgba(0,0,0,.08)'); g.fillStyle = gg; g.fillRect(x + j, y + j, T - j, T - j);
    }
  },
  // a mosaic of small cells (pool tiles: params.cell, params.gap in metres): the 'tile' keyword of the data
  tile(g, c, p, w, h, R, S) { DRAW.tiles(g, c, { tileSizeM: Math.max(p.cell || 0.025, 0.025) * 3.2, groutM: Math.max(p.gap || 0.002, 0.002) * 3, groutColor: '#d7e3ea', variation: 0.1 }, w, h, R, S); },
  'roof-tiles'(g, c, p, w, h, R, S) {
    const tw = clamp((p.tileWidthM || 0.26) * S, 14, 40), gauge = clamp((p.gaugeM || 0.34) * S, 12, 38), v = p.variation == null ? 0.2 : p.variation;
    g.fillStyle = css(c, 0.45); g.fillRect(0, 0, w, h);
    for (let row = 0, y = -gauge; y < h + gauge; row++, y += gauge) for (let x = -(row % 2 ? tw / 2 : 0); x < w + tw; x += tw) {
      const k = 1 - v + R() * v * 1.6, ty = y + gauge * 1.9;
      g.fillStyle = css(c, k); g.beginPath(); g.moveTo(x + 0.5, y); g.lineTo(x + tw - 0.5, y); g.lineTo(x + tw - 0.5, ty - tw * 0.35); g.quadraticCurveTo(x + tw / 2, ty + tw * 0.05, x + 0.5, ty - tw * 0.35); g.closePath(); g.fill();
      g.strokeStyle = 'rgba(0,0,0,.28)'; g.lineWidth = 1; g.stroke();
      const gg = g.createLinearGradient(0, y + gauge, 0, y + gauge * 1.9); gg.addColorStop(0, 'rgba(0,0,0,0)'); gg.addColorStop(1, 'rgba(0,0,0,.34)'); g.fillStyle = gg; g.fill();
      g.strokeStyle = css(c, 1.3, 0.35); g.beginPath(); g.moveTo(x + tw * 0.3, y + 2); g.lineTo(x + tw * 0.3, y + gauge * 1.4); g.stroke();
    }
  },
  metal(g, c, p, w, h, R, S, sw) {
    const gg = g.createLinearGradient(0, 0, w, h * 0.4), m = sw.metalness == null ? 0.8 : sw.metalness;
    gg.addColorStop(0, css(c, 1.18)); gg.addColorStop(0.35, css(c, 0.82)); gg.addColorStop(0.62, css(c, 1.12)); gg.addColorStop(1, css(c, 0.78));
    g.fillStyle = gg; g.fillRect(0, 0, w, h);
    const f = p.finish || 'brushed';
    if (f === 'polished' || f === 'copper-core') { for (let i = 0; i < 3; i++) { const x = R() * w; g.fillStyle = 'rgba(255,255,255,.28)'; g.fillRect(x, 0, 3 + R() * 6, h); } }
    else if (f === 'rusty-ribbed') {
      for (let y = 6; y < h; y += 14) { g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(0, y, w, 2); g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(0, y + 2, w, 1); }
      for (let i = 0; i < 90; i++) { g.fillStyle = `rgba(${150 + R() * 40 | 0},${70 + R() * 30 | 0},30,${0.15 + R() * 0.3})`; g.beginPath(); g.arc(R() * w, R() * h, 1 + R() * 3.5, 0, 7); g.fill(); }
    } else if (f === 'spiral-seam') {
      for (let x = -h; x < w; x += 26) { g.strokeStyle = 'rgba(0,0,0,.32)'; g.lineWidth = 1.6; g.beginPath(); g.moveTo(x, h); g.lineTo(x + h * 0.9, 0); g.stroke(); g.strokeStyle = 'rgba(255,255,255,.3)'; g.beginPath(); g.moveTo(x + 2, h); g.lineTo(x + 2 + h * 0.9, 0); g.stroke(); }
    } else {
      const n = f === 'matt' ? 300 : 520;
      for (let i = 0; i < n; i++) { const y = R() * h, x = R() * w, l = 20 + R() * 60; g.strokeStyle = R() < 0.5 ? `rgba(255,255,255,${0.05 + R() * 0.1 * m})` : `rgba(0,0,0,${0.04 + R() * 0.08})`; g.lineWidth = 0.7; g.beginPath(); g.moveTo(x, y); g.lineTo(x + l, y + (R() - 0.5) * 1.5); g.stroke(); }
    }
  },
  glass(g, c, p, w, h) {
    const gg = g.createLinearGradient(0, 0, 0, h); gg.addColorStop(0, css(c, 1.12)); gg.addColorStop(0.55, css(c, 0.95)); gg.addColorStop(1, css(c, 0.62)); g.fillStyle = gg; g.fillRect(0, 0, w, h);
    const rf = p.reflect == null ? 0.5 : p.reflect;
    g.save(); g.globalAlpha = 0.5 * rf + 0.12; g.fillStyle = '#fff';
    g.beginPath(); g.moveTo(w * 0.12, 0); g.lineTo(w * 0.34, 0); g.lineTo(w * 0.04, h); g.lineTo(-w * 0.1, h); g.fill();
    g.globalAlpha = 0.3 * rf + 0.06; g.beginPath(); g.moveTo(w * 0.42, 0); g.lineTo(w * 0.5, 0); g.lineTo(w * 0.2, h); g.lineTo(w * 0.12, h); g.fill(); g.restore();
    g.strokeStyle = 'rgba(255,255,255,.45)'; g.lineWidth = 2; g.strokeRect(1, 1, w - 2, h - 2);
    g.strokeStyle = 'rgba(0,40,70,.28)'; g.lineWidth = 1; g.strokeRect(4, 4, w - 8, h - 8);
  },
  gravel(g, c, p, w, h, R, S) {
    const st = clamp((p.stoneSizeM || 0.01) * S, 1.6, 22), v = p.variation == null ? 0.15 : p.variation;
    g.fillStyle = css(c, 0.55); g.fillRect(0, 0, w, h);
    const n = Math.min(9000, Math.round(w * h / (st * st * 0.55)));
    for (let i = 0; i < n; i++) { const r = st * (0.45 + R() * 0.6), k = 1 - v + R() * v * 2.2, x = R() * w, y = R() * h; g.fillStyle = css(c, k); g.beginPath(); g.ellipse(x, y, r, r * (0.7 + R() * 0.3), R() * 3, 0, 7); g.fill(); if (r > 3) { g.fillStyle = 'rgba(255,255,255,.14)'; g.beginPath(); g.ellipse(x - r * 0.25, y - r * 0.3, r * 0.4, r * 0.3, 0, 0, 7); g.fill(); } }
  },
  soil(g, c, p, w, h, R) {
    g.fillStyle = css(c); g.fillRect(0, 0, w, h);
    const v = p.variation == null ? 0.2 : p.variation;
    for (let i = 0; i < w * h / 6; i++) { g.fillStyle = css(c, 1 - v + R() * v * 2, 0.7); const s = 0.8 + R() * 2.4; g.fillRect(R() * w, R() * h, s, s); }
    for (let i = 0; i < 40; i++) { g.fillStyle = css(c, 1.25, 0.5); g.beginPath(); g.arc(R() * w, R() * h, 1 + R() * 3, 0, 7); g.fill(); }
  },
  membrane(g, c, p, w, h, R) {
    if (p.translucent) {   // a see-through sheet: what is behind it shows faintly
      g.fillStyle = '#d8dde1'; g.fillRect(0, 0, w, h); g.fillStyle = '#c6ccd1'; for (let y = 0; y < h; y += 12) for (let x = (y / 12 % 2) * 12; x < w; x += 24) g.fillRect(x, y, 12, 12);
      g.fillStyle = css(c, 1, 0.5); g.fillRect(0, 0, w, h);
    } else { g.fillStyle = css(c); g.fillRect(0, 0, w, h); }
    const gg = g.createLinearGradient(0, 0, w, h); gg.addColorStop(0, 'rgba(255,255,255,.22)'); gg.addColorStop(0.45, 'rgba(255,255,255,0)'); gg.addColorStop(1, 'rgba(0,0,0,.18)'); g.fillStyle = gg; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 7; i++) { const y = R() * h; g.strokeStyle = 'rgba(255,255,255,.14)'; g.lineWidth = 1; g.beginPath(); g.moveTo(0, y); g.bezierCurveTo(w * 0.3, y + R() * 8 - 4, w * 0.6, y + R() * 8 - 4, w, y + R() * 6 - 3); g.stroke(); }
  },
  xps(g, c, p, w, h, R, S) {
    g.fillStyle = css(rgb(p.tint || '#7fb6d9')); g.fillRect(0, 0, w, h);
    for (let i = 0; i < w * h / 25; i++) { g.fillStyle = css(c, 0.93 + R() * 0.14, 0.35); g.fillRect(R() * w, R() * h, 1.4, 1.4); }
    const bw = 1.25 * S * 0.5, bh = 0.6 * S * 0.5;
    g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1.2; for (let x = bw; x < w; x += bw) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); } for (let y = bh; y < h; y += bh) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    const gg = g.createLinearGradient(0, 0, w, h); gg.addColorStop(0, 'rgba(255,255,255,.2)'); gg.addColorStop(1, 'rgba(0,0,0,.1)'); g.fillStyle = gg; g.fillRect(0, 0, w, h);
  },
  foam(g, c, p, w, h, R, S) {
    const t = rgb(p.tint || '#f2f2f0'); g.fillStyle = css(t, 0.96); g.fillRect(0, 0, w, h);
    const r = clamp((p.beadSizeM || 0.003) * S * 1.6, 2.4, 5);
    for (let i = 0; i < w * h / (r * r * 1.7); i++) { const x = R() * w, y = R() * h; g.fillStyle = R() < 0.5 ? 'rgba(255,255,255,.95)' : `rgba(120,128,140,${0.28 + R() * 0.3})`; g.beginPath(); g.arc(x, y, r * (0.6 + R() * 0.5), 0, 7); g.fill(); }
  },
  wool(g, c, p, w, h, R) {
    const t = rgb(p.tint || '#e2c458'), f = p.fibre == null ? 0.5 : p.fibre; g.fillStyle = css(t, 0.9); g.fillRect(0, 0, w, h);
    for (let i = 0; i < 1400; i++) { const x = R() * w, y = R() * h, a = R() * Math.PI, l = 8 + R() * 18 * (0.5 + f); g.strokeStyle = css(t, 0.75 + R() * 0.55, 0.45); g.lineWidth = 0.6 + R() * 0.6; g.beginPath(); g.moveTo(x, y); g.quadraticCurveTo(x + Math.cos(a) * l / 2 + R() * 4, y + Math.sin(a) * l / 2 + R() * 4, x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke(); }
  },
  osb(g, c, p, w, h, R, S) {
    const fs = clamp((p.flakeSizeM || 0.06) * S, 12, 34); g.fillStyle = css(c, 0.7); g.fillRect(0, 0, w, h);
    for (let i = 0; i < w * h / (fs * fs * 0.18); i++) {
      g.save(); g.translate(R() * w, R() * h); g.rotate(R() * Math.PI); const fw = fs * (0.6 + R() * 0.8), fh = fs * (0.22 + R() * 0.25);
      g.fillStyle = css(c, 0.72 + R() * 0.5); g.fillRect(-fw / 2, -fh / 2, fw, fh); g.strokeStyle = 'rgba(60,35,10,.35)'; g.lineWidth = 0.7; g.strokeRect(-fw / 2, -fh / 2, fw, fh); g.restore();
    }
  },
  'pv-cells'(g, c, p, w, h) {
    const fc = rgb(p.frameColor || '#c4c8cc'), fr = Math.max(4, w * 0.05); g.fillStyle = css(fc); g.fillRect(0, 0, w, h);
    const nx = p.cellsX || 6, ny = p.cellsY || 10, ix = fr, iy = fr, iw = w - 2 * fr, ih = h - 2 * fr; g.fillStyle = '#0c1228'; g.fillRect(ix, iy, iw, ih);
    const cw = iw / nx, ch = ih / ny, gap = Math.max(1, cw * 0.06);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = ix + i * cw + gap / 2, y = iy + j * ch + gap / 2, gg = g.createLinearGradient(x, y, x + cw, y + ch); gg.addColorStop(0, css(c, 1.35)); gg.addColorStop(1, css(c, 0.8)); g.fillStyle = gg; g.fillRect(x, y, cw - gap, ch - gap);
      g.strokeStyle = 'rgba(190,200,230,.45)'; g.lineWidth = 0.5; for (let b = 1; b <= (p.busbars || 3); b++) { const bx = x + (cw - gap) * b / ((p.busbars || 3) + 1); g.beginPath(); g.moveTo(bx, y); g.lineTo(bx, y + ch - gap); g.stroke(); }
    }
    const gg = g.createLinearGradient(0, 0, w, h); gg.addColorStop(0, 'rgba(255,255,255,.2)'); gg.addColorStop(0.4, 'rgba(255,255,255,0)'); g.fillStyle = gg; g.fillRect(ix, iy, iw, ih);
  },
};
function grain(g, c, w, h, R, vert, sz, strength) {
  const n = Math.round((vert ? w : h) / 2.4 * strength * 2);
  for (let i = 0; i < n; i++) {
    const o = R() * (vert ? w : h), k = 0.74 + R() * 0.4, wob = 1 + R() * 3;
    g.strokeStyle = `rgba(${Math.round(c[0] * k)},${Math.round(c[1] * k)},${Math.round(c[2] * k)},${0.25 + R() * 0.4})`; g.lineWidth = 0.6 + R() * sz * 0.18; g.beginPath();
    for (let s = 0; s <= 10; s++) { const u = s / 10 * (vert ? h : w), v = o + Math.sin(s * 0.9 + i) * wob; if (s) vert ? g.lineTo(v, u) : g.lineTo(u, v); else vert ? g.moveTo(v, 0) : g.moveTo(0, v); }
    g.stroke();
  }
  if (R() < 0.6) { const kx = R() * w, ky = R() * h; g.strokeStyle = 'rgba(60,35,15,.4)'; g.lineWidth = 1; for (let r = 2; r < 7; r += 1.6) { g.beginPath(); g.ellipse(kx, ky, r * 1.8, r * 0.9, 0, 0, 7); g.stroke(); } }
}

export function paintSwatch(g, sw, key, x, y, w, h) {
  const s = sw || { color: '#888', pattern: 'plain', params: {} }, p = s.params || {}, fn = DRAW[s.pattern] || DRAW.plain, R = rng(hash(String(key || s.pattern))), S = Math.max(w, h) / M;
  g.save(); g.translate(x, y); g.beginPath(); g.rect(0, 0, w, h); g.clip();
  fn(g, rgb(s.color), p, w, h, R, S, s);
  g.restore();
}

const masters = new Map();   // id|size -> canvas
function master(mat, size) {
  const k = mat.id + '|' + size; let c = masters.get(k); if (c) return c;
  c = document.createElement('canvas'); c.width = c.height = size * 2; const g = c.getContext('2d');
  paintSwatch(g, mat.swatch, mat.id, 0, 0, size * 2, size * 2); masters.set(k, c); return c;
}
export function swatchCanvas(mat, size = 64) {
  const c = document.createElement('canvas'); c.width = c.height = size * 2; c.style.width = c.style.height = size + 'px'; c.className = 'mt-sw'; c.dataset.pattern = (mat.swatch && mat.swatch.pattern) || 'plain'; c.dataset.material = mat.id;
  c.getContext('2d').drawImage(master(mat, size), 0, 0); return c;
}
const urls = new Map();
export function swatchUrl(mat, size = 96) { const k = mat.id + '|' + size; let u = urls.get(k); if (!u) { u = master(mat, size).toDataURL('image/png'); urls.set(k, u); } return u; }
export const swatchColour = mat => (mat && mat.swatch && mat.swatch.color) || '#888888';
export function swatchStats(canvas) {
  const g = canvas.getContext('2d'), d = g.getImageData(0, 0, canvas.width, canvas.height).data; let n = 0, s = 0, s2 = 0;
  for (let i = 0; i < d.length; i += 4 * 7) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; n++; s += v; s2 += v * v; }
  const mean = s / n; return { mean, variance: s2 / n - mean * mean };
}
