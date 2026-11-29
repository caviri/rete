// The sun, physically placed: NOAA solar position (declination, equation of time,
// hour angle) for a date, a local clock time and the site, turned into a direction in
// the model frame with the model's true north. Also: sunrise/sunset, the sun path arc,
// the compass rose and "play day".
//
// position(dateTime) is pure: no scene, no state. A thermal simulation can sample it.
import * as THREE from 'three';
import { app } from './app.js';
import { t, fmtDate } from './i18n.js';

const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const DEFAULT_SITE = { latitude: 49.10, longitude: 8.43, timezone: 'Europe/Berlin', trueNorth: [0, 1], northAzimuthDeg: 0, name: 'Karlsruhe (default)' };
let site = { ...DEFAULT_SITE };
let date = null, time = 12;   // local date 'YYYY-MM-DD' and local clock hours (decimal)
let playing = null, pathGroup = null, pathOn = false, marker = null;

// ---------- time zones ----------
const fmtCache = new Map();
function tzOffsetMin(utcMs, tz) {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); fmtCache.set(tz, f); }
  const p = {}; f.formatToParts(new Date(utcMs)).forEach(x => { p[x.type] = +x.value; });
  return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000) / 60000;
}
function parseDate(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d));
  if (!m) throw new Error('date must be YYYY-MM-DD, got "' + d + '".');
  return [+m[1], +m[2], +m[3]];
}
export function parseTime(t) {
  if (typeof t === 'number') { if (!isFinite(t) || t < 0 || t > 24) throw new Error('time must be 0 to 24 hours.'); return t; }
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(t));
  if (!m || +m[1] > 24 || +m[2] > 59) throw new Error('time must be HH:MM or hours 0 to 24, got "' + t + '".');
  return +m[1] + m[2] / 60 + (m[3] ? +m[3] / 3600 : 0);
}
function localToUtc(dateStr, hours, tz) {
  const [y, mo, d] = parseDate(dateStr);
  const base = Date.UTC(y, mo - 1, d) + hours * 3600000;
  let off = tzOffsetMin(base, tz), utc = base - off * 60000;
  const off2 = tzOffsetMin(utc, tz); if (off2 !== off) utc = base - off2 * 60000;
  return utc;
}
export const hoursStr = h => { if (h == null) return '—'; const m = Math.round(h * 60) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };

// ---------- NOAA solar maths ----------
function solarTerms(utcMs) {
  const jd = utcMs / 86400000 + 2440587.5, T = (jd - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T), Mr = rad(M);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(Mr) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * Mr) * (0.019993 - 0.000101 * T) + Math.sin(3 * Mr) * 0.000289;
  const omega = 125.04 - 1934.136 * T;
  const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(rad(omega));
  const eps = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(rad(omega));
  const decl = deg(Math.asin(Math.sin(rad(eps)) * Math.sin(rad(lambda))));
  const y = Math.tan(rad(eps / 2)) ** 2, l0 = rad(L0);
  const eot = 4 * deg(y * Math.sin(2 * l0) - 2 * e * Math.sin(Mr) + 4 * e * y * Math.sin(Mr) * Math.cos(2 * l0) - 0.5 * y * y * Math.sin(4 * l0) - 1.25 * e * e * Math.sin(2 * Mr));
  return { decl, eot };
}
function horizontal(utcMs, lat, lon) {
  const { decl, eot } = solarTerms(utcMs);
  const minutes = ((utcMs % 86400000) + 86400000) % 86400000 / 60000;
  let tst = (minutes + eot + 4 * lon) % 1440; if (tst < 0) tst += 1440;
  let ha = tst / 4 - 180; if (ha < -180) ha += 360;
  const la = rad(lat), de = rad(decl), h = rad(ha);
  const cosZ = Math.sin(la) * Math.sin(de) + Math.cos(la) * Math.cos(de) * Math.cos(h);
  const Z = Math.acos(Math.min(1, Math.max(-1, cosZ)));
  const arg = Math.min(1, Math.max(-1, ((Math.sin(la) * Math.cos(Z)) - Math.sin(de)) / (Math.cos(la) * Math.sin(Z) || 1e-9)));
  const a = deg(Math.acos(arg));
  const az = ha > 0 ? (a + 180) % 360 : (540 - a) % 360;
  return { azimuth: az, elevation: 90 - deg(Z), declination: decl, eot };
}
const toDir = (az, el, s) => {
  const th = rad(az + s.northAzimuthDeg), ce = Math.cos(rad(el));
  return new THREE.Vector3(Math.sin(th) * ce, Math.cos(th) * ce, Math.sin(rad(el)));
};
function utcOf(dt, s) {
  if (dt instanceof Date) return dt.getTime();
  if (typeof dt === 'number') return dt;
  if (typeof dt === 'string') { const t = Date.parse(dt); if (isNaN(t)) throw new Error('cannot read date-time "' + dt + '"; give ISO with an offset, or {date, time}.'); return t; }
  if (dt && dt.date != null) return localToUtc(dt.date, parseTime(dt.time ?? 12), s.timezone);
  throw new Error('position needs a Date, an ISO string, or {date, time}.');
}
// Pure. dateTime: Date | ms | ISO string with offset | {date:'YYYY-MM-DD', time: hours | 'HH:MM'} (local to the site).
// Returns {azimuth (deg from true north, clockwise), elevation (deg), direction (unit Vector3 toward the sun, model frame), isDay, declination}.
export function position(dateTime, siteOverride) {
  const s = { ...site, ...(siteOverride || {}) };
  if (siteOverride && siteOverride.trueNorth && siteOverride.northAzimuthDeg == null) s.northAzimuthDeg = deg(Math.atan2(siteOverride.trueNorth[0], siteOverride.trueNorth[1]));
  const r = horizontal(utcOf(dateTime, s), s.latitude, s.longitude);
  return { azimuth: r.azimuth, elevation: r.elevation, direction: toDir(r.azimuth, r.elevation, s), isDay: r.elevation > 0, declination: r.declination };
}
// sunrise, solar noon and sunset (local decimal hours) for a local date; null when the sun does not rise/set
export function sunTimes(dateStr, s = site) {
  const [y, mo, d] = parseDate(dateStr);
  const dayStart = Date.UTC(y, mo - 1, d);
  const noonUtc = localToUtc(dateStr, 12, s.timezone);
  let t = solarTerms(noonUtc), res = {};
  for (let k = 0; k < 2; k++) {
    const la = rad(s.latitude), de = rad(t.decl);
    const c = Math.cos(rad(90.833)) / (Math.cos(la) * Math.cos(de)) - Math.tan(la) * Math.tan(de);
    const noonMin = 720 - 4 * s.longitude - t.eot;
    if (c < -1 || c > 1) { res = { sunrise: null, sunset: null, solarNoon: null, polar: c < -1 ? 'day' : 'night' }; break; }
    const ha = deg(Math.acos(c));
    const toLocal = min => { const u = dayStart + min * 60000; return (u + tzOffsetMin(u, s.timezone) * 60000 - dayStart) / 3600000; };
    res = { sunrise: toLocal(noonMin - 4 * ha), sunset: toLocal(noonMin + 4 * ha), solarNoon: toLocal(noonMin) };
    t = solarTerms(dayStart + (noonMin - 4 * ha) * 60000);   // refine at sunrise
  }
  return res;
}

