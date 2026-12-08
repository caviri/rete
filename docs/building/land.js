// The land layer: terrain, kinds of land (covers and soils), trees and shrubs as individuals with their root space, growth and the foliage that follows the temperature.
// Data: fzk-haus-land-<version>.json (CONTRACT.md next to it), optional: without it the page keeps its flat ground and its procedural plants. Everything in it is DESIGNED and TYPICAL (synthetic: true).
// This module is plain data and arithmetic (no three.js): land-view.js draws the terrain, the covers and the roots, land-trees.js the plants, land-ui.js the Land section.
//   app.land = { ready, data, h(x, y), terrainZ, walkOff(x, y), covers(), coverAt(x, y), soilAt(x, y), soils(), trees(), plants(), plant(id), setYears(n), years(),
//                phenology(id?), phenologyDates(species, source?), groundColour(kind), set({ roots, soil, contours, covers }), get(), conflicts(), rev(), mode }
//   garden(): the data's `garden` section (2026-12-04: the fence, rocks, shrubs outside the plot, patches, the stone path, the terrace, the furniture, what hangs on the house, the flag and the
//   weathervane) as { ids: Set of the items' page ids, items, byId, of(kind), stones, near(x, y, r), label(item), ... }, or null when the file has none (facade.js, scenery.js, flag.js and weathervane.js then keep their own layout)
//   events: 'land' { what: 'years' | 'phenology' | 'mode' | 'ready' }
import { app } from './app.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const DOY0 = Date.UTC(2025, 0, 1), DAY = 86400000;

// the data's Spanish and German texts come double-encoded (UTF-8 read as Latin-1): decode them once on load
function fixText(s) {
  if (typeof s !== 'string' || !/[ÂÃ]/.test(s)) return s;
  try { const b = Uint8Array.from(s, c => c.charCodeAt(0)); if (b.some((v, i) => v > 255)) return s; return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return s; }
}
function fixDeep(o) {
  if (typeof o === 'string') return fixText(o);
  if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) if (typeof o[i] === 'string') o[i] = fixText(o[i]); else if (o[i] && typeof o[i] === 'object') fixDeep(o[i]); return o; }
  if (o && typeof o === 'object') for (const k of Object.keys(o)) { const v = o[k]; if (typeof v === 'string') o[k] = fixText(v); else if (v && typeof v === 'object' && k !== 'rows' && k !== 'lines' && k !== 'polygons' && k !== 'plan') fixDeep(v); }
  return o;
}

