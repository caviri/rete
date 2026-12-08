// Drawing of a thermal bridge solution on a 2D canvas (the pane's section view and the texture of the 3D cut plane): temperature field in a perceptually uniform,
// colour-blind-safe map (viridis), isotherms, flux arrows, the outline of every material rectangle, the marker of the coldest inner surface point. No DOM beyond the canvas it is given.
export const VIRIDIS = ['#440154', '#482878', '#3e4a89', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6dcd59', '#b4de2c', '#fde725'];
const STOPS = VIRIDIS.map(h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]);
export function colorAt(x) {
  const f = Math.min(1, Math.max(0, x)) * (STOPS.length - 1), i = Math.min(STOPS.length - 2, Math.floor(f)), a = STOPS[i], b = STOPS[i + 1], w = f - i;
  return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w];
}
export const cssGradient = () => 'linear-gradient(to right,' + VIRIDIS.join(',') + ')';

export function range(res) {
  const T = res.field.T; let lo = Infinity, hi = -Infinity;
  for (let n = 0; n < T.length; n++) { const v = T[n]; if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  return { lo, hi };
}
const niceStep = raw => { const e = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / e; return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e; };
const find = (xs, x) => { let lo = 0, hi = xs.length - 2; if (x < xs[0] || x > xs[xs.length - 1]) return -1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (xs[m] <= x) lo = m; else hi = m - 1; } return lo; };

// the temperature, flux and rectangle at a point (u, v) of the section, or null outside the material
export function sampleAt(res, u, v) {
  const { xs, ys, T, qx, qy, ridx } = res.field, i = find(xs, u), j = find(ys, v); if (i < 0 || j < 0) return null;
  const ncx = xs.length - 1, c = j * ncx + i; if (!ridx[c]) return null;
  const nx = xs.length, a = (u - xs[i]) / (xs[i + 1] - xs[i]), b = (v - ys[j]) / (ys[j + 1] - ys[j]);
  const t00 = T[j * nx + i], t10 = T[j * nx + i + 1], t11 = T[(j + 1) * nx + i + 1], t01 = T[(j + 1) * nx + i];
  return { T: t00 * (1 - a) * (1 - b) + t10 * a * (1 - b) + t11 * a * b + t01 * (1 - a) * b, qx: qx[c], qy: qy[c], rect: res.def.rects[ridx[c] - 1] };
}

