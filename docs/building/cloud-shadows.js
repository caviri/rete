// Passing cloud shadows: one field of cumulus at a stated height, drifting with the weather's wind, and what it does to the light.
//
//   the field   a seeded, tileable noise texture (512 x 512 bytes over a 24 km tile, one draw-call-free DataTexture), rank-equalised so that "the part of the
//               field above a threshold" is exactly the cover asked for: cloud cover c puts a share c of the sky under cloud, at every c. The threshold for a cover is
//               found against the texture itself, so the shadow probability is the weather's cloud cover (verified in check_building_clouds.mjs).
//   weather     the cover is the weather's own (app.weather.now().cloud: data, what-if or preset), the drift is its wind (from where it blows, the surface wind
//               times 1.8 for the wind at cloud height). Clear sky: nothing. Overcast (cover above about 0.93): the field fades out, the weather's own dimming
//               (weather-fx.js) is already the whole story, there are no moving patches. No active weather, weather clouds off or the scenery off: nothing.
//   shadow      the field projected along the real sun direction: the ground point p is shaded by the cloud at p + sun.xy / sun.z * (H - p.z). Seen from the house
//               that is the point of the cloud layer in front of the sun, so the cloud in the sky dome (scenery.js draws the same field) that covers the sun is
//               the cloud whose shadow reaches the house. No sun (night, below the horizon): no shadow, and the moon casts none.
//   light       (a) the sun light of the house (scene.js setCloudShade): the direct light drops to DEPTH while the house is under cloud and moves a little toward the
//               sky light colour; the diffuse light does not change. When it is not covered the direct light is raised so that its average keeps the weather's
//               direct share (never above a clear sky), so the weather's dimming is not applied twice. Edges are soft: the window of the threshold is about 150 m, a few
//               seconds at the drift of the animation. (b) every lit scenery material and the far landscape multiply by the same factor relative to the house, so
//               one sees the patches arrive and leave on the ground, the garden, the trees and the fields; at the house the factor is exactly 1.
//   time        the position of the field is a function of the clock (date, time, seed): the wind of that hour times the seconds since the day began, so a screenshot
//               is reproducible and moving the clock moves the clouds. While the scenery animation runs (animate on, quality medium or high, no reduced motion) the
//               field also drifts at VISIBLE speed: the ground speed times 6, between 14 and 42 m/s ("calm": a cloud of 800 m takes about a minute to pass). With the
//               animation off that extra drift is zero: nothing moves and nothing renders.
//   cost        no draw call, no extra shadow-map pass (the shadow map is not redrawn: only the intensity of the sun changes). The shader work is one texture read
//               per lit scenery fragment and per far-landscape fragment, three in the sky dome.
//
// API: app.cloudShadows = { set({visible}), get(), state(), factorAt(when), shadeAt(x, y), field() } and the event 'cloudshadow' (state; on a change of cover or
// when the house goes under cloud or out of it). It changes no model number: the energy and thermal models use the hourly irradiance, which already holds the clouds.
import * as THREE from 'three';
import { app } from './app.js';
import { weatherLight } from './scene.js';