// ---------------------------------------------------------------- the terrain: h(x, y) from the recipe (reference/terrain-h.js of the data)
const cosw = (d, b) => (d <= 0 ? 1 : d >= b ? 0 : 0.5 * (1 + Math.cos(Math.PI * d / b)));
const sdrect = (x, y, r) => { const qx = Math.abs(x - (r[0] + r[2]) / 2) - (r[2] - r[0]) / 2, qy = Math.abs(y - (r[1] + r[3]) / 2) - (r[3] - r[1]) / 2; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0); };
function dpoly(x, y, P) {
  let best = 1e18, arc = 0, acc = 0;
  for (let k = 0; k < P.length - 1; k++) {
    const ax = P[k][0], ay = P[k][1], dx = P[k + 1][0] - ax, dy = P[k + 1][1] - ay, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0, d = Math.hypot(x - ax - t * dx, y - ay - t * dy);
    if (d < best) { best = d; arc = acc + t * Math.sqrt(L2); }
    acc += Math.sqrt(L2);
  }
  return [best, arc];
}
export function terrainH(R) {
  return function h(x, y) {
    const dp = sdrect(x, y, R.plot), tt = dp > 0 ? Math.min(1, dp / R.outerMask.rampM) : 0, wo = tt * tt * (3 - 2 * tt), wi = 1 - wo;
    let zin = R.plane.gx * (x - R.plane.x0) + R.plane.gy * (y - R.plane.y0), zout = 0;
    for (const q of R.terms) {
      let v;
      if (q.type === 'gauss') { const a = (q.rotDeg || 0) * Math.PI / 180, u = (x - q.c[0]) * Math.cos(a) + (y - q.c[1]) * Math.sin(a), w = -(x - q.c[0]) * Math.sin(a) + (y - q.c[1]) * Math.cos(a); v = q.a * Math.exp(-((u / q.s[0]) ** 2) - ((w / q.s[1]) ** 2)); }
      else if (q.type === 'ridge') { const d = dpoly(x, y, q.path)[0]; v = q.a * (q.profile === 'trap' ? cosw(d - q.w, q.edge) : Math.exp(-((d / q.w) ** 2))); }
      else v = q.a * cosw(sdrect(x, y, q.rect), q.blend);
      if (q.outer) zout += v; else zin += v;
    }
    let z = R.level + wi * zin + wo * zout;
    const r = Math.hypot(x - R.centre[0], y - R.centre[1]), F = R.fade;
    if (r >= F.r1) return F.level;
    if (r > F.r0) z = F.level + cosw(r - F.r0, F.r1 - F.r0) * (z - F.level);
    for (const p of R.pads) {
      let w, s = 0;
      if (p.type === 'rect') w = cosw(sdrect(x, y, p.rect), p.blend);
      else if (p.type === 'disc') w = cosw(Math.hypot(x - p.c[0], y - p.c[1]) - p.r, p.blend);
      else { const [d, a] = dpoly(x, y, p.path); w = cosw(d - p.half, p.blend); s = a; }
      if (w > 0) z += w * ((p.level !== undefined ? p.level : p.levelAlong.z0 + p.levelAlong.perM * s) - z);
    }
    return z;
  };
}