// paint into canvas cv (its width and height are the pixel size). o: {isotherms, arrows, layers, marker, background}. Returns the mapping and the range.
export function paintField(cv, res, o = {}) {
  const W = cv.width, H = cv.height, g = cv.getContext('2d'), { xs, ys, T, qx, qy, ridx } = res.field, nx = xs.length, ncx = nx - 1;
  const u0 = xs[0], u1 = xs[nx - 1], v0 = ys[0], v1 = ys[ys.length - 1], pad = o.pad == null ? Math.round(Math.min(W, H) * 0.03) : o.pad;
  const s = Math.min((W - 2 * pad) / (u1 - u0), (H - 2 * pad) / (v1 - v0)), ox = (W - s * (u1 - u0)) / 2, oy = (H - s * (v1 - v0)) / 2;
  const toPx = (u, v) => [ox + (u - u0) * s, oy + (v1 - v) * s], toWorld = (px, py) => { const u = (px - ox) / s + u0, v = v1 - (py - oy) / s; return u >= u0 && u <= u1 && v >= v0 && v <= v1 ? [u, v] : null; };
  const { lo, hi } = o.range || range(res), span = hi - lo || 1;
  g.clearRect(0, 0, W, H);
  if (o.background) { g.fillStyle = o.background; g.fillRect(0, 0, W, H); }
  const img = g.createImageData(W, H), d = img.data;
  const ci = new Int32Array(W), ca = new Float64Array(W);
  for (let px = 0; px < W; px++) { const u = (px + 0.5 - ox) / s + u0, i = find(xs, u); ci[px] = i; ca[px] = i < 0 ? 0 : (u - xs[i]) / (xs[i + 1] - xs[i]); }
  for (let py = 0; py < H; py++) {
    const v = v1 - (py + 0.5 - oy) / s, j = find(ys, v); if (j < 0) continue; const b = (v - ys[j]) / (ys[j + 1] - ys[j]);
    for (let px = 0; px < W; px++) {
      const i = ci[px]; if (i < 0) continue; const c = j * ncx + i; if (!ridx[c]) continue;
      const a = ca[px], t = T[j * nx + i] * (1 - a) * (1 - b) + T[j * nx + i + 1] * a * (1 - b) + T[(j + 1) * nx + i + 1] * a * b + T[(j + 1) * nx + i] * (1 - a) * b, col = colorAt((t - lo) / span), k = 4 * (py * W + px);
      d[k] = col[0]; d[k + 1] = col[1]; d[k + 2] = col[2]; d[k + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const lw = Math.max(1, Math.round(W / 700));
  if (o.isotherms !== false) {   // marching squares on the cells, one line per step
    const step = niceStep(span / 9); g.lineWidth = lw; g.strokeStyle = 'rgba(255,255,255,.75)'; g.beginPath();
    for (let j = 0; j < ys.length - 1; j++) for (let i = 0; i < ncx; i++) {
      const c = j * ncx + i; if (!ridx[c]) continue;
      const t = [T[j * nx + i], T[j * nx + i + 1], T[(j + 1) * nx + i + 1], T[(j + 1) * nx + i]], mn = Math.min(...t), mx = Math.max(...t);
      for (let L = Math.ceil(mn / step) * step; L <= mx; L += step) {
        const pts = [];   // crossings on edges bottom, right, top, left
        for (let e = 0; e < 4; e++) { const a = t[e], b = t[(e + 1) % 4]; if ((a < L) !== (b < L)) { const f = (L - a) / (b - a); const [x0, y0] = e === 0 ? [xs[i], ys[j]] : e === 1 ? [xs[i + 1], ys[j]] : e === 2 ? [xs[i + 1], ys[j + 1]] : [xs[i], ys[j + 1]], [x1, y1] = e === 0 ? [xs[i + 1], ys[j]] : e === 1 ? [xs[i + 1], ys[j + 1]] : e === 2 ? [xs[i], ys[j + 1]] : [xs[i], ys[j]]; pts.push(toPx(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f)); } }
        for (let q = 0; q + 1 < pts.length; q += 2) { g.moveTo(pts[q][0], pts[q][1]); g.lineTo(pts[q + 1][0], pts[q + 1][1]); }
      }
    }
    g.stroke();
  }
  if (o.layers !== false) {
    g.lineWidth = lw; g.strokeStyle = 'rgba(0,0,0,.55)';
    for (const r of res.def.rects) { const [x0, y0] = toPx(r.u0, r.v1), [x1, y1] = toPx(r.u1, r.v0); g.strokeRect(x0, y0, x1 - x0, y1 - y0); }
  }
  if (o.arrows !== false) {
    let qm = 0; for (let c = 0; c < qx.length; c++) { const m = Math.hypot(qx[c], qy[c]); if (m > qm) qm = m; }
    const sp = Math.max(18, Math.round(W / 28)); g.lineWidth = Math.max(1, lw); g.strokeStyle = '#111'; g.fillStyle = '#111';
    for (let py = sp / 2; py < H; py += sp) for (let px = sp / 2; px < W; px += sp) {
      const w = toWorld(px, py); if (!w) continue; const sm = sampleAt(res, w[0], w[1]); if (!sm) continue; const m = Math.hypot(sm.qx, sm.qy); if (!(m > 0)) continue;
      const len = (0.25 + 0.75 * Math.sqrt(m / qm)) * sp * 0.8, dx = sm.qx / m * len, dy = -sm.qy / m * len;   // q = -k grad T already points the way the heat flows; y of the canvas runs down
      const ax = px - dx / 2, ay = py - dy / 2, bx = px + dx / 2, by = py + dy / 2, hl = Math.min(len * 0.45, 7), ang = Math.atan2(by - ay, bx - ax);
      g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke(); g.beginPath(); g.moveTo(bx, by); g.lineTo(bx - hl * Math.cos(ang - 0.45), by - hl * Math.sin(ang - 0.45)); g.lineTo(bx - hl * Math.cos(ang + 0.45), by - hl * Math.sin(ang + 0.45)); g.closePath(); g.fill();
    }
  }
  if (o.marker !== false && res.tsiMin && res.tsiMin.at) {
    const [mx, my] = toPx(res.tsiMin.at[0], res.tsiMin.at[1]), r = Math.max(5, W / 90);
    g.lineWidth = Math.max(2, lw * 2); g.strokeStyle = '#fff'; g.beginPath(); g.arc(mx, my, r, 0, 6.2832); g.stroke();
    g.strokeStyle = '#d6001c'; g.lineWidth = Math.max(1.5, lw * 1.2); g.beginPath(); g.arc(mx, my, r, 0, 6.2832); g.moveTo(mx - r * 1.6, my); g.lineTo(mx + r * 1.6, my); g.moveTo(mx, my - r * 1.6); g.lineTo(mx, my + r * 1.6); g.stroke();
  }
  return { toPx, toWorld, scale: s, lo, hi };
}