// ---------- state ----------
const todayStr = () => { const n = new Date(); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0') + '-' + String(n.getDate()).padStart(2, '0'); };
export function get() {
  const p = position({ date, time }), st = sunTimes(date);
  return {
    date, time, timeStr: hoursStr(time), azimuth: +p.azimuth.toFixed(2), elevation: +p.elevation.toFixed(2),
    direction: p.direction.clone(), isDay: p.isDay, sunrise: st.sunrise, sunset: st.sunset, solarNoon: st.solarNoon,
    sunriseStr: hoursStr(st.sunrise), sunsetStr: hoursStr(st.sunset), site: { ...site },
  };
}
function apply(silent) {
  const p = position({ date, time });
  updateMoon();   // before the sun is applied: the moonlight depends on where the Moon is
  app.applySun(p.direction, p.elevation);
  if (marker) { marker.visible = p.isDay && pathOn && !yearOn; marker.position.copy(app.HOUSE_CENTER).addScaledVector(p.direction, PATH_R); }
  updateYearMarker();
  app.requestRender();
  if (!silent) app.emit('time', { ...get() });
}
// set({date?, time?}) : date 'YYYY-MM-DD', time hours (0..24) or 'HH:MM', local to the site
export function set(o = {}) {
  if (o.date != null) { parseDate(o.date); const dateChanged = o.date !== date; date = o.date; if (dateChanged) { buildPath(); buildMoonPath(); buildYear(); } }
  if (o.time != null) time = parseTime(o.time);
  apply();
  return get();
}
export function setSite(s = {}) {
  const n = { ...site };
  if (s.latitude != null) { if (!(Math.abs(+s.latitude) <= 90)) throw new Error('latitude must be -90..90'); n.latitude = +s.latitude; }
  if (s.longitude != null) { if (!(Math.abs(+s.longitude) <= 180)) throw new Error('longitude must be -180..180'); n.longitude = +s.longitude; }
  if (s.timezone != null) { try { tzOffsetMin(Date.now(), s.timezone); } catch { throw new Error('unknown time zone "' + s.timezone + '" (use an IANA name such as Europe/Berlin).'); } n.timezone = s.timezone; }
  if (Array.isArray(s.trueNorth) && s.trueNorth.length >= 2) { n.trueNorth = [+s.trueNorth[0], +s.trueNorth[1]]; n.northAzimuthDeg = deg(Math.atan2(n.trueNorth[0], n.trueNorth[1])); }
  if (s.northAzimuthDeg != null && !Array.isArray(s.trueNorth)) { n.northAzimuthDeg = +s.northAzimuthDeg; n.trueNorth = [Math.sin(rad(n.northAzimuthDeg)), Math.cos(rad(n.northAzimuthDeg))]; }
  if (s.name) n.name = s.name;
  site = n; buildPath(); buildMoonPath(); buildYear(); apply();
  app.emit('site', { ...site });
  return { ...site };
}

// ---------- play day ----------
export function playDay(on = true) {
  if (!on) { if (playing) { playing(); playing = null; app.emit('play', { playing: false }); } return false; }
  if (playing) return true;
  const st = sunTimes(date); const a = st.sunrise ?? 6, b = st.sunset ?? 18;
  if (time < a || time >= b - 0.05) time = a;
  playing = app.addTicker(dt => {
    time += dt * (b - a) / 14;                        // a day in about 14 seconds
    if (time >= b) { time = b; apply(); playing = null; app.emit('play', { playing: false }); return false; }
    apply();
  });
  app.emit('play', { playing: true });
  return true;
}

// ---------- the sun path in the sky ----------
const PATH_R = 70;
function label(txt) {
  const c = document.createElement('canvas'); c.width = 64; c.height = 32;
  const g = c.getContext('2d'); g.font = '600 24px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#ffe9a8'; g.fillText(txt, 32, 17);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: t, transparent: true, depthWrite: false, fog: false }));
  s.scale.set(4.5, 2.25, 1); return s;
}
function buildPath() {
  if (!pathGroup) return;
  pathGroup.clear();
  if (!date) return;
  const pts = [], ticks = [];
  todayPts = pts;
  for (let h = 0; h <= 24; h += 1 / 12) {
    const p = position({ date, time: h });
    if (p.elevation > -1) { pts.push(app.HOUSE_CENTER.clone().addScaledVector(p.direction, PATH_R)); if (Math.abs(h - Math.round(h)) < 1e-6 && p.elevation > 0.5) ticks.push([Math.round(h), p]); }
  }
  if (pts.length > 1) {
    pathGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xffc94a, fog: false, transparent: true, opacity: 0.9 })));
  }
  updateYearToday();
  ticks.forEach(([h, p]) => {
    const c = app.HOUSE_CENTER.clone().addScaledVector(p.direction, PATH_R);
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.7, 8, 6), new THREE.MeshBasicMaterial({ color: 0xffe08a, fog: false })); dot.position.copy(c); pathGroup.add(dot);
    const l = label(String(h)); l.position.copy(c).addScaledVector(p.direction, 0.1); l.position.z += 2.2; pathGroup.add(l);
  });
  app.requestRender();
}
export function setPathVisible(v) {
  pathOn = !!v; pathGroup.visible = pathOn; if (marker) marker.visible = pathOn && !yearOn && get().isDay;
  if (pathOn) buildPath();
  updateYearToday(); app.requestRender(); app.emit('sunpath', { visible: pathOn });
}