// ---------------------------------------------------------------- colours
const rgb = h => { h = h.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
export function mixHex(a, b, t) { t = cl(t, 0, 1); const A = rgb(a), B = rgb(b); return '#' + [0, 1, 2].map(i => Math.max(0, Math.min(255, Math.round(A[i] + (B[i] - A[i]) * t))).toString(16).padStart(2, '0')).join(''); }

// ---------------------------------------------------------------- phenology (reference/phenology.py of the data, in the same steps)
const daylength = (doy, lat) => { const dec = 23.44 * Math.PI / 180 * Math.sin(2 * Math.PI * (284 + doy) / 365), x = cl(-Math.tan(lat * Math.PI / 180) * Math.tan(dec), -1, 1); return 24 / Math.PI * Math.acos(x); };
export function runPhenology(P, C, tmean, tmin, tmax, wind, precip) {
  const col = P.colours, evergreen = P.leaf === 'evergreen', F = P.Fstar_degCday, Fexp = P.expansion_degCday;
  const c1 = P.yellowing_coldDegCday, c2 = P.peak_coldDegCday, c3 = P.brown_coldDegCday, c4 = P.bare_coldDegCday, keep = P.retainedLeafFraction || 0;
  const Ts = P.lightTransmission_full, Tw = P.lightTransmission_bare, rs = P.radioDbPerM_full, rw = P.radioDbPerM_bare;
  let gdd = 0, cold = 0, dmg = 0, dmgDay = -99; const hot = [], out = [];
  for (let i = 0; i < tmean.length; i++) {
    const doy = 1 + i, t = tmean[i];
    gdd += Math.max(0, t - C.baseTemperatureC);
    const spring = evergreen || gdd < F ? 0 : Math.min(1, (gdd - F) / Fexp);
    if (doy < C.lateFrostUntilDayOfYear && spring > 0 && tmin[i] < C.lateFrostC) { const d = P.lateFrostSensitivity * Math.min(1, (C.lateFrostC - tmin[i]) / 3 + 0.3); if (d > dmg) { dmg = d; dmgDay = i; } }
    const frost = i - dmgDay < 21 ? Math.max(0, dmg * (1 - (i - dmgDay) / 21)) : 0;
    hot.push(tmax && tmax[i] > 30 ? 1 : 0);
    const dry = !precip ? 0.6 : (i >= 21 ? (precip.slice(i - 21, i).reduce((a, b) => a + b, 0) < 25 ? 1 : 0.3) : 1);
    const stress = doy > 150 && doy < 270 ? Math.min(1, hot.slice(-14).reduce((a, b) => a + b, 0) / 6) * dry * P.heatStressSensitivity : 0;
    if (doy > 172 && daylength(doy, C.latitude) < P.photoperiodGate_hours) {
      let add = Math.max(0, P.coldBase_degC - t);
      if (tmin[i] < 0) add += C.frostNightExtraColdSum;
      if (wind && wind[i] >= C.windStripMeanMS && cold > c2) add += C.windDayExtraColdSum;
      cold += add;
    }
    if (evergreen) {
      const flush = gdd < F ? 0 : Math.max(0, 1 - (gdd - F) / Fexp);
      let c = mixHex(col.summer, col.winter, doy < 100 || doy > 300 ? 1 : 0); c = mixHex(c, col.flush, flush * 0.8);
      out.push({ stage: 'evergreen', leaf: 1, colour: c, light: Ts, radioDbPerM: rs, gdd, cold, stress, frostDamage: frost }); continue;
    }
    let leaf = spring, c, stage;
    if (doy > 172 && cold >= c1) {
      leaf = cold <= c2 ? 1 : Math.max(keep, 1 - (1 - keep) * Math.min(1, (cold - c2) / Math.max(1, c4 - c2)));
      leaf = leaf < 1 ? Math.min(spring, leaf) : spring;
      if (cold < (c1 + c2) / 2) c = mixHex(col.summer, col.yellowing, (cold - c1) / ((c2 - c1) / 2));
      else if (cold < c2) c = mixHex(col.yellowing, col.peak, (cold - (c1 + c2) / 2) / ((c2 - c1) / 2));
      else if (cold < c3) c = mixHex(col.peak, col.brown, (cold - c2) / (c3 - c2));
      else c = mixHex(col.brown, col.bare, (cold - c3) / Math.max(1, c4 - c3));
      stage = cold < c2 ? 'yellowing' : cold < (c2 + c3) / 2 ? 'peak-colour' : cold < c4 ? 'falling' : 'bare';
    } else {
      c = mixHex(col.flush, col.summer, spring);
      stage = gdd < F ? 'dormant' : spring < 0.25 ? 'budburst' : spring < 0.95 ? 'expanding' : 'full-leaf';
      if (gdd < F) c = col.bare;
    }
    leaf = leaf * (1 - frost) * (1 - 0.25 * stress);
    if (stress > 0.2 && (stage === 'full-leaf' || stage === 'expanding')) c = mixHex(c, '#a89a4c', stress * 0.6);
    out.push({ stage, leaf, colour: c, light: Tw + (Ts - Tw) * leaf, radioDbPerM: rw + (rs - rw) * leaf, gdd, cold, stress, frostDamage: frost });
  }
  return out;
}
export function runGround(G, tmean, tmin, tmax, precip) {
  let g = 0.15, b = 0, gdd = 0; const out = [];
  for (let i = 0; i < tmean.length; i++) {
    const t = tmean[i]; gdd += Math.max(0, t - G.baseT);
    if (t > G.baseT) g += G.greenRise * (1 - g) * Math.min(1, (t - G.baseT) / (G.optT - G.baseT)); else if (t < 2) g -= G.coldFall;
    if (tmin[i] < G.hardFrostT) g -= G.frostFall;
    const dry = !precip ? 0.5 : (i >= 14 && precip.slice(Math.max(0, i - 14), i).reduce((a, c) => a + c, 0) < 10 ? 1 : 0.25);
    if (tmax && tmax[i] > G.heatT) b = Math.min(1, b + G.heatFall * 2 * dry); else b = Math.max(0, b - (precip && precip[i] > 1 ? 0.1 : 0.015));
    g = cl(g, 0.05, 1);
    const r = { green: g, brown: b, colour: mixHex(mixHex(G.colours.dormant, G.colours.green, g), G.colours.drought, b * 0.85), gdd };
    const fl = G.flowering; if (fl && gdd >= fl.gdd[0] && gdd <= fl.gdd[1]) r.flower = fl.colour;
    out.push(r);
  }
  return out;
}
// the first day of a stage, as a { m, d, doy, date } of the typical frame (day 1 = 1 January)
const dayInfo = i => { const dt = new Date(DOY0 + i * DAY); return { doy: i + 1, md: dt.toISOString().slice(5, 10) }; };
export function stageDates(run) {
  const f = s => { const i = run.findIndex(r => r.stage === s); return i < 0 ? null : dayInfo(i); };
  const pk = run.findIndex(r => r.stage === 'peak-colour'), bare = pk < 0 ? -1 : run.findIndex((r, i) => i > pk && r.stage === 'bare');
  return { budburst: f('budburst'), fullLeaf: f('full-leaf'), peakColour: pk < 0 ? null : dayInfo(pk), bare: bare < 0 ? null : dayInfo(bare) };
}

// ---------------------------------------------------------------- growth (Chapman-Richards)
const chap = (a, Inf, k, p) => Inf * Math.pow(1 - Math.exp(-k * Math.max(0, a)), p);

// ---------------------------------------------------------------- point in convex polygon
const inPoly = (x, y, P) => { let s = 0; for (let i = 0, n = P.length; i < n; i++) { const a = P[i], b = P[(i + 1) % n], c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]); if (c !== 0) { if (s !== 0 && (c > 0) !== (s > 0)) return false; s = c; } } return true; };