export const TILE = 24000;          // m, the period of the field
export const HEIGHT = 1200;         // m, the cloud base above the ground
const N = 512, SEED = 20261129, WIN = 0.05, DEPTH = 0.14, TINT = 0.4, ACCEL = 6, V_MIN = 14, V_MAX = 42;
const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = cl((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

// ---------- the field: tileable value noise, five octaves, then rank-equalised to 0..255 ----------
const data = new Uint8Array(N * N), hist = new Float64Array(256);
(function makeField() {
  let a = SEED >>> 0; const rnd = () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const f = new Float32Array(N * N);
  for (const [P, w] of [[6, 1], [12, 0.6], [24, 0.36], [48, 0.2], [96, 0.1]]) {
    const g = new Float32Array(P * P); for (let i = 0; i < g.length; i++) g[i] = rnd();
    const i0 = new Int32Array(N), i1 = new Int32Array(N), fu = new Float32Array(N);
    for (let x = 0; x < N; x++) { const u = x / N * P, k = Math.floor(u), s = u - k; i0[x] = k % P; i1[x] = (k + 1) % P; fu[x] = s * s * (3 - 2 * s); }
    for (let y = 0; y < N; y++) {
      const ra = i0[y] * P, rb = i1[y] * P, ty = fu[y];
      for (let x = 0; x < N; x++) {
        const tx = fu[x], a0 = g[ra + i0[x]], a1 = g[ra + i1[x]], b0 = g[rb + i0[x]], b1 = g[rb + i1[x]];
        f[y * N + x] += w * ((a0 + (a1 - a0) * tx) * (1 - ty) + (b0 + (b1 - b0) * tx) * ty);
      }
    }
  }
  let lo = 1e9, hi = -1e9; for (let i = 0; i < f.length; i++) { if (f[i] < lo) lo = f[i]; if (f[i] > hi) hi = f[i]; }
  const B = 8192, h = new Float64Array(B), sc = (B - 1) / (hi - lo);
  for (let i = 0; i < f.length; i++) h[Math.round((f[i] - lo) * sc)]++;
  const cdf = new Float64Array(B); let run = 0; for (let b = 0; b < B; b++) { cdf[b] = (run + h[b] / 2) / f.length; run += h[b]; }
  for (let i = 0; i < f.length; i++) { const v = Math.round(255 * cdf[Math.round((f[i] - lo) * sc)]); data[i] = v; hist[v]++; }
})();
const tex = new THREE.DataTexture(data, N, N, THREE.RedFormat, THREE.UnsignedByteType);
tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.generateMipmaps = true; tex.needsUpdate = true;
tex.name = 'cloudField';

// the threshold whose soft edge puts exactly the cover c under cloud (against the texture's own histogram)
const total = N * N;
function meanShade(thr) { let s = 0; for (let v = 0; v < 256; v++) { if (!hist[v]) continue; s += hist[v] * smooth(thr - WIN, thr + WIN, v / 255); } return s / total; }
const thrMemo = new Map();
function thrFor(c) {
  const k = Math.round(c * 2000); if (thrMemo.has(k)) return thrMemo.get(k);
  if (c <= 0.004) { thrMemo.set(k, 1 + WIN * 1.2); return 1 + WIN * 1.2; }
  if (c >= 0.996) { thrMemo.set(k, -WIN * 1.2); return -WIN * 1.2; }
  let a = -0.3, b = 1.3; for (let i = 0; i < 28; i++) { const m = (a + b) / 2; if (meanShade(m) > c) a = m; else b = m; }
  const r = (a + b) / 2; thrMemo.set(k, r); return r;
}
// the same bilinear read the GPU does, on the same bytes: the density 0..1 at a point of the cloud layer (metres, the drift already taken off)
function dens(qx, qy) {
  let u = qx / TILE; u -= Math.floor(u); let v = qy / TILE; v -= Math.floor(v);
  const fx = u * N - 0.5, fy = v * N - 0.5, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy;
  const x0 = (ix + N) % N, x1 = (ix + 1 + N) % N, y0 = (iy + N) % N, y1 = (iy + 1 + N) % N;
  const a = data[y0 * N + x0], b = data[y0 * N + x1], c = data[y1 * N + x0], d = data[y1 * N + x1];
  return ((a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty) / 255;
}

// ---------- the shared GLSL and uniforms (scenery.js: ground, plants, sky; landscape.js: the fields) ----------
export const CS_UNI = {
  uCSTex: { value: tex }, uCSOff: { value: new THREE.Vector2() }, uCSP: { value: new THREE.Vector4(1.1, WIN, TILE, HEIGHT) },
  uCSSun: { value: new THREE.Vector4(0, 0, 1, 0) }, uCSK: { value: new THREE.Vector4(1, 1, 0, 1) }, uCSOn: { value: 0 },
};
export const CS_GLSL = `
uniform sampler2D uCSTex; uniform vec2 uCSOff; uniform vec4 uCSP, uCSSun, uCSK; uniform float uCSOn;
float csDens(vec2 q){ return texture2D(uCSTex, (q - uCSOff) / uCSP.z).r; }
float csShade(vec2 q){ return smoothstep(uCSP.x - uCSP.y, uCSP.x + uCSP.y, csDens(q)); }
float csA(vec3 wp){ if (uCSOn < .5) return 1.; float k = mix(uCSK.x, uCSK.y, csShade(wp.xy + uCSSun.xy * (uCSP.w - wp.z))); return 1. + uCSK.z * (k - 1.); }
float csM(vec3 wp){ return csA(wp) / uCSK.w; }
vec2 csSky(vec3 d, vec3 sd){
  vec2 q = cameraPosition.xy + d.xy / max(d.z, .03) * (uCSP.w - cameraPosition.z);
  float n = csDens(q), n2 = csDens(q + sd.xy * 160.);
  float cov = smoothstep(uCSP.x - uCSP.y * 1.6, uCSP.x + uCSP.y * 1.6, n), thick = smoothstep(uCSP.x, 1., n);
  return vec2(cov, clamp(.66 + (n - n2) * 3.2 - .22 * thick, 0., 1.));
}`;

// ---------- the state ----------
const S = { visible: true, active: false, reason: 'not started', cover: 0, thr: 1.1, dir: [0, 1], vReal: 0, vAnim: 0, windFrom: 0, a: 0, kx: 0, ky: 0, bRaw: 1, share: 0, dayOff: [0, 0], anim: [0, 0],
  sunCovered: 0, shade: 0, k: 1, elev: -90, animating: false, last: 0 };
let tickOff = null, hx = 6, hy = 5, hz = 0, inited = false, lastEmit = '';

const northDeg = () => (app.sun && app.sun.site ? app.sun.site.northAzimuthDeg : 0) || 0;
const towardOf = from => { const th = ((from + 180 + northDeg()) * Math.PI) / 180; return [Math.sin(th), Math.cos(th)]; };
const dayIndex = date => { const m = /^(\d+)-(\d+)-(\d+)/.exec(String(date)); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : 0; };
const wrap = v => ((v % TILE) + TILE) % TILE;

// the cloud weather of a moment: { cover, windFrom, wind } or null when there is none to show
function cloudsOf(w) { return w ? { c: cl(w.cloud, 0, 1), from: w.windDir || 0, wind: w.wind || 0 } : null; }
const speedOf = wind => cl(1.8 * Math.max(wind, 0.5), 2, 40);
const amplitude = (c, elev) => smooth(0.3, 3, elev) * (1 - smooth(0.8, 0.93, c));

// the lighting numbers of a cloud state at a given sun elevation, pure: { a, bRaw }
// the weather's multiplier of the sun light at a moment, as weather-fx.js sets it (for factorAt; the live page reads it from scene.js)
const sunMulOf = (w, c) => { const kb = w.kb != null ? cl(w.kb, 0, 1) : 1 - 0.9 * Math.pow(c, 1.5); return (0.06 + 0.94 * kb) * (1 - 0.3 * (w.thunder ? 1 : 0)); };
function boostOf(c, sunMul) { return Math.min(1 / (1 - c * (1 - DEPTH)), 1 / Math.max(sunMul, 0.06)); }
const kOf = (shade, a, bRaw) => 1 + ((1 - shade) * (bRaw - 1) + shade * (DEPTH - 1)) * a;

function houseShade(thr, offX, offY, kx, ky) { return smooth(thr - WIN, thr + WIN, dens(hx + kx * (HEIGHT - hz) - offX, hy + ky * (HEIGHT - hz) - offY)); }

// ---------- reading the page ----------
function readPage() {
  const W = app.weather, sc = app.scenery && app.scenery.get ? app.scenery.get() : null;
  if (!S.visible) { S.active = false; S.reason = 'switched off'; return null; }
  if (!sc || !sc.on) { S.active = false; S.reason = 'scenery off'; return null; }
  if (!W || !W.active || !W.active()) { S.active = false; S.reason = 'no weather'; return null; }
  if (!W.fx().clouds) { S.active = false; S.reason = 'weather clouds off'; return null; }
  const w = W.now(); if (!w) { S.active = false; S.reason = 'no weather'; return null; }
  S.active = true; S.reason = ''; return w;
}
function sunNow() {
  const L = app.lastSun; if (!L) return { elev: -90, x: 0, y: 0 };
  const sz = Math.max(L.dir.z, 0.06);
  return { elev: L.elevation, x: L.dir.x / sz, y: L.dir.y / sz };
}
function shareNow(elev) {
  const lt = app.lighting; if (!lt || elev <= 0) return 0;
  const D = 4 * smooth(-1, 9, elev) * weatherLight().sun * Math.sin(elev * Math.PI / 180), Sk = lt.hemi().intensity * 0.9 + lt.amb().intensity;
  return D / (D + Sk + 1e-6);
}

// parameters that change with the weather, the sun, the clock (not with every frame)
function params() {
  const b = app.houseBox; if (b) { hx = (b.min.x + b.max.x) / 2; hy = (b.min.y + b.max.y) / 2; }
  const w = readPage(), u = CS_UNI, sun = sunNow();
  S.elev = sun.elev; S.kx = sun.x; S.ky = sun.y;
  if (!w) { u.uCSOn.value = 0; S.cover = 0; S.a = 0; S.shade = S.sunCovered = 0; S.k = 1; S.anim = [0, 0]; applyLight(1, 0); syncTicker(); return; }
  const c = cloudsOf(w), dir = towardOf(c.from), vr = speedOf(c.wind);
  S.cover = c.c; S.thr = thrFor(c.c); S.dir = dir; S.vReal = vr; S.vAnim = cl(vr * ACCEL, V_MIN, V_MAX); S.windFrom = c.from;
  S.a = amplitude(c.c, sun.elev); S.bRaw = boostOf(c.c, weatherLight().sun); S.share = shareNow(sun.elev);
  const g = app.sun.get(), t = dayIndex(g.date) * 86400 + g.time * 3600;
  S.dayOff = [wrap(dir[0] * vr * t), wrap(dir[1] * vr * t)];
  u.uCSOn.value = 1; u.uCSP.value.x = S.thr; u.uCSSun.value.set(sun.x, sun.y, S.a, 0);
  perFrame(); syncTicker();
}
// what changes with the animation clock: the offset, the house's shade, the light
function perFrame() {
  const u = CS_UNI;
  if (!S.active) return;
  const ox = wrap(S.dayOff[0] + S.anim[0]), oy = wrap(S.dayOff[1] + S.anim[1]);
  u.uCSOff.value.set(ox, oy);
  S.shade = S.a > 0 ? houseShade(S.thr, ox, oy, S.kx, S.ky) : 0;
  S.sunCovered = S.shade * S.a;
  S.k = kOf(S.shade, S.a, S.bRaw);
  const kU = kOf(0, S.a, S.bRaw), kC = kOf(1, S.a, S.bRaw);
  u.uCSK.value.set(kU, kC, S.share, 1 + S.share * (S.k - 1));
  applyLight(S.k, TINT * S.sunCovered);
  const flag = S.sunCovered > 0.5 ? 1 : 0, key = flag + ':' + Math.round(S.cover * 20);
  if (key !== lastEmit) { lastEmit = key; if (inited) app.emit('cloudshadow', state()); }
}
const applyLight = (k, tint) => { if (app.setCloudShade) app.setCloudShade(k, tint); };

// ---------- the animation (only while the scenery animates) ----------
function wantTick() {
  const sc = app.scenery && app.scenery.get ? app.scenery.get() : null, lv = app.qualityLevels ? app.qualityLevels()[app.getQuality()].fps : 0;
  return !!(S.active && sc && sc.on && sc.animate && lv > 0 && !reduced() && !document.hidden && S.cover > 0.02 && S.cover < 0.93);
}
function syncTicker() {
  const want = wantTick();
  if (want && !tickOff) {
    const fps = app.qualityLevels()[app.getQuality()].fps;
    S.animating = true;
    tickOff = app.addTicker(dt => {
      S.anim[0] += S.dir[0] * S.vAnim * dt; S.anim[1] += S.dir[1] * S.vAnim * dt;
      S.anim[0] = wrap(S.anim[0]); S.anim[1] = wrap(S.anim[1]); perFrame(); return true;
    }, fps >= 60 ? {} : { fps });
  } else if (!want && tickOff) {
    tickOff(); tickOff = null; S.animating = false;
    if (S.anim[0] || S.anim[1]) { S.anim = [0, 0]; perFrame(); app.requestRender(); }   // still: the field is a function of the clock again
  }
}

// ---------- the API ----------
function state() {
  return {
    visible: S.visible, active: S.active, reason: S.reason, sunCovered: +S.sunCovered.toFixed(4), shade: +S.shade.toFixed(4), factor: +S.k.toFixed(4), coverage: +S.cover.toFixed(3),
    amplitude: +S.a.toFixed(3), windFrom: Math.round(S.windFrom), windToward: S.dir.map(v => +v.toFixed(4)), speed: +(S.animating ? S.vAnim : S.vReal).toFixed(2), realSpeed: +S.vReal.toFixed(2),
    animating: S.animating, height: HEIGHT, tile: TILE, offset: [wrap(S.dayOff[0] + S.anim[0]), wrap(S.dayOff[1] + S.anim[1])].map(v => +v.toFixed(2)), sunElevation: +S.elev.toFixed(2),
  };
}
const get = () => ({ visible: S.visible, active: S.active, reason: S.reason, animating: S.animating, drawCalls: 0, height: HEIGHT });
function set(o = {}) {
  if (o.visible != null && !!o.visible !== S.visible) { S.visible = !!o.visible; params(); app.requestRender(); app.emit('cloudshadow', state()); }
  return get();
}
// local civil date and hour of an instant at the site
function civil(ms) {
  const tz = (app.sun && app.sun.site && app.sun.site.timezone) || 'UTC';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: +p.hour + p.minute / 60 + p.second / 3600 };
}
// the direct-light factor and the shade at the house at a moment (a Date, ms, an ISO string with an offset, or {date:'YYYY-MM-DD', time}), the weather of that moment, no animation drift.
// factor: 1 = no cloud effect; below 1 = the sun is behind a cloud; above 1 = the gaps between clouds (the weather's average direct light kept). For a short-term flicker on a PV reading
// multiply the DIRECT part of the irradiance by factor (a visual effect only: the models use the hourly values).
// the model of a moment, pure: the weather of that moment, the sun there, the field's position (no animation drift)
function modelAt(when, opts = {}) {
  const dt = when && when.date != null ? when : civil(when instanceof Date ? when.getTime() : typeof when === 'number' ? when : Date.parse(when));
  const W = app.weather, w = W && W.active && W.active() ? W.at(dt.date, dt.time) : null;
  const p = app.sun.position({ date: dt.date, time: dt.time }), m = { dt, w, p, c: 0, a: 0, thr: 1.1, ox: 0, oy: 0, kx: 0, ky: 0 };
  if (!w) return m;
  const c = opts.cover != null ? cl(opts.cover, 0, 1) : cl(w.cloud, 0, 1), dir = towardOf(w.windDir || 0), vr = speedOf(w.wind || 0), t = dayIndex(dt.date) * 86400 + dt.time * 3600, sz = Math.max(p.direction.z, 0.06);
  Object.assign(m, { c, a: amplitude(c, p.elevation), thr: thrFor(c), ox: wrap(dir[0] * vr * t), oy: wrap(dir[1] * vr * t), kx: p.direction.x / sz, ky: p.direction.y / sz });
  return m;
}
function factorAt(when, opts = {}) {
  const m = modelAt(when, opts), out = { sunCovered: 0, shade: 0, factor: 1, coverage: 0, elevation: +m.p.elevation.toFixed(2), date: m.dt.date, time: m.dt.time };
  if (!m.w) return out;
  const shade = m.a > 0 ? houseShade(m.thr, m.ox, m.oy, m.kx, m.ky) : 0;
  out.coverage = +m.c.toFixed(3); out.shade = +shade.toFixed(4); out.sunCovered = +(shade * m.a).toFixed(4); out.factor = +kOf(shade, m.a, boostOf(m.c, sunMulOf(m.w, m.c))).toFixed(4);
  return out;
}
// the shade (0..1, with the sun's amplitude) at a ground point now: the same function the ground shader evaluates
// With `when` it is the pure model of that moment (no drift of the animation), the same function.
function shadeAt(x, y, z = 0, when = null) {
  if (when) { const m = modelAt(when); return m.a > 0 ? smooth(m.thr - WIN, m.thr + WIN, dens(x + m.kx * (HEIGHT - z) - m.ox, y + m.ky * (HEIGHT - z) - m.oy)) * m.a : 0; }
  if (!S.active || !S.a) return 0;
  return smooth(S.thr - WIN, S.thr + WIN, dens(x + S.kx * (HEIGHT - z) - wrap(S.dayOff[0] + S.anim[0]), y + S.ky * (HEIGHT - z) - wrap(S.dayOff[1] + S.anim[1]))) * S.a;
}

export function initCloudShadows() {
  if (app.cloudShadows) return app.cloudShadows;
  app.cloudShadows = { set, get, state, factorAt, shadeAt, field: () => ({ size: N, tile: TILE, height: HEIGHT, seed: SEED, window: WIN, depth: DEPTH, thresholdFor: thrFor, meanShade }) };
  let pend = false; const later = () => { if (pend) return; pend = true; queueMicrotask(() => { pend = false; params(); app.requestRender(); }); };
  for (const ev of ['sunlight', 'weather', 'time', 'site', 'scenery', 'quality', 'ready', 'weatherfx']) app.on(ev, later);
  document.addEventListener('visibilitychange', later);
  try { const mq = matchMedia('(prefers-reduced-motion: reduce)'); mq.addEventListener && mq.addEventListener('change', later); } catch { /* no media query */ }
  inited = true; params();
  return app.cloudShadows;
}