// ---------- the sun paths of the year ----------
// Off by default. The same sphere as the day arc (PATH_R around HOUSE_CENTER, the site's true north), built from position(), so a point
// of a curve and app.sun.position() for the same date and time are the same number. Built once per site and year, only while shown:
//   - the 21st of each month: that day's arc above the horizon. The June solstice is warm (orange), the December one cool (blue), March and
//     September (the equinox) pale yellow; the other months are drawn thin in a muted tint between warm and cool by their declination.
//     The four strong arcs and today's arc are wide lines (Line2, a width in screen pixels, since WebGL lines are 1 px); the rest are plain lines;
//   - the hour lines: for each whole hour of the clock, the curve (analemma) the sun traces at that clock hour through the year, a sample
//     every 5 days, thin neutral grey (one LineSegments). The number sits just outside the outer solstice arc (June in the north, December in
//     the south), one Points object with a text atlas at constant screen size; when two numbers come closer than about 30 px every second one
//     (then every third) is dropped, recomputed at each render;
//   - month labels (21 Jun, 21 Mar / 21 Sep, 21 Dec) at the eastern end of their arc, in the arc's colour, constant screen size, dark halo.
// Time convention: the site's CIVIL time, the same one app.sun.get().time and the clock use (time zone with daylight saving), so the marker for
// "now" always lies on its hour line. Because the clock jumps an hour when the zone changes, an hour line is drawn in two families (winter time,
// summer time) and is cut where the offset changes. The numbers sit on the summer-time family (June's arc is in summer time).
// Everything is depth tested (the house and the trees hide it); the sky dome writes no depth, so nothing fights with it.
const YEAR_WARM = 0xff8a3d, YEAR_COOL = 0x4aa3ff, YEAR_EQ = 0xfff0a0;
const css = hex => '#' + hex.toString(16).padStart(6, '0');
let yearGroup = null, yearContent = null, yearOn = false, yearKey = '', yearMarker = null, yearToday = null, todayPts = [];
let L2 = null, L2load = null;   // null: not loaded yet; false: could not load (plain lines are used)
function loadL2() {
  if (L2load) return;
  L2load = Promise.all([import('three/addons/lines/LineSegments2.js'), import('three/addons/lines/LineSegmentsGeometry.js'), import('three/addons/lines/LineMaterial.js')])
    .then(([a, b, c]) => { L2 = { Seg: a.LineSegments2, Geo: b.LineSegmentsGeometry, Mat: c.LineMaterial }; })
    .catch(e => { console.warn('sun year: wide lines did not load', e); L2 = false; })
    .then(() => { if (yearOn) buildYear(true); updateYearToday(); app.requestRender(); });
}
// a wide line over pairs of points (flat arrays), colours per vertex (flat) or one colour
function wideLines(pos, color, width, opacity) {
  const vc = Array.isArray(color);
  if (!L2) {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    if (vc) g.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
    return new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: vc, color: vc ? 0xffffff : color, fog: false, transparent: true, opacity }));
  }
  const g = new L2.Geo(); g.setPositions(pos); if (vc) g.setColors(color);
  const m = new L2.Mat({ color: vc ? 0xffffff : color, vertexColors: vc, linewidth: width, transparent: true, opacity, fog: false });
  const o = new L2.Seg(g, m); o.frustumCulled = false;
  const vp = new THREE.Vector4();
  o.onBeforeRender = r => { r.getCurrentViewport(vp); const pr = r.getPixelRatio(); m.resolution.set(vp.z / pr, vp.w / pr); };
  return o;
}
function yearOf() { return +String(date).slice(0, 4); }
// a label with a dark halo; constant size on the screen (sizeAttenuation off: the scale is a fraction of the view's height)
function haloLabel(txt, hex) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 48;
  const g = c.getContext('2d'); g.font = '700 27px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  g.lineWidth = 7; g.strokeStyle = 'rgba(8,12,22,.92)'; g.strokeText(txt, 128, 25); g.fillStyle = css(hex); g.fillText(txt, 128, 25);
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tx, transparent: true, depthWrite: false, fog: false, sizeAttenuation: false }));
  s.center.set(0.5, 0); s.scale.set(0.042 * 256 / 48, 0.042, 1); s.renderOrder = 5; return s;
}
const day21 = (y, m) => y + '-' + String(m + 1).padStart(2, '0') + '-21';
const monthText = (y, m) => fmtDate(new Date(Date.UTC(y, m, 21)), { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayStr = (y, doy) => { const d = new Date(Date.UTC(y, 0, 1 + doy)); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); };
const onSphere = p => app.HOUSE_CENTER.clone().addScaledVector(p.direction, PATH_R);
const rgb = (hex, f = 1) => [((hex >> 16) & 255) / 255 * f, ((hex >> 8) & 255) / 255 * f, (hex & 255) / 255 * f];
const mix = (a, b, t) => { const x = rgb(a), y = rgb(b); return x.map((v, i) => v + (y[i] - v) * t); };
function hourAtlas() {   // 5x5 cells of 64 px: the numbers 0..24, bold, dark halo
  const c = document.createElement('canvas'); c.width = c.height = 320;
  const g = c.getContext('2d'); g.font = '700 36px system-ui,sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round'; g.lineWidth = 8; g.strokeStyle = 'rgba(8,12,22,.92)'; g.fillStyle = '#f2f5f8';
  for (let i = 0; i < 25; i++) { const x = (i % 5) * 64 + 32, y = Math.floor(i / 5) * 64 + 34; g.strokeText(String(i), x, y); g.fillText(String(i), x, y); }
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.NoColorSpace; return tx;
}
function buildYear(force) {
  if (!yearGroup || !date) return;
  const key = [site.latitude, site.longitude, site.timezone, site.northAzimuthDeg, yearOf()].join('|');
  if (!yearOn) { yearKey = ''; return; }
  if (L2 === null) { loadL2(); return; }
  if (key === yearKey && !force) return;
  yearKey = key;
  yearContent.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } });
  yearContent.clear();
  const y = yearOf(), north = site.latitude >= 0;
  // the daily arcs of the 21st of each month: strong ones wide, the others thin and muted
  const wp = [], wc = [], tp = [], tc = [];
  for (let m = 0; m < 12; m++) {
    const strong = m === 5 || m === 11 || m === 2 || m === 8;
    const hex = m === 5 ? YEAR_WARM : m === 11 ? YEAR_COOL : YEAR_EQ;
    let prev = null, first = null, dec = 0;
    const pp = strong ? wp : tp;
    const cols = [];
    for (let h = 0; h <= 24 + 1e-9; h += 1 / 12) {
      const p = position({ date: day21(y, m), time: Math.min(24, h) }); dec = p.declination;
      const v = p.elevation > -0.3 ? onSphere(p) : null;
      if (v && !first) first = v;
      if (v && prev) pp.push(prev.x, prev.y, prev.z, v.x, v.y, v.z);
      prev = v;
    }
    const n = (pp.length - (strong ? wc.length : tc.length)) / 3;   // vertices added for this arc (the colour arrays catch up)
    const c = strong ? rgb(hex) : mix(0x6f93c2, 0xcc9a5a, Math.min(1, Math.max(0, (dec + 23.44) / 46.88)));
    for (let i = 0; i < n; i++) (strong ? wc : tc).push(...c);
    if (m === 8 || !strong || !first) continue;
    const txt = m === 2 ? monthText(y, 2) + ' / ' + monthText(y, 8) : monthText(y, m);
    const l = haloLabel(txt, hex); l.position.copy(first); l.position.z += 1.2; yearContent.add(l);
  }
  yearContent.add(wideLines(tp, tc, 1, 0.8));
  yearContent.add(wideLines(wp, wc, 4.4, 0.95));
  // the hour lines: per whole clock hour, a sample every 5 days; cut where the horizon or the zone's offset interrupts
  const days = [];
  for (let d = 0; d < 366; d += 5) { const s = dayStr(y, d); if (s.slice(0, 4) !== String(y)) break; days.push([s, tzOffsetMin(localToUtc(s, 12, site.timezone), site.timezone)]); }
  const hp = [];
  for (let h = 1; h <= 23; h++) {
    let prev = null;
    for (const [s, off] of days) {
      const p = position({ date: s, time: h });
      const v = p.elevation > -0.3 ? onSphere(p) : null;
      if (v && prev && prev.off === off) hp.push(prev.v.x, prev.v.y, prev.v.z, v.x, v.y, v.z);
      prev = v ? { v, off } : null;
    }
  }
  if (hp.length) {
    const hg = new THREE.BufferGeometry(); hg.setAttribute('position', new THREE.Float32BufferAttribute(hp, 3));
    yearContent.add(new THREE.LineSegments(hg, new THREE.LineBasicMaterial({ color: 0xd2d6dc, fog: false, transparent: true, opacity: 0.38 })));
  }
  // the hour numbers, just outside the outer solstice arc (a few degrees higher)
  const outer = day21(y, north ? 5 : 11), lp = [], lc = [], lv = [];
  for (let h = 1; h <= 23; h++) {
    const p = position({ date: outer, time: h }); if (p.elevation < 0.5) continue;
    const q = app.HOUSE_CENTER.clone().addScaledVector(toDir(p.azimuth, p.elevation + 4, site), PATH_R);
    lp.push(q.x, q.y, q.z); lc.push(h); lv.push(q);
  }
  if (lp.length) {
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3)); lg.setAttribute('cell', new THREE.Float32BufferAttribute(lc, 1));
    const SIZE = 32;
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, uniforms: { map: { value: hourAtlas() }, size: { value: SIZE }, skip: { value: 1 } },
      vertexShader: 'attribute float cell; uniform float size; uniform float skip; varying float vCell; void main(){ vCell = cell; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_PointSize = size; if (mod(cell, skip) > 0.5) gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }',
      fragmentShader: 'uniform sampler2D map; varying float vCell; void main(){ float c = floor(vCell + 0.5); vec2 o = vec2(mod(c, 5.0), 4.0 - floor(c / 5.0)); vec4 t = texture2D(map, (o + vec2(gl_PointCoord.x, 1.0 - gl_PointCoord.y)) / 5.0); gl_FragColor = vec4(t.rgb, t.a); }',
    });
    const pts = new THREE.Points(lg, mat); pts.frustumCulled = false; pts.renderOrder = 5;
    const vp = new THREE.Vector4(), a = new THREE.Vector3(), b = new THREE.Vector3();
    pts.onBeforeRender = (r, sc, cam) => {
      const pr = r.getPixelRatio(); r.getCurrentViewport(vp); mat.uniforms.size.value = SIZE * pr;
      let best = 1e9;   // the closest pair of neighbouring numbers on the screen, in css pixels
      for (let i = 1; i < lv.length; i++) {
        a.copy(lv[i - 1]).project(cam); b.copy(lv[i]).project(cam);
        if (a.z > 1 || b.z > 1) continue;
        best = Math.min(best, Math.hypot((a.x - b.x) * vp.z / pr / 2, (a.y - b.y) * vp.w / pr / 2));
      }
      mat.uniforms.skip.value = best < 15 ? 3 : best < 30 ? 2 : 1;
    };
    yearContent.add(pts);
  }
  updateYearToday(); app.requestRender();
}
function updateYearToday() {
  if (L2 === null) return;
  if (yearToday) { yearGroup.remove(yearToday); yearToday.geometry.dispose(); yearToday.material.dispose(); yearToday = null; }
  if (!yearOn || todayPts.length < 2) return;
  const pp = []; for (let i = 1; i < todayPts.length; i++) pp.push(todayPts[i - 1].x, todayPts[i - 1].y, todayPts[i - 1].z, todayPts[i].x, todayPts[i].y, todayPts[i].z);
  yearToday = wideLines(pp, 0xffffff, 2.2, 0.95); yearToday.renderOrder = 2; yearGroup.add(yearToday);
}
function updateYearMarker() {
  if (!yearMarker) return;
  const p = position({ date, time });
  yearMarker.visible = yearOn && p.isDay; yearMarker.position.copy(app.HOUSE_CENTER).addScaledVector(p.direction, PATH_R);
}
// the marker for now: a small sun disc with a dark ring, constant size on the screen, drawn after the lines
function makeYearMarker() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(10,14,24,.95)'; g.beginPath(); g.arc(32, 32, 30, 0, 7); g.fill();
  g.fillStyle = '#ffd23a'; g.beginPath(); g.arc(32, 32, 22, 0, 7); g.fill();
  g.fillStyle = '#fff3b8'; g.beginPath(); g.arc(28, 28, 10, 0, 7); g.fill();
  const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tx, transparent: true, depthWrite: false, fog: false, sizeAttenuation: false }));
  s.scale.set(0.034, 0.034, 1); s.renderOrder = 10; s.visible = false; return s;
}
export function setYearVisible(v) {
  yearOn = !!v; yearGroup.visible = yearOn;
  if (yearOn) buildYear(); else yearKey = '';
  if (marker) marker.visible = pathOn && !yearOn && get().isDay;   // the year overlay has its own marker
  updateYearToday(); updateYearMarker(); app.requestRender(); app.emit('sunyear', { visible: yearOn });
}

