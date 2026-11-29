// The energy side of the house: solar panels on the roof, an inverter, a battery, a meter and a tariff, modelled from the data
// (`energy` in the systems file) with no network: a simple model on typical climate figures, not a yield forecast or a quote.
//
// Method (all of it is a modelling choice, said here so a reader can check it):
//   Sun            app.sun.position(): NOAA solar position at the site, 15 minute steps (96 a day), the direction in the model frame.
//   Sky            Haurwitz clear-sky global on the horizontal, GHI_c = 1098 cos z exp(-0.057 / cos z). The curve of a day is scaled by one factor so
//                  that its daily sum equals the month's ghiKwhM2Day of `energy.climate` (the monthly mean of Karlsruhe): the monthly horizontal
//                  irradiation matches the data by construction. The scaled GHI is split into beam and diffuse with the Erbs correlation of the
//                  step's clearness index.
//   Plane          G_poa = DNI cos(theta) (1 - shade) + DHI (1 + cos tilt) / 2 + albedo GHI (1 - cos tilt) / 2: isotropic sky, albedo 0.2, theta is the angle
//                  between the sun and the roof plane's normal (in the model frame, so the 50 degrees the house is turned from true north is in it).
//   Shading        the beam only. 3 bypass-diode groups per module, 2 points in each (6 points a module); a point is shaded when the ray to the sun hits a
//                  tree crown (an ellipsoid, the same one scenery.js uses; the instances of the scenery are read from the scene) or, for the module's centre,
//                  the walls and slabs of the house (a ray against the same targets the thermal model uses). The house never shades this roof plane except with
//                  the sun behind it (the array is on the south-east slope, nothing is above it); the check confirms it. Diffuse light is not shaded.
//   String         the 8 modules of a string are in series, one MPPT input each. Ideal bypass diodes: with the groups' irradiances sorted, the string
//                  works at the current of its k-th best group and the k best groups give P = k (Wp / 3) G_(k) / 1000; the others are bypassed. The best k wins.
//   DC power       P = that x (1 + gamma (T_cell - 25)) x (1 - losses); T_cell = T_amb + (NOCT - 20) / 800 G; losses 8 %, gamma -0.34 %/K (from the data).
//                  T_amb: the month's mean from the data with the typical-day swing of the thermal model (a cosine, warmest at 15:00).
//   Inverter       P_ac = min(P_dc eta(P_dc / P_ac,rated), P_ac,rated) with the efficiency curve of the data (clipping above 8 kW AC), DC input limit 12 kW.
//   Consumption    the hourly profiles of `energy.loads`: share of the day x annualKwh / 365 x monthly factor, weekday or weekend. Lighting follows the
//                  darkness rule of the data, normalised so a year adds up to annualKwh. The heat pump follows a heat demand (the thermal model's rooms for
//                  the day when a thermal run exists, else the degree-day line of the data, Q = design load x (15 - T) / (15 + 12)) and a COP of
//                  0.4 x Carnot at 35 C; hot water, ventilation, always-on devices, cooling and the inverter's standby use their profiles. The state of the page
//                  counts: a power cut or a blown service fuse takes the whole house and the PV out (grid-tied, no backup), a device or a breaker that is off
//                  takes its group's share away, the inverter off or its breaker off disconnects the PV and the battery.
//   Battery        charge from surplus, discharge to cover a deficit, power and usable-capacity limits, minimum state of charge, a round trip of 0.92
//                  (the square root each way), 2 % self-discharge a month; export when full, limited to 8 kW (the rest is curtailed). A day is run until the battery
//                  closes it (start of the day = end of the day). A "capacity multiplier" scales the capacity and the power limits together (same C-rate).
//   Money          import x price (flat, or two bands) - export x price + the standing charge pro rata.
//   Year           one representative day a month (Klein's mean days) x the days of the month, weekday/weekend mixed 5:2, the heat demand by the degree-day
//                  line. That is 12 days and it takes well under a second; a full 365-day run would add weather noise the data does not have.
// Everything here is an assumption (see `energy.assumptions`); the climate is typical, not weather data.
import * as THREE from 'three';
import { app } from './app.js';
import { typicalFor } from './thermal.js';

const rad = d => d * Math.PI / 180, clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const NS = 96, DT = 0.25;                        // steps a day, hours a step
const MEAN_DAYS = [17, 16, 16, 15, 15, 11, 17, 16, 15, 15, 14, 10];   // Klein's recommended mean day of each month
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const pad = n => String(n).padStart(2, '0');
const monthDate = m => `2026-${pad(m + 1)}-${pad(MEAN_DAYS[m])}`;
const monthOf = date => clamp(+String(date).slice(5, 7) - 1, 0, 11);
const isWeekend = date => { const d = new Date(date + 'T12:00:00Z').getUTCDay(); return d === 0 || d === 6; };
const dayOfYear = date => { const [y, m, d] = String(date).split('-').map(Number); return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 86400000); };
const GROUPS = ['household', 'lighting', 'always-on', 'ventilation', 'inverter-standby', 'cooling', 'hot-water-heat-pump'];