export function initLand(J) {
  if (!J || !J.terrain || !J.terrain.recipe) return null;
  fixDeep(J);
  const R = J.terrain.recipe, h0 = terrainH(R), terrainZ = (J.site && J.site.terrainZ) ?? R.level;
  // PAGE-SIDE CORRECTION of the data's flat zone: the data holds the ground at the pad level 1.5 m around the house, but the stone path, the deck, the pots, the bench, the rain barrel and the lamps reach 2 to 3 m out.
  // Here the pad level is held out to 3.5 m from the footprint (the data's house rect is footprint + 1.5 m: grown by 2 m) and blended to the relief with a cosine over 3 m. The data should take this over (apron 3.5 m).
  const hr = (J.terrain.flatThings.find(q => q.id === 'house') || {}).rect || [-1.5, -1.5, 13.5, 11.5], FLAT = [hr[0] - 2, hr[1] - 2, hr[2] + 2, hr[3] + 2], FLAT_BLEND = 3;
  const h = (x, y) => { const z = h0(x, y), w = cosw(sdrect(x, y, FLAT), FLAT_BLEND); return w > 0 ? z + w * (terrainZ - z) : z; };
  const lang = () => ((app.lang && app.lang()) || document.documentElement.lang || 'en').slice(0, 2);
  const S = { years: 0, roots: false, soil: false, contours: false, covers: true, mode: 'normal' };
  let revN = 0;
  const bump = what => { revN++; try { app.emit('land', { what, rev: revN }); } catch { /* no listeners */ } };
  const pick = o => { if (!o) return ''; const l = lang(); return o[l] || o.en || ''; };

  // ---- covers and soils: boxes, for the point queries
  const prep = list => { for (const u of list) { u._boxes = u.polygons.map(P => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const q of P) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); } return [x0, y0, x1, y1]; }); } };
  prep(J.covers); prep(J.soils);
  const at = (list, x, y) => { for (const u of list) { for (let i = 0; i < u.polygons.length; i++) { const b = u._boxes[i]; if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && inPoly(x, y, u.polygons[i])) return u; } } return null; };
  const coverById = Object.fromEntries(J.covers.map(c => [c.id, c])), soilById = Object.fromEntries(J.soils.map(c => [c.id, c]));

  // ---- the plants and their growth
  const gr = J.growth.species, ph = J.phenology, C = ph.constants;
  const zones = Object.fromEntries(J.rootZones.map(z => [z.plant, z]));
  const plants = [...J.trees, ...J.shrubs].map(p => {
    const g = gr[p.species], sp = J.species[p.species] || {}, si = p.siteIndex ?? 1;
    const H = a => si * chap(a, g.height.Hinf, g.height.k, g.height.p), D = a => chap(a, g.dbh.Dinf, g.dbh.k, g.dbh.p);
    const CW = a => (p.crownFactor ?? 1) * (g.crownWidth.cw0 + g.crownWidth.cw1 * D(a));
    return { ...p, sp, g, H, D, CW, zone: zones[p.id], mat: p.mature, evergreen: ph.species[p.species] && ph.species[p.species].leaf === 'evergreen' };
  });
  const byId = Object.fromEntries(plants.map(p => [p.id, p]));
  // mature fraction 0..1 at the plant's age + n years: by the DBH between now and its mature DBH
  const frac = (p, n) => { const d0 = p.D(p.ageYears), d1 = p.mat ? p.mat.dbhCm : d0, d = p.D(p.ageYears + n); return d1 > d0 ? cl((d - d0) / (d1 - d0), 0, 1) : 1; };
  function stateOf(p, n = S.years) {
    const a = p.ageYears + n, h0 = p.H(p.ageYears), cw0 = p.CW(p.ageYears), H = p.heightM * p.H(a) / h0, CWv = p.CW(a), dbh = p.D(a) * (p.dbhCm / p.D(p.ageYears));
    const kh = H / p.heightM, kc = CWv / cw0;   // vertical and horizontal factors against the picture of today
    const z = p.zone, now = z.now, mat = z.mature, t = frac(p, n);
    const crownR = p.crownRadiusM * kc, tr = Math.max(0.05, dbh / 100);
    const rb = Math.min(15, p.g.lateralFactor * crownR), depth = lerp(now.depthM, mat.depthM, t);
    const needed = 0.6 * Math.PI * crownR * crownR;
    const avail = lerp(now.availableVolumeM3, mat.availableVolumeM3, t);
    const root = { plateRadiusM: 6 * tr, plateDepthM: now.plateDepthM, rpaRadiusM: Math.min(15, 12 * tr), rpaDinRadiusM: crownR + 1.5, bodyRadiusM: rb, bodyBottomRadiusM: 0.35 * rb, depthM: depth, availableM3: avail, neededM3: needed, sufficiency: avail / needed, bodyM3: lerp(now.bodyVolumeM3, mat.bodyVolumeM3, t), bodyScale: rb / now.radiusM };
    return { id: p.id, kind: p.kind, species: p.species, names: p.sp.names, scientific: p.sp.scientific, x: p.x, y: p.y, z: p.z, years: n, ageYears: a, heightM: H, dbhCm: dbh, crownRadiusM: crownR, crownBaseM: p.crownBaseM + (p.g.crownBaseRiseMPerYear || 0) * n, kh, kc, soil: p.soil, cover: p.cover, page: p.page, root, matureFraction: t, evergreen: p.evergreen, siteIndex: p.siteIndex };
  }
  const conflictsAt = n => {
    const out = [];
    for (const c of J.conflicts) {
      const p = byId[c.tree]; if (!p) continue; const s = stateOf(p, n), t = s.matureFraction, mate = c.overlapMatureM != null, ov = mate ? lerp(c.overlapM, c.overlapMatureM, t) : c.overlapM;
      let active = true;
      if (c.kind === 'root-zone-run-at-maturity') active = ov >= 1; else if (c.kind === 'crown-overhangs-roof') active = s.crownRadiusM > c.distanceM - 0.0 + 0 && true; else if (c.atMature === false) active = true; else if (c.kind === 'foundation-near' || c.kind === 'pool-shell-near') active = t >= 0.5;
      if (c.kind === 'crown-overhangs-roof') active = s.crownRadiusM > c.distanceM - c.overlapM; // overlapM is the overhang at maturity
      out.push({ ...c, active, overlapNowM: ov, atMatureOnly: c.kind === 'root-zone-run-at-maturity' || c.atMature === true || c.kind === 'foundation-near' || c.kind === 'pool-shell-near' });
    }
    return out;
  };

  // ---- the weather series and the phenology on it
  const wx = () => app.weather;
  const dateOf = () => { try { const d = app.sun.get().date; const dt = Date.UTC(2025, +d.slice(5, 7) - 1, +d.slice(8, 10)); return { date: d, idx: Math.min(364, Math.round((dt - DOY0) / DAY)) }; } catch { return { date: '2026-06-21', idx: 171 }; } };
  let cache = { key: '', runs: {}, ground: {}, series: null };
  function seriesNow() {
    const W = wx(); if (!W || !W.active || !W.active()) return null;
    const src = W.source(), dT = (W.scenario && W.scenario().dT) || 0, key = src + '|' + dT;
    if (cache.key === key && cache.series) return cache.series;
    const tm = [], tn = [], tx = [], wd = [], pr = []; let hasP = true;
    for (let i = 0; i < 365; i++) { const dt = new Date(DOY0 + i * DAY).toISOString().slice(0, 10), d = W.daily(dt, src); if (!d) return null; tm.push(d.tmean + dT); tn.push(d.tmin + dT); tx.push(d.tmax + dT); wd.push(d.wind ?? 0); if (d.precip == null) hasP = false; pr.push(d.precip ?? 0); }
    cache = { key, runs: {}, ground: {}, series: { source: src, dT, tmean: tm, tmin: tn, tmax: tx, wind: wd, precip: hasP ? pr : null } };
    return cache.series;
  }
  const runOf = sp => { const s = seriesNow(); if (!s || !ph.species[sp]) return null; return cache.runs[sp] || (cache.runs[sp] = runPhenology(ph.species[sp], C, s.tmean, s.tmin, s.tmax, s.wind, s.precip)); };
  const groundRun = k => { const s = seriesNow(); if (!s || !ph.ground[k]) return null; return cache.ground[k] || (cache.ground[k] = runGround(ph.ground[k], s.tmean, s.tmin, s.tmax, s.precip)); };
  // the fallback: only when no weather is active, a calendar of the four days per species (the typical year's)
  function calendarDay(sp, doy) {
    const P = ph.species[sp]; if (!P) return null; const col = P.colours;
    if (P.leaf === 'evergreen') return { stage: 'evergreen', leaf: 1, colour: mixHex(col.summer, col.winter, doy < 100 || doy > 300 ? 1 : 0), light: P.lightTransmission_full, radioDbPerM: P.radioDbPerM_full };
    const c = ph.fallbackCalendar.dayOfYear[sp]; if (!c) return null;
    let leaf, colour, stage; const keep = P.retainedLeafFraction || 0;
    if (doy < c.budburst) { leaf = 0; colour = col.bare; stage = 'dormant'; }
    else if (doy < c.fullLeaf) { const k = (doy - c.budburst) / (c.fullLeaf - c.budburst); leaf = k; colour = mixHex(col.flush, col.summer, k); stage = k < 0.25 ? 'budburst' : 'expanding'; }
    else if (doy < c.peakColour - 28) { leaf = 1; colour = col.summer; stage = 'full-leaf'; }
    else if (doy < c.peakColour) { const k = (doy - (c.peakColour - 28)) / 28; leaf = 1; colour = mixHex(col.summer, k < 0.5 ? col.yellowing : col.peak, k < 0.5 ? k * 2 : 1); stage = 'yellowing'; if (k >= 0.5) colour = mixHex(col.yellowing, col.peak, (k - 0.5) * 2); }
    else if (doy < c.bare) { const k = (doy - c.peakColour) / (c.bare - c.peakColour); leaf = 1 - (1 - keep) * k; colour = k < 0.5 ? mixHex(col.peak, col.brown, k * 2) : mixHex(col.brown, col.bare, (k - 0.5) * 2); stage = k < 0.5 ? 'peak-colour' : 'falling'; }
    else { leaf = keep; colour = col.bare; stage = 'bare'; }
    return { stage, leaf, colour, light: P.lightTransmission_bare + (P.lightTransmission_full - P.lightTransmission_bare) * leaf, radioDbPerM: P.radioDbPerM_bare + (P.radioDbPerM_full - P.radioDbPerM_bare) * leaf };
  }
  function phenologyOf(sp) {
    const P = ph.species[sp]; if (!P) return null; const { idx } = dateOf(), run = runOf(sp);
    const r = run ? run[idx] : calendarDay(sp, idx + 1); if (!r) return null;
    const dates = run ? stageDates(run) : (() => { const c = ph.fallbackCalendar.dayOfYear[sp]; const f = d => (d == null ? null : dayInfo(d - 1)); return c ? { budburst: f(c.budburst), fullLeaf: f(c.fullLeaf), peakColour: f(c.peakColour), bare: f(c.bare) } : {}; })();
    return { species: sp, source: run ? seriesNow().source : 'calendar', ...r, dates, evergreen: P.leaf === 'evergreen', dayIndex: idx };
  }
  function groundColour(kind) { const run = groundRun(kind), { idx } = dateOf(); if (run) return { ...run[idx], source: seriesNow().source }; const G = ph.ground[kind]; return G ? { colour: G.colours.green, green: 1, brown: 0, source: 'none' } : null; }
  // a species' four days of a source, for the checks and the Land section (the run of that source, whatever is active)
  function phenologyDates(sp, src) {
    const W = wx(); if (!W || !ph.species[sp]) return null; src = src || W.source(); const tm = [], tn = [], tx = [], wd = [], pr = []; let hasP = true;
    for (let i = 0; i < 365; i++) { const dt = new Date(DOY0 + i * DAY).toISOString().slice(0, 10), d = W.daily(dt, src); if (!d) return null; tm.push(d.tmean); tn.push(d.tmin); tx.push(d.tmax); wd.push(d.wind ?? 0); if (d.precip == null) hasP = false; pr.push(d.precip ?? 0); }
    return stageDates(runPhenology(ph.species[sp], C, tm, tn, tx, wd, hasP ? pr : null));
  }

  // ---- walker: the offset of the ground against the level of the house (flat pads: 0)
  const walkOff = (x, y) => h(x, y) - terrainZ;

  const api = {
    ready: true, data: J, h, h0, flatRect: FLAT, terrainZ, walkOff, synthetic: !!J.synthetic, plot: J.site.plot,
    covers: () => J.covers.map(c => ({ id: c.id, label: pick(c.labels), colour: c.colour, pattern: c.pattern, areaM2: c.areaM2, areaInPlotM2: c.areaInPlotM2 })),
    coverAt: (x, y) => { const c = at(J.covers, x, y); return c ? { id: c.id, label: pick(c.labels), colour: c.colour, pattern: c.pattern, areaM2: c.areaM2 } : null; },
    soilAt: (x, y) => { const s = at(J.soils, x, y); return s ? { id: s.id, label: pick(s.labels), colour: s.colour, areaM2: s.areaM2, rootableDepthM: s.rootableDepthM, horizons: s.horizons } : null; },
    soils: () => J.soils.map(s => ({ id: s.id, label: pick(s.labels), colour: s.colour, areaInPlotM2: s.areaInPlotM2, rootableDepthM: s.rootableDepthM })),
    label: (x, y) => { const c = api.coverAt(x, y), s = api.soilAt(x, y), a = c ? c.areaM2 : 0; return c ? `${cap(c.label)}${s ? ' · ' + s.label.replace(/ \(.*$/, '') : ''} · ${Math.round(a)} m²` : ''; },
    plants: () => plants.map(p => stateOf(p)), trees: () => plants.filter(p => p.kind === 'tree').map(p => stateOf(p)), plant: id => (byId[id] ? stateOf(byId[id]) : null),
    plantRaw: id => byId[id], stateOf: (id, n) => stateOf(byId[id], n),
    years: () => S.years, setYears(n) { n = cl(Math.round(+n || 0), 0, 60); if (n === S.years) return n; S.years = n; bump('years'); return n; },
    phenology: id => { const { date } = dateOf(); if (id) return phenologyOf(id); const o = {}; for (const sp of new Set(plants.map(p => p.species))) o[sp] = phenologyOf(sp); return { date, source: seriesNow() ? seriesNow().source : 'calendar', species: o }; },
    phenologyDates, groundColour, speciesName: sp => { const s = J.species[sp]; return s ? pick(s.names) : sp; }, stageLabel: st => pick(ph.stageLabels[st]) || st,
    conflicts: n => conflictsAt(n == null ? S.years : n), rootZone: id => zones[id] || zones[String(id).replace(/^rootzone-/, '')],
    set(o = {}) { let ch = false; for (const k of ['roots', 'soil', 'contours', 'covers']) if (k in o && !!o[k] !== S[k]) { S[k] = !!o[k]; ch = true; } if (ch) { S.mode = S.soil ? 'soil' : S.covers ? 'normal' : 'plain'; bump('mode'); } return api.get(); },
    get: () => ({ roots: S.roots, soil: S.soil, contours: S.contours, covers: S.covers, years: S.years, mode: S.mode }),
    selected: () => S.selected || null, selectPlant(id) { S.selected = id || null; bump('select'); return S.selected; },
    rev: () => revN, bump, lang, pick, T: key => J.i18n && J.i18n.stages && J.i18n.stages[key] ? pick(J.i18n.stages[key]) : key,
  };
  const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
  // ---- the garden section: what is drawn on the plot and its edge besides the plants
  const GD = (() => {
    const g = J.garden; if (!g || !Array.isArray(g.items)) return null;
    const items = g.items, byId = Object.fromEntries(items.map(i => [i.id, i]));
    const GDi = { ...g, ids: new Set(items.map(i => i.id)), items, byId, of: kind => items.filter(i => i.kind === kind), stones: items.filter(i => i.kind === 'stone').map(i => ({ id: i.id, x: i.x, y: i.y, ...i.stone })),
      label: i => (i ? pick(i.labels) : ''), kindList: () => [...new Set(items.map(i => i.kind))] };
    return GDi;
  })();
  api.garden = () => GD;
  app.land = api;
  app.registerReset && app.registerReset('view', () => { const ch = S.years !== 0 || S.roots || S.soil || S.contours; if (S.years !== 0) { S.years = 0; bump('years'); } if (S.roots || S.soil || S.contours) { S.roots = S.soil = S.contours = false; S.mode = 'normal'; bump('mode'); } return ch ? 'land' : false; }, 'land', () => ({ years: S.years, roots: S.roots, soil: S.soil, contours: S.contours }));
  // the phenology follows the date and the weather: recomputed on those events only
  let lastKey = '';
  const ping = () => { const k = (seriesNow() ? cache.key : 'cal') + '|' + dateOf().idx; if (k !== lastKey) { lastKey = k; bump('phenology'); } };
  app.on('time', ping); app.on('weather', ping); app.on('ready', ping);
  return api;
}