// ---------- the Moon ----------
// A truncated Meeus lunar theory (Astronomical Algorithms ch. 47: the 32 largest terms of longitude and distance, 14 of latitude, the
// three additive terms), about 0.02 degrees in position; topocentric (the parallax of up to a degree is included), turned into
// the same frame as the sun: azimuth from true north, then the model's north. The phase comes from the sun-moon geometry.
const LON_TERMS = [   // D, M, M', F, sum l (1e-6 deg), sum r (1e-3 km)
  [0, 0, 1, 0, 6288774, -20905355], [2, 0, -1, 0, 1274027, -3699111], [2, 0, 0, 0, 658314, -2955968], [0, 0, 2, 0, 213618, -569925],
  [0, 1, 0, 0, -185116, 48888], [0, 0, 0, 2, -114332, -3149], [2, 0, -2, 0, 58793, 246158], [2, -1, -1, 0, 57066, -152138],
  [2, 0, 1, 0, 53322, -170733], [2, -1, 0, 0, 45758, -204586], [0, 1, -1, 0, -40923, -129620], [1, 0, 0, 0, -34720, 108743],
  [0, 1, 1, 0, -30383, 104755], [2, 0, 0, -2, 15327, 10321], [0, 0, 1, 2, -12528, 0], [0, 0, 1, -2, 10980, 79661],
  [4, 0, -1, 0, 10675, -34782], [0, 0, 3, 0, 10034, -23210], [4, 0, -2, 0, 8548, -21636], [2, 1, -1, 0, -7888, 24208],
  [2, 1, 0, 0, -6766, 30824], [1, 0, -1, 0, -5163, -8379], [1, 1, 0, 0, 4987, -16675], [2, -1, 1, 0, 4036, -12831],
  [2, 0, 2, 0, 3994, -10445], [4, 0, 0, 0, 3861, -11650], [2, 0, -3, 0, 3665, 14403], [0, 1, -2, 0, -2689, -7003],
  [2, 0, -1, 2, -2602, 0], [2, -1, -2, 0, 2390, 10056], [1, 0, 1, 0, -2348, 6322], [2, -2, 0, 0, 2236, -9884],
];
const LAT_TERMS = [   // D, M, M', F, sum b (1e-6 deg)
  [0, 0, 0, 1, 5128122], [0, 0, 1, 1, 280602], [0, 0, 1, -1, 277693], [2, 0, 0, -1, 173237], [2, 0, -1, 1, 55413], [2, 0, -1, -1, 46271],
  [2, 0, 0, 1, 32573], [0, 0, 2, 1, 17198], [2, 0, 1, -1, 9266], [0, 0, 2, -1, 8822], [2, -1, 0, -1, 8216], [2, 0, -2, -1, 4324],
  [2, 0, 1, 1, 4200], [2, 1, 0, -1, -3359],
];
const norm360 = x => ((x % 360) + 360) % 360;
const AU_KM = 149597870.7, EARTH_KM = 6378.137;
// geocentric ecliptic place of the Moon and the Sun's longitude for an instant
function lunar(utcMs) {
  const jd = utcMs / 86400000 + 2440587.5, T = (jd - 2451545) / 36525;
  const Lp = norm360(218.3164477 + 481267.88123421 * T), D = rad(norm360(297.8501921 + 445267.1114034 * T)), M = rad(norm360(357.5291092 + 35999.0502909 * T));
  const Mp = rad(norm360(134.9633964 + 477198.8675055 * T)), F = rad(norm360(93.2720950 + 483202.0175233 * T));
  const A1 = rad(norm360(119.75 + 131.849 * T)), A2 = rad(norm360(53.09 + 479264.290 * T)), A3 = rad(norm360(313.45 + 481266.484 * T)), Lr = rad(Lp);
  const E = 1 - 0.002516 * T - 0.0000074 * T * T;
  let sl = 0, sr = 0, sb = 0;
  for (const [d, m, mp, f, l, r] of LON_TERMS) { const a = d * D + m * M + mp * Mp + f * F, e = Math.abs(m) === 1 ? E : Math.abs(m) === 2 ? E * E : 1; sl += l * e * Math.sin(a); sr += r * e * Math.cos(a); }
  for (const [d, m, mp, f, b] of LAT_TERMS) { const a = d * D + m * M + mp * Mp + f * F, e = Math.abs(m) === 1 ? E : 1; sb += b * e * Math.sin(a); }
  sl += 3958 * Math.sin(A1) + 1962 * Math.sin(Lr - F) + 318 * Math.sin(A2);
  sb += -2235 * Math.sin(Lr) + 382 * Math.sin(A3) + 175 * Math.sin(A1 - F) + 175 * Math.sin(A1 + F) + 127 * Math.sin(Lr - Mp) - 115 * Math.sin(Lr + Mp);
  const omega = 125.04452 - 1934.136261 * T;
  const lam = norm360(Lp + sl / 1e6 - 0.00478 * Math.sin(rad(omega))), bet = sb / 1e6, dist = 385000.56 + sr / 1000;
  const eps = 23.439291 - 0.0130042 * T + 0.00256 * Math.cos(rad(omega));
  // the Sun's apparent longitude (the low-precision series: 0.01 degrees)
  const n = jd - 2451545, g = rad(norm360(357.528 + 0.9856003 * n)), ls = norm360(280.460 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g));
  return { jd, lam, bet, dist, eps, ls };
}
// Pure. dateTime as for position(). {altitude, azimuth (deg from true north, clockwise), direction (model frame), phase (illuminated fraction),
// age (deg, elongation east of the sun: 0 new, 180 full), waxing, isUp, distanceKm, phaseAngle (deg)}
function moonPosition(dateTime, siteOverride) {
  const s = { ...site, ...(siteOverride || {}) };
  if (siteOverride && siteOverride.trueNorth && siteOverride.northAzimuthDeg == null) s.northAzimuthDeg = deg(Math.atan2(siteOverride.trueNorth[0], siteOverride.trueNorth[1]));
  const u = utcOf(dateTime, s), q = lunar(u), la = rad(s.latitude);
  const lam = rad(q.lam), bet = rad(q.bet), eps = rad(q.eps);
  const ra = Math.atan2(Math.sin(lam) * Math.cos(eps) - Math.tan(bet) * Math.sin(eps), Math.cos(lam)), de = Math.asin(Math.sin(bet) * Math.cos(eps) + Math.cos(bet) * Math.sin(eps) * Math.sin(lam));
  const lst = rad(norm360(280.46061837 + 360.98564736629 * (q.jd - 2451545) + s.longitude));
  const m = [q.dist * Math.cos(de) * Math.cos(ra), q.dist * Math.cos(de) * Math.sin(ra), q.dist * Math.sin(de)];
  const up = [Math.cos(la) * Math.cos(lst), Math.cos(la) * Math.sin(lst), Math.sin(la)], east = [-Math.sin(lst), Math.cos(lst), 0], north = [-Math.sin(la) * Math.cos(lst), -Math.sin(la) * Math.sin(lst), Math.cos(la)];
  const t = [m[0] - EARTH_KM * up[0], m[1] - EARTH_KM * up[1], m[2] - EARTH_KM * up[2]], len = Math.hypot(t[0], t[1], t[2]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const alt = deg(Math.asin(dot(t, up) / len)), az = norm360(deg(Math.atan2(dot(t, east), dot(t, north))));
  const psi = Math.acos(Math.cos(bet) * Math.cos(lam - rad(q.ls))), inc = Math.atan2(AU_KM * Math.sin(psi), q.dist - AU_KM * Math.cos(psi));
  const age = norm360(q.lam - q.ls);
  return { altitude: alt, azimuth: az, direction: toDir(az, alt, s), phase: (1 + Math.cos(inc)) / 2, phaseAngle: deg(inc), age, waxing: age < 180, isUp: alt > -0.833, distanceKm: len };
}
const PHASES = ['new moon', 'waxing crescent', 'first quarter', 'waxing gibbous', 'full moon', 'waning gibbous', 'last quarter', 'waning crescent'];
const phaseKey = age => PHASES[Math.floor(norm360(age + 22.5) / 45) % 8];
// moonrise and moonset (local decimal hours) of a local date: the first of each, null when the Moon does not rise or set that day
const mtCache = new Map();
function moonTimes(dateStr, s = site) {
  const key = [dateStr, s.latitude, s.longitude, s.timezone].join('|');
  if (mtCache.has(key)) return mtCache.get(key);
  const [y, mo, d] = parseDate(dateStr), dayStart = Date.UTC(y, mo - 1, d), res = { rise: null, set: null };
  const toLocal = u => (u + tzOffsetMin(u, s.timezone) * 60000 - dayStart) / 3600000;
  const alt = u => moonPosition(u, s).altitude + 0.833;
  const t0 = localToUtc(dateStr, 0, s.timezone), step = 600000;   // ten minutes, the crossing refined by interpolation
  let prev = alt(t0);
  for (let u = t0 + step; u <= t0 + 24 * 3600000 + 1; u += step) {
    const a = alt(u);
    if (prev < 0 && a >= 0 && res.rise == null) res.rise = toLocal(u - step + step * (-prev) / (a - prev));
    if (prev >= 0 && a < 0 && res.set == null) res.set = toLocal(u - step + step * prev / (prev - a));
    prev = a;
  }
  if (mtCache.size > 40) mtCache.clear();
  mtCache.set(key, res); return res;
}
let moonNow = null, moonPathGroup = null, moonMarker = null, moonPathOn = false;
function updateMoon() {
  if (!date) return;
  const p = moonPosition({ date, time }), sd = position({ date, time }).direction, md = p.direction;
  const lit = sd.clone().addScaledVector(md, -sd.dot(md)); if (lit.lengthSq() < 1e-8) lit.set(0, 0, 1).addScaledVector(md, -md.z); lit.normalize();
  moonNow = { ...p, litDir: lit, sunDir: sd };
  if (app.setMoon) app.setMoon({ dir: md, litDir: lit, altitude: p.altitude, phase: p.phase, phaseAngle: p.phaseAngle });
  if (moonMarker) { moonMarker.visible = moonPathOn && p.altitude > 0; moonMarker.position.copy(app.HOUSE_CENTER).addScaledVector(md, PATH_R - 1); }
}
function moonGet() {
  const p = moonNow || moonPosition({ date, time }), mt = moonTimes(date), nm = phaseKey(p.age);
  return {
    date, time, altitude: +p.altitude.toFixed(2), azimuth: +p.azimuth.toFixed(2), isUp: p.altitude > -0.833, direction: p.direction.clone(),
    phase: +p.phase.toFixed(3), phaseName: nm, phaseLabel: t(nm), ageDeg: +p.age.toFixed(1), waxing: p.waxing, distanceKm: Math.round(p.distanceKm),
    rise: mt.rise, set: mt.set, riseStr: hoursStr(mt.rise), setStr: hoursStr(mt.set), site: { ...site },
  };
}
const moonLabels = () => ({ moon: t('Moon'), moonrise: t('moonrise'), moonset: t('moonset'), path: t('Moon path'), phases: Object.fromEntries(PHASES.map(k => [k, t(k)])) });
function buildMoonPath() {
  if (!moonPathGroup) return;
  moonPathGroup.clear();
  if (!date) return;
  const segs = []; let cur = null;
  const ticks = [];
  for (let h = 0; h <= 24 + 1e-6; h += 1 / 6) {
    const p = moonPosition({ date, time: Math.min(24, h) });
    if (p.altitude > -0.5) { (cur || (cur = [])).push(app.HOUSE_CENTER.clone().addScaledVector(p.direction, PATH_R - 1)); if (Math.abs(h - Math.round(h)) < 1e-6 && p.altitude > 0.5) ticks.push([Math.round(h), p]); }
    else if (cur) { segs.push(cur); cur = null; }
  }
  if (cur) segs.push(cur);
  for (const pts of segs) {
    if (pts.length < 2) continue;
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineDashedMaterial({ color: 0x9fc4ff, dashSize: 2.2, gapSize: 1.6, fog: false, transparent: true, opacity: 0.9 }));
    line.computeLineDistances(); moonPathGroup.add(line);
  }
  ticks.forEach(([h, p]) => {
    const c = app.HOUSE_CENTER.clone().addScaledVector(p.direction, PATH_R - 1);
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.5, 8, 6), new THREE.MeshBasicMaterial({ color: 0xbcd6ff, fog: false })); dot.position.copy(c); moonPathGroup.add(dot);
  });
  app.requestRender();
}
export function setMoonPathVisible(v) {
  moonPathOn = !!v; moonPathGroup.visible = moonPathOn; if (moonPathOn) buildMoonPath();
  if (moonMarker) moonMarker.visible = moonPathOn && !!moonNow && moonNow.altitude > 0;
  app.requestRender(); app.emit('moonpath', { visible: moonPathOn });
}