export function initEnergy(svc) {
  const data = svc.data, E = data.energy;
  if (!E) throw new Error('The systems file has no `energy` section.');
  const A = E.pv.arrays[0], INV = E.inverter, BAT = E.battery, MOD = E.pv.module, MODEL = E.pv.model, LOADS = E.loads, TAR = E.tariff;
  const mods = A.modules.map((m, i) => ({ i, id: m.id, string: m.string, wp: m.wp, corners: m.corners.map(c => new THREE.Vector3(...c)), p: new THREE.Vector3(...m.p) }));
  const strings = E.pv.strings.map(s => ({ id: s.id, ids: s.moduleIds, idx: s.moduleIds.map(id => mods.findIndex(m => m.id === id)), peakW: s.peakW }));
  const N = new THREE.Vector3(...A.normal).normalize();
  const tiltCos = N.z, albedo = MODEL.albedo ?? 0.2, losses = MODEL.systemLosses ?? 0.08, gamma = MOD.tempCoeffPmaxPerK ?? -0.0034, noct = MOD.noctC ?? 44;
  const effPts = (INV.efficiency && INV.efficiency.points) || MODEL.inverterEfficiency.points;
  const eta = x => {   // inverter efficiency at a fraction of the rated AC power
    if (x <= effPts[0][0]) return effPts[0][1];
    for (let i = 1; i < effPts.length; i++) if (x <= effPts[i][0]) { const [x0, y0] = effPts[i - 1], [x1, y1] = effPts[i]; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); }
    return effPts[effPts.length - 1][1];
  };
  const climate = E.climate.monthly, hp = LOADS.heatPump, hw = LOADS.hotWater;
  const th = () => app.thermal;
  const PANEL = (svc.nodes.find(t => t.d.type === 'panel') || { id: 'panel' }).id;   // the distribution board: the house load is read there
  const DEFAULTS = {
    strings: Object.fromEntries(strings.map(s => [s.id, true])), batteryScale: 1, tariff: 'flat', persons: LOADS.persons || 4, treesShade: true, houseRays: true, useThermal: true, date: null,
    prices: { importPerKwh: TAR.importPerKwh, exportPerKwh: TAR.exportPerKwh, standingPerMonth: TAR.standingPerMonth, touDay: TAR.timeOfUse.bands[0].importPerKwh, touNight: TAR.timeOfUse.bands[1].importPerKwh },
  };
  let P = JSON.parse(JSON.stringify(DEFAULTS)), rev = 0, thermalRun = 0;

  // ---------- sun ----------
  const northKey = () => { const s = app.sun.site; return [s.latitude, s.longitude, s.northAzimuthDeg].map(v => (+v).toFixed(3)).join('|'); };
  const sunCache = new Map();
  function sunDay(date) {
    const key = date + '|' + northKey(); let v = sunCache.get(key); if (v) return v;
    v = { el: new Float32Array(NS), az: new Float32Array(NS), dir: [] };
    for (let s = 0; s < NS; s++) { const p = app.sun.position({ date, time: (s + 0.5) * DT }); v.el[s] = p.elevation; v.az[s] = p.azimuth; v.dir.push(p.direction); }
    if (sunCache.size > 60) sunCache.clear(); sunCache.set(key, v); return v;
  }
  // ---------- weather ----------
  // With a weather source on (app.weather.active()), the sky and the outdoor temperature come from its hours: the irradiance of each hour is spread over
  // its four quarters in the shape of the clear sky, so the hour's energy is kept. Without one, the monthly climate figures of the systems file are used.
  const wx = () => (app.weather && app.weather.active && app.weather.active() ? app.weather : null);
  const wxSig = () => { const w = wx(); return w ? w.source() + '|' + JSON.stringify(w.scenario()) : 'climate'; };
  const wxHours = new Map();   // date + signature -> the 24 hourly steps (the year run asks for each day once)
  function hoursOf(date) {
    const w = wx(), key = date + '|' + wxSig(); let v = wxHours.get(key); if (v) return v;
    v = w.irradianceDay(date, { stepMinutes: 60 }); if (wxHours.size > 400) wxHours.clear(); wxHours.set(key, v); return v;
  }
  function weatherLabel() { const w = wx(); if (!w) return null; const s = w.sources().find(x => x.id === w.source()), sc = w.scenario(); return { source: w.source(), label: s ? s.label : w.source(), year: s ? s.year : null, scenario: sc.preset, simulated: w.simulated() }; }
  // ---------- sky ----------
  const I0 = date => 1361 * (1 + 0.033 * Math.cos(2 * Math.PI * dayOfYear(date) / 365));
  const erbs = kt => (kt <= 0.22 ? 1 - 0.09 * kt : kt <= 0.8 ? 0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4 : 0.165);
  function sky(date, sun) {
    if (wx()) { const hrs = hoursOf(date); if (hrs.length === 24) return skyFromWeather(date, sun, hrs); }
    const m = monthOf(date), ghiDay = climate[m].ghiKwhM2Day, ghi = new Float32Array(NS), dhi = new Float32Array(NS), dni = new Float32Array(NS);
    let sum = 0; const clear = new Float32Array(NS);
    for (let s = 0; s < NS; s++) { const e = sun.el[s]; if (e <= 0.5) continue; const cz = Math.sin(rad(e)); clear[s] = 1098 * cz * Math.exp(-0.057 / cz); sum += clear[s] * DT / 1000; }
    const k = sum > 0 ? ghiDay / sum : 0, i0 = I0(date);
    for (let s = 0; s < NS; s++) {
      if (!clear[s]) continue; const cz = Math.sin(rad(sun.el[s])); ghi[s] = clear[s] * k;
      const kt = clamp(ghi[s] / (i0 * cz), 0, 1.0), kd = erbs(kt); dhi[s] = kd * ghi[s]; dni[s] = Math.min(1000, (ghi[s] - dhi[s]) / Math.max(cz, 0.1));
    }
    return { ghi, dhi, dni, k, ghiDay };
  }
  function skyFromWeather(date, sun, hrs) {
    const ghi = new Float32Array(NS), dhi = new Float32Array(NS), dni = new Float32Array(NS), clear = new Float32Array(NS); let sumGhi = 0, sumClear = 0;
    for (let s = 0; s < NS; s++) { const e = sun.el[s]; if (e <= 0.5) continue; const cz = Math.sin(rad(e)); clear[s] = 1098 * cz * Math.exp(-0.057 / cz); sumClear += clear[s] * DT / 1000; }
    for (let h = 0; h < 24; h++) {
      const H = hrs[h]; let c = 0, n = 0; for (let j = 0; j < 4; j++) { c += clear[h * 4 + j]; if (clear[h * 4 + j] > 0) n++; }
      if (!(H.ghi > 0) || !n) continue;
      const kd = clamp(H.dhi / H.ghi, 0, 1);
      for (let j = 0; j < 4; j++) {
        const s = h * 4 + j; if (!clear[s]) continue; const cz = Math.sin(rad(sun.el[s]));
        ghi[s] = H.ghi * clear[s] / (c / 4); dhi[s] = kd * ghi[s]; dni[s] = Math.min(1000, (ghi[s] - dhi[s]) / Math.max(cz, 0.1)); sumGhi += ghi[s] * DT / 1000;
      }
    }
    return { ghi, dhi, dni, k: sumClear > 0 ? sumGhi / sumClear : 0, ghiDay: sumGhi, weather: true };
  }
  // ---------- outdoor temperature ----------
  function tOut(date) {
    if (wx()) { const hrs = hoursOf(date); if (hrs.length === 24) { const out = new Float32Array(NS); for (let s = 0; s < NS; s++) { const f = (s + 0.5) * DT - 0.5, h0 = clamp(Math.floor(f), 0, 23), h1 = Math.min(23, h0 + 1), u = clamp(f - h0, 0, 1); out[s] = hrs[h0].T * (1 - u) + hrs[h1].T * u; } return out; } }
    const m = monthOf(date), mean = climate[m].tempMeanC, ty = typicalFor(date), amp = (ty[1] - ty[0]) / 2, out = new Float32Array(NS);
    const r = th() && th().last && th().last(); if (r && r.date === date && r.tOut) { for (let s = 0; s < NS; s++) out[s] = r.tOut[Math.min(144, Math.round((s + 0.5) * DT * 6))]; return out; }   // the thermal day's own outdoor curve
    for (let s = 0; s < NS; s++) out[s] = mean + amp * Math.cos(2 * Math.PI * ((s + 0.5) * DT - 15) / 24);
    return out;
  }

  // ---------- shading ----------
  let crowns = null, crownKey = '';
  function treeCrowns() {   // the tall trees of the scenery as ellipsoids (the same shape scenery.js uses for the trees it plants)
    const sc = app.scenery; if (!sc || !sc.on()) return [];
    const key = String(sc.get().trees && sc.get().trees.total); if (crowns && key === crownKey) return crowns;
    crowns = []; crownKey = key; const M = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), sc3 = new THREE.Vector3(), hb = app.houseBox, c = hb.getCenter(new THREE.Vector3());
    for (const [name, A_] of [['treeA', true], ['treeB', false]]) {
      const im = app.scene.getObjectByName(name); if (!im || !im.isInstancedMesh) continue;
      for (let i = 0; i < im.count; i++) { im.getMatrixAt(i, M); M.decompose(p, q, sc3); if (Math.hypot(p.x - c.x, p.y - c.y) > 45) continue; const s = sc3.y; crowns.push({ x: p.x, y: p.y, z: (A_ ? 2.9 : 3.0) * s, ax: (A_ ? 1.7 : 1.2) * s, az: (A_ ? 1.65 : 2.1) * s }); }
    }
    return crowns;
  }
  const hitsCrown = (c, o, d) => {
    const ox = (o.x - c.x) / c.ax, oy = (o.y - c.y) / c.ax, oz = (o.z - c.z) / c.az, dx = d.x / c.ax, dy = d.y / c.ax, dz = d.z / c.az;
    const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k;
    if (disc <= 0) return false; return (-b + Math.sqrt(disc)) / a > 0;
  };
  // 3 groups x 2 points a module, 0.12 m above the glass
  const samples = mods.map(m => { const [c0, c1, , c3] = m.corners, u = c1.clone().sub(c0), v = c3.clone().sub(c0), out = [];
    for (let g = 0; g < 3; g++) for (const f of [0.25, 0.75]) out.push(c0.clone().addScaledVector(u, f).addScaledVector(v, (g + 0.5) / 3).addScaledVector(N, 0.12));
    return { pts: out, ctr: m.p.clone().addScaledVector(N, 0.12) }; });
  let hTargets = null;
  const houseTargets = () => { if (hTargets) return hTargets; hTargets = []; app.nodeByGuid.forEach((n, g) => { if (n.c === 'IfcWallStandardCase' || n.c === 'IfcSlab') { const o = app.meshByGuid.get(g); if (o) hTargets.push(o); } }); app.house.updateMatrixWorld(true); return hTargets; };
  const ray = new THREE.Raycaster();
  const houseBlocked = (o, d) => { const tg = houseTargets(); ray.set(o, d); ray.far = 120; const run = () => ray.intersectObjects(tg, true).length > 0; return app.section ? app.section.noFilter(run) : run(); };
  const shadeCache = new Map();
  // fraction of each bypass group that does not see the sun, [step][module][group], and how long it took
  function shading(date, sun, trees, house) {
    const cs = trees ? treeCrowns() : [], key = [date, northKey(), trees ? 'T' + cs.length : '-', house ? 'H' : '-'].join('|');
    let v = shadeCache.get(key); if (v) return v;
    const t0 = performance.now(), f = new Float32Array(NS * mods.length * 3);
    for (let s = 0; s < NS; s++) {
      if (sun.el[s] <= 0.5) continue; const d = sun.dir[s];
      if (N.dot(d) <= 0.01) { f.fill(1, s * mods.length * 3, (s + 1) * mods.length * 3); continue; }   // the sun is behind the plane: no beam anyway
      for (let mi = 0; mi < mods.length; mi++) {
        const sm = samples[mi]; let all = false;
        if (house && houseBlocked(sm.ctr, d)) all = true;
        for (let g = 0; g < 3; g++) {
          let n = 0; if (all) n = 2; else for (let k = 0; k < 2; k++) { const o = sm.pts[g * 2 + k]; for (const c of cs) if (hitsCrown(c, o, d)) { n++; break; } }
          f[(s * mods.length + mi) * 3 + g] = n / 2;
        }
      }
    }
    v = { f, ms: performance.now() - t0 }; if (shadeCache.size > 40) shadeCache.clear(); shadeCache.set(key, v); return v;
  }

  // ---------- PV production for a day ----------
  // returns per step AC power (W), the DC power, the mean plane irradiance, the mean shaded share, per-module irradiance (W/m2)
  function pvDay(date, o, shadeDate) {
    const sun = sunDay(date), sk = sky(date, sun), ta = tOut(date), active = strings.filter(s => o.strings[s.id] !== false);
    const sh = o.shade ? shading(shadeDate || date, shadeDate ? sunDay(shadeDate) : sun, o.treesShade, o.houseRays) : null;   // a day of the weather year borrows the shading of its month's middle day
    const ac = new Float32Array(NS), dc = new Float32Array(NS), poa = new Float32Array(NS), unshaded = new Float32Array(NS), shadeMean = new Float32Array(NS), clip = new Float32Array(NS), modG = new Float32Array(NS * mods.length), ghiPlaneNoShade = new Float32Array(NS);
    const Pr = INV.ratedAcKw * 1000, Pmax = INV.maxDcKw * 1000, wp3 = mods[0].wp / 3;
    for (let s = 0; s < NS; s++) {
      if (sun.el[s] <= 0.5) continue; const d = sun.dir[s], cosT = Math.max(0, N.dot(d));
      const diff = sk.dhi[s] * (1 + tiltCos) / 2 + albedo * sk.ghi[s] * (1 - tiltCos) / 2, beam = sk.dni[s] * cosT;
      unshaded[s] = beam + diff; let pdc = 0, gsum = 0, shs = 0, cnt = 0;
      for (let mi = 0; mi < mods.length; mi++) { let a = 0; for (let g = 0; g < 3; g++) a += beam * (1 - (sh ? sh.f[(s * mods.length + mi) * 3 + g] : 0)) + diff; modG[s * mods.length + mi] = a / 3; }
      for (const st of active) {
        const gs = []; let sg = 0;
        for (const mi of st.idx) for (let g = 0; g < 3; g++) { const fs = sh ? sh.f[(s * mods.length + mi) * 3 + g] : 0, G = beam * (1 - fs) + diff; gs.push(G); sg += G; shs += fs; cnt++; }
        gs.sort((a, b) => b - a); let best = 0; for (let k = 1; k <= gs.length; k++) best = Math.max(best, k * gs[k - 1]);
        const gavg = sg / gs.length, tc = ta[s] + (noct - 20) / 800 * gavg;
        pdc += best * wp3 / 1000 * (1 + gamma * (tc - 25)) * (1 - losses); gsum += gavg;
      }
      poa[s] = active.length ? gsum / active.length : 0; shadeMean[s] = cnt ? shs / cnt : 0;
      const dcIn = Math.min(pdc, Pmax), out = dcIn * eta(clamp(dcIn / Pr, 0, 1.2));
      dc[s] = pdc; ac[s] = Math.min(out, Pr); clip[s] = Math.max(0, out - Pr);
    }
    return { ac, dc, poa, unshaded, shadeMean, clip, modG, sun, sky: sk, tAmb: ta, nActive: active.length };
  }

  // ---------- loads ----------
  const hpCop = tC => clamp(hp.cop.etaCarnot * (hp.cop.supplyTempC + 273.15) / (hp.cop.supplyTempC - tC), hp.cop.copMin, hp.cop.copMax);
  let lightScale = null;
  function lightingScale() {   // so that a year of the darkness rule adds up to annualKwh
    if (lightScale) return lightScale; const pr = LOADS.profiles.lighting, rule = pr.seasonal || { minFactor: 0.35 }; let tot = 0;
    for (let m = 0; m < 12; m++) { const sun = sunDay(monthDate(m)); let raw = 0; for (let h = 0; h < 24; h++) { const dark = sun.el[h * 4 + 2] < 6 ? 1 : 0, f = rule.minFactor + (1 - rule.minFactor) * dark; raw += (5 / 7 * pr.weekday[h] + 2 / 7 * pr.weekend[h]) * f; } tot += raw * DAYS[m]; }
    return (lightScale = 365 / tot);
  }
  // what the page's devices say: a share per load group (1 = all as in the data) and whether the house, the PV and the battery are connected
  function live() {
    const st = id => { try { return app.getState(id); } catch { return undefined; } };
    const out = { grid: true, inverter: true, battery: true, share: {} }, acc = {};
    try { out.grid = svc.isLive('grid-connection'); } catch { /* no grid node */ }
    const invOk = svc.has(INV.id) ? svc.isLive(INV.id) && st(INV.id) !== 'off' : true, brkOk = svc.has(INV.acBreaker) ? st(INV.acBreaker) !== 'off' : true;
    out.inverter = out.grid && invOk && brkOk;
    out.battery = out.inverter && svc.has(BAT.id) && st(BAT.id) !== 'off';
    for (const t of svc.nodes) {
      const g = LOADS.byNodeType[t.d.type]; if (!g) continue;
      const s = t.hasState ? svc.stateOf(t) : null, defOff = t.d.state === 'off' || t.d.state === 'closed';
      let ok = t.live; if (ok && s != null && (s === 'off' || s === 'closed') && !defOff) ok = false;
      if (t.d.type === 'hybrid-inverter') ok = out.inverter; if (t.d.type === 'battery-storage') ok = out.battery;
      const w = (t.d.props && t.d.props.powerW) || 0, a = acc[g] || (acc[g] = { w: 0, a: 0, n: 0, an: 0 });
      a.w += w; a.a += ok ? w : 0; a.n++; a.an += ok ? 1 : 0;
    }
    for (const g of GROUPS) { const a = acc[g]; out.share[g] = !a ? 1 : a.w > 0 ? a.a / a.w : a.an / a.n; }
    out.share['heat-pump'] = (acc['heat-pump'] ? (acc['heat-pump'].w > 0 ? acc['heat-pump'].a / acc['heat-pump'].w : acc['heat-pump'].an / acc['heat-pump'].n) : 1);
    return out;
  }
  const liveSig = l => [l.grid, l.inverter, l.battery, ...Object.values(l.share).map(v => v.toFixed(3))].join(',');
  // load of one day: W per step and per group. `mix` = weekday/weekend mixed 5:2 (the year), else the date's own weekday
  function loadDay(date, o, lv, sun, to, mixed) {
    const m = monthOf(date), wk = isWeekend(date) ? 'weekend' : 'weekday', f = o.persons / (LOADS.persons || 4);
    const byGroup = {}, total = new Float32Array(NS);
    const hpEl = new Float32Array(NS), hpQ = new Float32Array(NS);
    const prof = (g, h) => { const p = LOADS.profiles[g]; return mixed ? 5 / 7 * p.weekday[h] + 2 / 7 * p.weekend[h] : p[wk][h]; };
    for (const g of GROUPS) {
      const pr = LOADS.profiles[g]; if (!pr) continue; if (g === 'inverter-standby' && o.noPv) { byGroup[g] = new Float32Array(NS); continue; }
      const arr = new Float32Array(NS), dayKwh = pr.annualKwh / 365 * (pr.monthlyFactor ? pr.monthlyFactor[m] : 1) * (['household', 'lighting', 'hot-water-heat-pump'].includes(g) ? f : 1) * (lv.share[g] ?? 1);
      for (let s = 0; s < NS; s++) {
        const h = s >> 2; let fr = prof(g, h);
        if (g === 'lighting') { const rule = pr.seasonal || { minFactor: 0.35 }, dark = sun.el[h * 4 + 2] < 6 ? 1 : 0; fr *= (rule.minFactor + (1 - rule.minFactor) * dark) * lightingScale(); }
        arr[s] = dayKwh * fr * 1000;   // an hour's energy over the hour is the same number in W
      }
      byGroup[g] = arr;
    }
    // heat pump: space heating
    const r = th() && th().last && th().last(), useRun = o.useThermal && !mixed && r && r.date === date && r.heat, hs = lv.share['heat-pump'] ?? 1;
    for (let s = 0; s < NS; s++) {
      let q;
      if (useRun) { const k = Math.min(143, Math.floor((s + 0.5) * DT * 6)); q = 0; for (let i = 0; i < r.heat.length; i++) q += r.heat[i][k]; }
      else q = hp.heatDemand.designHeatLoadW * Math.max(0, (hp.heatDemand.heatingLimitC - to[s]) / (hp.heatDemand.heatingLimitC - hp.heatDemand.designOutdoorC));
      hpQ[s] = q; hpEl[s] = Math.min(q / hpCop(to[s]), hp.ratedElectricW) * hs;
    }
    byGroup['heat-pump-space-heating'] = hpEl;
    for (const g in byGroup) for (let s = 0; s < NS; s++) total[s] += byGroup[g][s];
    return { total, byGroup, hpQ, usedThermalRun: !!useRun };
  }

  // ---------- the battery and the grid ----------
  const etaOne = Math.sqrt(BAT.roundTripEfficiency);
  function battery(scale, lv) {
    if (!(scale > 0) || !lv.battery) return null;
    const nom = BAT.nominalKwh * scale, emin = nom * (BAT.minSocPct / 100), emax = nom * (BAT.maxSocPct / 100);
    return { nom, emin, emax, pch: BAT.maxChargeKw * 1000 * scale, pdis: BAT.maxDischargeKw * 1000 * scale, sd: (BAT.selfDischargePctPerMonth / 100) / (30 * NS), e0: clamp(nom * BAT.initialSocPct / 100, emin, emax) };
  }
  function dispatch(pv, load, bat, lv) {
    const out = { pv: new Float32Array(NS), start: 0, toLoad: new Float32Array(NS), charge: new Float32Array(NS), discharge: new Float32Array(NS), exp: new Float32Array(NS), imp: new Float32Array(NS), curt: new Float32Array(NS), soc: new Float32Array(NS), socKwh: new Float32Array(NS), loss: new Float32Array(NS), battW: new Float32Array(NS) };
    const exLim = (INV.exportLimitKw ?? 1e3) * 1000, outage = !lv.grid;
    let e = bat ? bat.e0 : 0;
    for (let pass = 0; pass < (bat ? 12 : 1); pass++) {
      const start = e; out.start = start;
      for (let s = 0; s < NS; s++) {
        const p = outage || !lv.inverter ? 0 : pv[s], L = outage ? 0 : load[s], toLoad = Math.min(p, L); out.toLoad[s] = toLoad; out.pv[s] = p;
        let ch = 0, dis = 0, ex = 0, im = 0, cu = 0;
        if (p > L) {
          let sur = p - L;
          if (bat) { ch = Math.min(sur, bat.pch, Math.max(0, (bat.emax - e) / (DT * etaOne) * 1000)); e += ch * DT / 1000 * etaOne; sur -= ch; }
          ex = Math.min(sur, exLim); cu = sur - ex;
        } else {
          const d = L - p; dis = bat ? Math.min(d, bat.pdis, Math.max(0, (e - bat.emin) * etaOne / DT * 1000)) : 0;
          if (bat) e -= dis * DT / 1000 / etaOne; im = d - dis;
        }
        if (bat) { const l = Math.max(0, Math.min(e * bat.sd, e - bat.emin)); e -= l; out.loss[s] = l; }   // self-discharge does not take the battery below its minimum
        out.charge[s] = ch; out.discharge[s] = dis; out.exp[s] = ex; out.imp[s] = im; out.curt[s] = cu; out.socKwh[s] = e; out.soc[s] = bat ? e / bat.nom * 100 : 0; out.battW[s] = ch - dis;
      }
      if (!bat || Math.abs(e - start) < 0.002) break;
    }
    return out;
  }
  // ---------- money ----------
  const mins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  function priceAt(s, o) {
    if (o.tariff !== 'tou') return o.prices.importPerKwh;
    const t = (s + 0.5) * DT * 60, b = TAR.timeOfUse.bands[0], from = mins(b.from), to = mins(b.to), inDay = from < to ? t >= from && t < to : t >= from || t < to;
    return inDay ? o.prices.touDay : o.prices.touNight;
  }
  const exportPrice = o => o.prices.exportPerKwh;
  const standing = (o, days = 1) => o.prices.standingPerMonth * 12 / 365 * days;
  function money(d, o, days = 1) {
    let imp = 0, exr = 0;
    for (let s = 0; s < NS; s++) { imp += d.imp[s] * DT / 1000 * priceAt(s, o); exr += d.exp[s] * DT / 1000 * exportPrice(o); }
    const st = standing(o, days); return { importCost: imp * days, exportRevenue: exr * days, standing: st, total: imp * days - exr * days + st };
  }
  const kwh = (a, days = 1) => { let t = 0; for (let s = 0; s < NS; s++) t += a[s]; return t * DT / 1000 * days; };
  function totals(date, pv, load, d, o, days = 1) {
    const production = kwh(d.toLoad, days) + kwh(d.charge, days) + kwh(d.exp, days) + kwh(d.curt, days);
    const cons = kwh(load, days), fromBat = kwh(d.discharge, days), toBat = kwh(d.charge, days), exp = kwh(d.exp, days), imp = kwh(d.imp, days), direct = kwh(d.toLoad, days), curt = kwh(d.curt, days);
    const m = money(d, o, days), used = production - exp - curt;
    return { productionKwh: production, consumptionKwh: cons, selfConsumedKwh: direct, toBatteryKwh: toBat, fromBatteryKwh: fromBat, exportedKwh: exp, importedKwh: imp, curtailedKwh: curt, clippedKwh: kwh(pv.clip, days), batteryLossKwh: kwh(d.loss, days) + toBat - fromBat - 0,
      selfConsumptionPct: production > 0 ? 100 * used / production : 0, autarkyPct: cons > 0 ? 100 * (cons - imp) / cons : 0, bill: m };
  }
  const opts = (o = {}) => {
    const q = JSON.parse(JSON.stringify(P)); for (const k of Object.keys(o)) { if (k === 'strings' || k === 'prices') q[k] = { ...q[k], ...o[k] }; else if (o[k] !== undefined) q[k] = o[k]; }
    q.shade = q.shade !== false; return q;
  };
  const baseCache = new Map();
  function base(date, o, lv, mixed, shadeDate) {
    const key = [date, shadeDate || '-', wxSig(), mixed ? 'm' : 'd', JSON.stringify(o.strings), o.persons, o.treesShade, o.houseRays, o.shade, o.noPv, o.useThermal, liveSig(lv), thermalRun, northKey(), app.scenery ? app.scenery.on() : '-'].join('|');
    let v = baseCache.get(key); if (v) return v;
    const pv = o.noPv ? emptyPv(date) : pvDay(date, o, shadeDate), load = loadDay(date, o, lv, pv.sun, pv.tAmb, mixed);
    v = { pv, load }; if (baseCache.size > 40) baseCache.clear(); baseCache.set(key, v); return v;
  }
  function emptyPv(date) { const sun = sunDay(date), z = () => new Float32Array(NS); return { ac: z(), dc: z(), poa: z(), unshaded: z(), shadeMean: z(), clip: z(), modG: new Float32Array(NS * mods.length), sun, sky: sky(date, sun), tAmb: tOut(date), nActive: 0 }; }

  // ---------- the day ----------
  let lastDay = null, lastYear = null;
  function runDay(date, over) {
    const t0 = performance.now(); date = date || P.date || app.sun.get().date;
    const o = opts(over), lv = live(), b = base(date, o, lv, false), bat = battery(o.noBattery ? 0 : o.batteryScale, lv), d = dispatch(b.pv.ac, b.load.total, bat, lv);
    const tot = totals(date, b.pv, b.load.total, d, o), hours = Array.from({ length: NS }, (_, s) => (s + 0.5) * DT);
    const res = { date, weekend: isWeekend(date), month: monthOf(date) + 1, step: DT, steps: NS, hours, tariff: o.tariff, params: o, outage: !lv.grid, inverterConnected: lv.inverter, batteryConnected: lv.battery, usedThermalRun: b.load.usedThermalRun,
      series: { pvW: d.pv, pvAvailW: b.pv.ac, pvDcW: b.pv.dc, socStartKwh: d.start, loadW: b.load.total, toLoadW: d.toLoad, chargeW: d.charge, dischargeW: d.discharge, exportW: d.exp, importW: d.imp, curtailW: d.curt, clippedW: b.pv.clip, socPct: d.soc, socKwh: d.socKwh, batteryW: d.battW, tAmbC: b.pv.tAmb, ghiWm2: b.pv.sky.ghi, poaWm2: b.pv.poa, poaUnshadedWm2: b.pv.unshaded, shadedShare: b.pv.shadeMean, moduleWm2: b.pv.modG, elevationDeg: b.pv.sun.el, groups: b.load.byGroup, heatDemandW: b.load.hpQ },
      totals: tot, ghiDayKwhM2: b.pv.sky.ghiDay, skyScale: b.pv.sky.k, weather: weatherLabel(), ms: 0 };
    res.ms = Math.round((performance.now() - t0) * 10) / 10; if (!over || over._store) lastDay = res; return res;
  }
  // ---------- the year ----------
  function runYear(over) {
    const t0 = performance.now(), o = opts(over), lv = live(), months = [], tot = { pvBattery: z0(), pvOnly: z0(), noPv: z0() }, peak = strings.reduce((a, s) => a + (o.strings[s.id] !== false ? s.peakW : 0), 0) / 1000;
    let ghiH = 0, unshadedKwh = 0, daysRun = 0; const wxOn = !!wx(), W = weatherLabel();
    for (let m = 0; m < 12; m++) {
      // the climate run: one representative day a month (weekday and weekend mixed) x its days; the weather run: every day of the month with its own hours
      const mid = monthDate(m), items = wxOn ? Array.from({ length: DAYS[m] }, (_, i) => ({ date: mid.slice(0, 8) + pad(i + 1), days: 1, mixed: false, shadeDate: mid })) : [{ date: mid, days: DAYS[m], mixed: true }];
      let tA = null, tB = null, tC = null, ghiM = 0, planeM = 0;
      for (const it of items) {
        const b = base(it.date, o, lv, it.mixed, it.shadeDate), np = base(it.date, { ...o, noPv: true }, lv, it.mixed);
        const bat = battery(o.batteryScale, lv), dA = dispatch(b.pv.ac, b.load.total, bat, lv), dB = dispatch(b.pv.ac, b.load.total, null, lv), dC = dispatch(np.pv.ac, np.load.total, null, lv);
        tA = sumT(tA, totals(it.date, b.pv, b.load.total, dA, o, it.days)); tB = sumT(tB, totals(it.date, b.pv, b.load.total, dB, o, it.days)); tC = sumT(tC, totals(it.date, np.pv, np.load.total, dC, o, it.days));
        ghiM += b.pv.sky.ghiDay * it.days; planeM += kwh(b.pv.unshaded, it.days); daysRun += it.days;
        if (wxOn && !o.noPv) { const un = pvDay(it.date, { ...o, shade: false }); unshadedKwh += kwh(un.ac, 1); }
      }
      const date = mid, days = DAYS[m];
      add(tot.pvBattery, tA); add(tot.pvOnly, tB); add(tot.noPv, tC);
      ghiH += ghiM;
      months.push({ month: m + 1, date, days, productionKwh: tA.productionKwh, consumptionKwh: tA.consumptionKwh, selfConsumedKwh: tA.selfConsumedKwh, toBatteryKwh: tA.toBatteryKwh, fromBatteryKwh: tA.fromBatteryKwh, exportedKwh: tA.exportedKwh, importedKwh: tA.importedKwh, curtailedKwh: tA.curtailedKwh, billEur: tA.bill.total, billNoPvEur: tC.bill.total, billPvOnlyEur: tB.bill.total, ghiKwhM2: ghiM, planeKwhM2: planeM });
    }
    for (const k of ['pvBattery', 'pvOnly', 'noPv']) fin(tot[k]);
    if (!wxOn) for (let m = 0; m < 12; m++) { const un = pvDay(monthDate(m), { ...o, shade: false }); unshadedKwh += kwh(un.ac, DAYS[m]); }
    const res = { tariff: o.tariff, params: o, months, totals: tot, peakKwp: peak, specificYieldKwhPerKwp: peak ? tot.pvBattery.productionKwh / peak : 0, specificYieldUnshadedKwhPerKwp: peak ? unshadedKwh / peak : 0, annualGhiKwhM2: ghiH, annualPlaneKwhM2: months.reduce((a, x) => a + x.planeKwhM2, 0), shadingLossPct: unshadedKwh ? 100 * (1 - (tot.pvBattery.productionKwh) / unshadedKwh) : 0, outage: !lv.grid, weather: W, daysRun, ms: Math.round((performance.now() - t0)) };
    if (!over || over._store) lastYear = res; return res;
  }
  // the totals of several days added up (the weather year); the percentages are worked out again from the sums
  function sumT(a, t) {
    if (!a) return { ...t, bill: { ...t.bill } };
    for (const k of Object.keys(t)) { if (k === 'bill') for (const j of Object.keys(t.bill)) a.bill[j] += t.bill[j]; else if (typeof t[k] === 'number' && !/Pct$/.test(k)) a[k] += t[k]; }
    a.selfConsumptionPct = a.productionKwh > 0 ? 100 * (a.productionKwh - a.exportedKwh - a.curtailedKwh) / a.productionKwh : 0; a.autarkyPct = a.consumptionKwh > 0 ? 100 * (a.consumptionKwh - a.importedKwh) / a.consumptionKwh : 0; return a;
  }
  function z0() { return { productionKwh: 0, consumptionKwh: 0, selfConsumedKwh: 0, toBatteryKwh: 0, fromBatteryKwh: 0, exportedKwh: 0, importedKwh: 0, curtailedKwh: 0, clippedKwh: 0, batteryLossKwh: 0, billEur: 0, importCostEur: 0, exportRevenueEur: 0, standingEur: 0 }; }
  function add(a, t) { for (const k of ['productionKwh', 'consumptionKwh', 'selfConsumedKwh', 'toBatteryKwh', 'fromBatteryKwh', 'exportedKwh', 'importedKwh', 'curtailedKwh', 'clippedKwh', 'batteryLossKwh']) a[k] += t[k]; a.importCostEur += t.bill.importCost; a.exportRevenueEur += t.bill.exportRevenue; a.standingEur += t.bill.standing; a.billEur += t.bill.importCost - t.bill.exportRevenue; }
  function fin(a) { a.billEur += a.standingEur; const used = a.productionKwh - a.exportedKwh - a.curtailedKwh; a.selfConsumptionPct = a.productionKwh > 0 ? 100 * used / a.productionKwh : 0; a.autarkyPct = a.consumptionKwh > 0 ? 100 * (a.consumptionKwh - a.importedKwh) / a.consumptionKwh : 0; }

  // ---------- now: the page's clock ----------
  function at(arr, h) { const x = clamp(h / DT - 0.5, 0, NS - 1), i = Math.floor(x), j = Math.min(NS - 1, i + 1), f = x - i; return arr[i] * (1 - f) + arr[j] * f; }
  let dayKey = '', dayRes = null;
  function current() {
    const g = app.sun.get(), date = P.date || g.date, lv = live(), key = [date, rev, liveSig(lv), thermalRun, northKey()].join('|');
    if (key !== dayKey || !dayRes) { dayRes = runDay(date, { _store: false }); dayKey = key; lastDay = dayRes; }
    const h = g.time, S = dayRes.series;
    return { date, time: h, pvW: at(S.pvW, h), loadW: at(S.loadW, h), gridW: at(S.importW, h) - at(S.exportW, h), batteryW: at(S.chargeW, h) - at(S.dischargeW, h), socPct: at(S.socPct, h), acW: at(S.pvW, h) + at(S.dischargeW, h), outage: dayRes.outage, day: dayRes };
  }
  let pend = false, lastPub = '';
  function publish(reason) {
    if (pend) return; pend = true;
    queueMicrotask(() => {
      pend = false; const c = current(), SV = app.statevars; if (!SV) return;
      const key = [c.date, c.time.toFixed(3), rev, c.pvW.toFixed(0), c.loadW.toFixed(0), c.batteryW.toFixed(0), c.socPct.toFixed(1), thermalRun, svc.isLive('grid-connection')].join('|');
      if (key === lastPub && reason !== 'params') return; lastPub = key;
      const w = (v, id, val) => { try { SV.writeSim(v, [[id, val]]); } catch (e) { console.warn('[building] energy state variable', v, e.message); } };
      w('battery-soc', BAT.id, c.socPct); w('battery-power', BAT.id, c.batteryW); w('pv-power', INV.id, c.pvW); w('grid-power', E.meter.id, c.gridW); w('house-load', PANEL, c.loadW);
      svc.setEnergyLive({ pvW: c.pvW, gridW: c.gridW, batteryW: c.batteryW, soc: c.socPct, acW: c.acW, loadW: c.loadW });
      tintModules(c);
      app.emit('energy', { reason: reason || 'update', date: c.date, time: c.time, pvW: c.pvW, loadW: c.loadW, gridW: c.gridW, batteryW: c.batteryW, socPct: c.socPct });
    });
  }
  // ---------- per-module tint: the irradiance now ----------
  let tint = false;
  const glassOf = t => t.meshes.find(m => m.userData.pv && m.userData.mats && m.userData.mats.live.map);
  const ramp = (f) => { const c = new THREE.Color(); return c.setRGB(0.08 + 0.92 * f, 0.1 + 0.62 * f, 0.18 + 0.05 * f).getHex(); };
  function tintModules(c) {
    for (const m of mods) { const t = svc.thingFor(m.id); if (!t) continue; const g = glassOf(t); if (!g) continue;
      if (!tint) { if (g.userData.irrHex != null) { g.userData.irrHex = null; svc.refresh(t); } continue; }
      const day = c.day || dayRes, S = day.series, h = (c.time ?? app.sun.get().time), x = clamp(h / DT - 0.5, 0, NS - 1), i = Math.floor(x), j = Math.min(NS - 1, i + 1), f = x - i, G = day.series.moduleWm2[i * mods.length + m.i] * (1 - f) + day.series.moduleWm2[j * mods.length + m.i] * f, ref = Math.max(S.poaUnshadedWm2[i] * (1 - f) + S.poaUnshadedWm2[j] * f, 1);
      g.userData.irrHex = G < 5 ? ramp(0) : ramp(clamp(G / Math.max(ref, 400), 0, 1)); svc.refresh(t); }
    app.requestRender();
  }
  function setModuleTint(on) { tint = !!on; if (dayRes) tintModules({ time: app.sun.get().time, day: dayRes }); app.emit('energy', { reason: 'tint', tint }); return tint; }

  // ---------- parameters ----------
  const params = () => JSON.parse(JSON.stringify(P));
  function setParams(p = {}) {
    for (const k of Object.keys(p)) {
      if (k === 'strings') { for (const [id, v] of Object.entries(p.strings)) { if (!(id in P.strings)) throw new Error(`No string "${id}". Strings: ${Object.keys(P.strings).join(', ')}.`); P.strings[id] = !!v; } }
      else if (k === 'prices') { for (const [q, v] of Object.entries(p.prices)) { if (!(q in P.prices)) throw new Error(`No price "${q}". Prices: ${Object.keys(P.prices).join(', ')}.`); if (!(+v >= 0)) throw new Error(`The price "${q}" must be a number of 0 or more.`); P.prices[q] = +v; } }
      else if (k === 'batteryScale') { if (!(+p[k] >= 0 && +p[k] <= 4)) throw new Error('batteryScale must be 0 to 4 (0 = no battery).'); P[k] = +p[k]; }
      else if (k === 'persons') { if (!(+p[k] >= 1 && +p[k] <= 12)) throw new Error('persons must be 1 to 12.'); P[k] = +p[k]; }
      else if (k === 'tariff') { if (!['flat', 'tou'].includes(p[k])) throw new Error('tariff must be "flat" or "tou".'); P[k] = p[k]; }
      else if (k === 'date') { if (p[k] != null && !/^\d{4}-\d{2}-\d{2}$/.test(p[k])) throw new Error('date must be YYYY-MM-DD or null.'); P[k] = p[k]; }
      else if (['treesShade', 'houseRays', 'useThermal'].includes(k)) P[k] = !!p[k];
      else throw new Error(`Unknown parameter "${k}". Parameters: ${Object.keys(DEFAULTS).join(', ')}.`);
    }
    rev++; lastYear = null; app.emit('energy', { reason: 'params' }); publish('params'); return params();
  }
  const reset = () => { P = JSON.parse(JSON.stringify(DEFAULTS)); rev++; lastYear = null; app.emit('energy', { reason: 'params' }); publish('params'); return params(); };

  // ---------- csv ----------
  const hhmm = h => pad(Math.floor(h)) + ':' + pad(Math.round((h % 1) * 60) % 60);
  function csvDay(r = lastDay) {
    if (!r) return ''; const S = r.series, head = ['time', 'pv_w', 'load_w', 'to_load_from_pv_w', 'battery_charge_w', 'battery_discharge_w', 'export_w', 'import_w', 'curtailed_w', 'battery_soc_pct', 'ambient_c'];
    return [head.join(','), ...r.hours.map((h, s) => [hhmm(h - DT / 2), S.pvW[s], S.loadW[s], S.toLoadW[s], S.chargeW[s], S.dischargeW[s], S.exportW[s], S.importW[s], S.curtailW[s], S.socPct[s], S.tAmbC[s]].map((v, i) => (i ? (+v).toFixed(i === 9 ? 2 : 1) : v)).join(','))].join('\n');
  }
  function csvYear(r = lastYear) {
    if (!r) return ''; const head = ['month', 'days', 'production_kwh', 'consumption_kwh', 'self_consumed_kwh', 'to_battery_kwh', 'from_battery_kwh', 'exported_kwh', 'imported_kwh', 'bill_eur', 'bill_pv_only_eur', 'bill_without_pv_eur'];
    return [head.join(','), ...r.months.map(m => [m.month, m.days, m.productionKwh, m.consumptionKwh, m.selfConsumedKwh, m.toBatteryKwh, m.fromBatteryKwh, m.exportedKwh, m.importedKwh, m.billEur, m.billPvOnlyEur, m.billNoPvEur].map((v, i) => (i < 2 ? v : (+v).toFixed(i >= 9 ? 2 : 1))).join(','))].join('\n');
  }
  const model = () => ({ note: 'A simple model on typical climate figures: not a yield forecast and not a quote.', timeStep: '15 minutes', year: 'one representative day a month x days, weekday/weekend mixed 5:2', array: { peakKwp: A.peakKw, modules: mods.length, strings: strings.map(s => ({ id: s.id, modules: s.ids.length, peakW: s.peakW })), tiltDeg: A.tiltDeg, azimuthDeg: A.azimuthDeg }, inverter: { ratedAcKw: INV.ratedAcKw, maxDcKw: INV.maxDcKw }, battery: { nominalKwh: BAT.nominalKwh, usableKwh: BAT.usableKwh, maxChargeKw: BAT.maxChargeKw, roundTripEfficiency: BAT.roundTripEfficiency }, tariff: { flat: { importPerKwh: TAR.importPerKwh, exportPerKwh: TAR.exportPerKwh, standingPerMonth: TAR.standingPerMonth }, timeOfUse: TAR.timeOfUse.bands, vatIncluded: TAR.vatIncluded }, sky: 'Haurwitz clear sky scaled to the month\'s mean irradiation, Erbs split, isotropic plane transposition', shading: 'trees (ellipsoid crowns) and the house, 3 bypass groups a module, ideal bypass diodes', assumptions: E.assumptions.map(a => ({ id: a.id, value: a.value, unit: a.unit })) });
  const api = {
    runDay, runYear, get: () => ({ day: lastDay, year: lastYear, params: params(), now: dayRes && { ...current(), day: undefined } }), params, setParams, reset, defaults: () => JSON.parse(JSON.stringify(DEFAULTS)), current, publish, setModuleTint, isModuleTint: () => tint,
    csvDay, csvYear, model, modules: mods, strings, data: E, live, invalidate() { rev++; lastYear = null; baseCache.clear(); shadeCache.clear(); publish('invalidate'); }, DAYS, monthDate, hhmm, NS, DT,
    shadeStats: date => { const o = opts(), sun = sunDay(date || '2026-06-21'); const t = shading(date || '2026-06-21', sun, true, o.houseRays); return { ms: t.ms, steps: sun.el.filter(e => e > 0.5).length }; },
  };
  app.registerReset('simulation', () => { const c = JSON.stringify(P) !== JSON.stringify(DEFAULTS) || tint; if (c) { reset(); setModuleTint(false); } return c ? 'energy what-if' : false; }, 'energy what-if', () => [P, tint]);
  app.energy = Object.assign(app.energy || {}, api);
  // the clock, the devices, the supply, the thermal day, the scenery and the site change what the model says: recompute lazily, once
  let busy = null; const later = r => { if (busy) return; busy = setTimeout(() => { busy = null; publish(r); }, 30); };
  app.on('time', () => publish('time'));
  app.on('state', e => { if (e && svc.has(e.id)) later('state'); });
  app.on('svclive', () => later('supply'));
  app.on('thermal', () => { thermalRun++; later('thermal'); });
  app.on('weather', e => { if (e && e.what === 'fx') return; wxHours.clear(); baseCache.clear(); rev++; lastYear = null; later('weather'); });   // the source or the what-if changed: both runs are stale
  app.on('scenery', () => { later('scenery'); });
  app.on('site', () => { sunCache.clear(); shadeCache.clear(); baseCache.clear(); rev++; later('site'); });
  publish('init');
  return app.energy;
}
