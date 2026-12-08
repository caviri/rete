// The colour maps of the wind view: viridis (speed, perceptually even and colour-blind safe) and ColorBrewer RdBu (pressure coefficient: blue is suction, red is pressure; colour-blind safe,
// light in the middle). Pure: a stop list and a linear interpolation.
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
export const VIRIDIS = ['#440154', '#482878', '#3e4989', '#31688e', '#26828e', '#1f9e89', '#35b779', '#6ece58', '#b5de2b', '#fde725'].map(hex);
export const RDBU = ['#053061', '#2166ac', '#4393c3', '#92c5de', '#d1e5f0', '#f7f7f7', '#fddbc7', '#f4a582', '#d6604d', '#b2182b', '#67001f'].map(hex);
export const MAPS = { speed: VIRIDIS, cp: RDBU };
// t in 0..1 -> [r, g, b] 0..255
export function lut(map, t) {
  const S = MAPS[map] || map, x = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0)) * (S.length - 1), i = Math.min(S.length - 2, Math.floor(x)), f = x - i, a = S[i], b = S[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
// a CSS gradient for a legend bar
export const cssGradient = (map, dir = 'to right') => `linear-gradient(${dir}, ${(MAPS[map] || map).map((c, i, a) => `rgb(${c[0]},${c[1]},${c[2]}) ${(100 * i / (a.length - 1)).toFixed(1)}%`).join(', ')})`;
// a "nice" upper limit of a speed scale: 1, 2, 2.5, 5 times a power of ten that is not below v
export function niceMax(v) { if (!(v > 0)) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p; }