// ---------- the compass rose ----------
function initCompass() {
  const box = document.getElementById('compass'); if (!box) return;
  box.innerHTML = `<svg viewBox="-50 -50 100 100" width="84" height="84"><circle r="46" fill="rgba(12,17,28,.78)" stroke="#2c3a52"/>
    <g id="cmpRot"><path d="M0,-40 L7,0 L0,6 L-7,0Z" fill="#ff6b5b"/><path d="M0,40 L7,0 L0,6 L-7,0Z" fill="#8b97ad"/>
    <text y="-27" x="0" text-anchor="middle" font-size="13" font-weight="700" fill="#fff" transform="translate(0,0)">${t('N')}</text>
    <circle id="cmpSun" r="5" cx="0" cy="-34" fill="#ffd54a" stroke="#7a5a00" display="none"/></g></svg>`;
  const rot = box.querySelector('#cmpRot'), sunDot = box.querySelector('#cmpSun');
  let last = '';
  const fwd = new THREE.Vector3();
  const upd = () => {
    app.camera.getWorldDirection(fwd);
    if (Math.hypot(fwd.x, fwd.y) < 0.35) { fwd.set(0, 1, 0).applyQuaternion(app.camera.quaternion); }   // looking steeply down: screen-up leads
    fwd.z = 0; if (fwd.lengthSq() < 1e-6) return; fwd.normalize();
    const n = site.trueNorth, ln = Math.hypot(n[0], n[1]) || 1, nx = n[0] / ln, ny = n[1] / ln;
    const right = { x: fwd.y, y: -fwd.x };
    const a = deg(Math.atan2(nx * right.x + ny * right.y, nx * fwd.x + ny * fwd.y));
    const g = get();
    const key = a.toFixed(1) + '|' + g.azimuth.toFixed(0) + g.isDay;
    if (key === last) return; last = key;
    rot.setAttribute('transform', `rotate(${a.toFixed(1)})`);
    sunDot.setAttribute('display', g.isDay ? 'inline' : 'none');
    sunDot.setAttribute('transform', `rotate(${g.azimuth.toFixed(1)}) translate(0,0)`);
  };
  app.on('render', upd); app.on('site', () => { last = ''; });
}

export function initSun() {
  pathGroup = new THREE.Group(); pathGroup.name = 'sunPath'; pathGroup.visible = false;
  marker = new THREE.Mesh(new THREE.SphereGeometry(2.2, 16, 12), new THREE.MeshBasicMaterial({ color: 0xfff1b0, fog: false }));
  marker.visible = false; pathGroup.add(marker);
  // the marker lives outside the cleared group contents
  app.scene.add(pathGroup);
  moonPathGroup = new THREE.Group(); moonPathGroup.name = 'moonPath'; moonPathGroup.visible = false;
  moonMarker = new THREE.Mesh(new THREE.SphereGeometry(1.6, 16, 12), new THREE.MeshBasicMaterial({ color: 0xcfe0ff, fog: false })); moonMarker.visible = false; moonPathGroup.add(moonMarker);
  const origClearM = moonPathGroup.clear.bind(moonPathGroup); moonPathGroup.clear = () => { origClearM(); moonPathGroup.add(moonMarker); return moonPathGroup; };
  app.scene.add(moonPathGroup);
  yearGroup = new THREE.Group(); yearGroup.name = 'sunYear'; yearGroup.visible = false;
  yearContent = new THREE.Group(); yearGroup.add(yearContent);
  yearMarker = makeYearMarker(); yearGroup.add(yearMarker);
  app.scene.add(yearGroup);
  const origClear = pathGroup.clear.bind(pathGroup);
  pathGroup.clear = () => { origClear(); pathGroup.add(marker); return pathGroup; };
  date = todayStr();
  const st = sunTimes(date); time = st.solarNoon ?? 12;
  const sun = { get, set, position, utcMs: (dateStr, hours) => localToUtc(dateStr, hours, site.timezone), setSite, sunTimes, playDay, isPlaying: () => !!playing, setPathVisible, setYearVisible, yearVisible: () => yearOn, get site() { return { ...site }; }, pathVisible: () => pathOn, hoursStr };
  app.sun = sun; app.setSite = setSite;
  // app.moon.get() {altitude, azimuth, phase 0..1 illuminated, phaseName, phaseLabel, rise, set, ...}; the path is toggled like the sun path
  app.moon = { get: moonGet, position: moonPosition, times: moonTimes, setPathVisible: setMoonPathVisible, isPathVisible: () => moonPathOn, pathVisible: () => moonPathOn, labels: moonLabels };
  initCompass();
  apply(true);
  // both arcs are on when the page opens; the checkboxes (built by ui.js after this) hear the events again once the page is up
  setPathVisible(true); setMoonPathVisible(true);
  // reset: both arcs on, the arcs of the year off (as the page opens)
  app.registerReset('time', () => { let c = false; if (!pathOn) { setPathVisible(true); c = true; } if (!moonPathOn) { setMoonPathVisible(true); c = true; } if (yearOn) { setYearVisible(false); c = true; } return c ? 'sun paths' : false; }, 'sun paths', () => [pathOn, moonPathOn, yearOn]);
  const again = () => { app.emit('sunyear', { visible: yearOn }); app.emit('sunpath', { visible: pathOn }); app.emit('moonpath', { visible: moonPathOn }); };
  app.on('interactive', again); app.on('ready', again);
}
// from the systems file, when it has a site object
export function siteFromSystems(sys) {
  if (!sys || !sys.site) return false;
  const s = sys.site, o = {};
  if (s.latitude != null) o.latitude = s.latitude; if (s.longitude != null) o.longitude = s.longitude; if (s.timezone) o.timezone = s.timezone;
  if (Array.isArray(s.trueNorth)) o.trueNorth = s.trueNorth; else if (s.northAzimuthDeg != null) o.northAzimuthDeg = s.northAzimuthDeg;
  o.name = s.name || 'site from the systems file';
  setSite(o); return true;
}
