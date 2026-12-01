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
//   Shading        beam, resolved per BYPASS-DIODE SUBSTRING, not per module: a 420 Wp half-cut module in portrait has 3 substrings that are vertical thirds of
//                  the module (each spans the full height, one third of the width). Each substring is sampled at 3 x 4 jittered points (deterministic); a point is
//                  shaded when the ray to the sun hits a shade caster: a tree crown (the ellipsoids scenery.js builds, read from the instances in the scene, so
//                  the geometry is the one the 3D shadows come from), an obstacle added with addObstacle() (a chimney, a mast: ellipsoid, box or vertical
//                  cylinder) or, for the module's centre, the walls and slabs of the house. The fraction of beam a substring loses is cached per day. Diffuse sky
//                  light is reduced by a sky-view factor per module (96 cosine-weighted directions, the share of the sky the same casters hide), once per layout.
//   Substring      a current source limited by its irradiance, with the single-exponential curve V(I) = V0 + k ln(1 - I / Isc_s) through the data's Vmp and Imp
//                  (the maximum power point is exactly the datasheet's, Voc comes out 0.8 % under the datasheet's); Isc_s = Isc G/1000 (1 + a (T - 25)), the voltages
//                  scale so that Pmax falls by gamma per K; it is bypassed (V = -0.5 V) when the string current exceeds Isc_s. The unshaded module therefore gives
//                  exactly Wp G/1000 (1 + gamma (T - 25)), the formula of the data. Voc does not fall with ln G (a real module loses ~2 % at 200 W/m2): said in the limits.
//   Wiring         designed: 3 series strings of 8, one MPPT input each (window and current limit of the inverter). The string power is I x sum of the 24 substring
//                  voltages; the MPPT takes the global maximum over the intervals between the substrings' Isc (or only the first, highest-voltage one: local). parallel:
//                  the 3 strings on ONE MPPT at a common voltage (string diodes, no reverse current). optimisers: each module at its own MPP, DC-DC at 98.5 %.
//                  micro-inverters: each module its own MPP and AC stage (96.5 %, 400 VA). One string of 24 is refused: its Voc is over the inverter's input limit.
//   DC power       P = that x (1 - losses); T_cell = T_amb + (NOCT - 20) / 800 G of the module; losses 8 %, gamma -0.34 %/K (from the data).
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
  const NM = mods.length;
  // the strings as the data has them (rows of the array) and as one would wire them by columns: the modules sorted by column (east first), cut into strings of the same sizes
  const stringSets = { rows: strings };
  { const order = A.modules.map((m, i) => ({ i, col: m.col ?? 0, row: m.row ?? 0, x: m.p[0] })).sort((a, b) => (a.col - b.col) || (a.row - b.row) || (b.x - a.x)); let p = 0;
    stringSets.columns = strings.map(s => { const idx = order.slice(p, p + s.idx.length).map(q => q.i); p += s.idx.length; return { id: s.id, ids: idx.map(i => mods[i].id), idx, peakW: s.peakW }; }); }
  const N = new THREE.Vector3(...A.normal).normalize();
  const tiltCos = N.z, albedo = MODEL.albedo ?? 0.2, losses = MODEL.systemLosses ?? 0.08, gamma = MOD.tempCoeffPmaxPerK ?? -0.0034, noct = MOD.noctC ?? 44;
  // ---------- the module's electrical data: from the data where it has it, else typical values of a 420 Wp half-cut module (listed in PV_ASSUMPTIONS) ----------
  const PVE = (() => {
    const wp = MOD.wp ?? 420, vmp = MOD.vmpV ?? 31.8, voc = MOD.vocV ?? 37.6, isc = MOD.iscA ?? 14, nSub = MOD.bypassDiodes ?? 3, alpha = MOD.tempCoeffIscPerK ?? 0.0005, vd = MOD.bypassDiodeDropV ?? 0.5;
    const imp = wp / vmp, s = imp / isc, vmpS = vmp / nSub, k0 = vmpS * (1 - s) / s, v0 = vmpS - k0 * Math.log(1 - s);   // V(I) = v0 + k0 ln(1 - I/Isc): MPP exact at (Imp, Vmp / nSub)
    return { wp, vmp, voc, isc, imp, nSub, alpha, vd, s, vmpS, k0, v0, vocSub: v0, cells: MOD.cells ?? 108 };
  })();
  const VD = PVE.vd, ALPHA = PVE.alpha;
  const MPPT_V = INV.mpptVoltageRangeV || [120, 550], MPPT_IMAX = INV.maxInputCurrentPerMpptA ?? 16;
  const EFF_OPT = 0.985, EFF_MICRO = 0.965, MICRO_VA = 400;
  const PV_ASSUMPTIONS = [
    { id: 'pv-diodes', what: { en: 'Bypass diodes per module', es: 'Diodos de paso por módulo', de: 'Bypassdioden je Modul' }, value: PVE.nSub, unit: '', source: MOD.bypassDiodes != null ? 'data' : 'assumed', note: { en: 'Half-cut 108-cell module in portrait: three substrings, each a vertical third of the module and its full height. Not in the data: a field to add (pv.module.bypassDiodes, cells).', es: 'Módulo de 108 semiceldas en vertical: tres subcadenas, cada una un tercio vertical del módulo y toda su altura. No está en los datos: campo por añadir (pv.module.bypassDiodes, cells).', de: 'Halbzellenmodul mit 108 Zellen im Hochformat: drei Substrings, je ein senkrechtes Drittel des Moduls über die ganze Höhe. Nicht in den Daten: Feld zu ergänzen (pv.module.bypassDiodes, cells).' } },
    { id: 'pv-diode-drop', what: { en: 'Voltage across a conducting bypass diode', es: 'Tensión en un diodo de paso que conduce', de: 'Spannung an einer leitenden Bypassdiode' }, value: VD, unit: 'V', source: 'assumed', note: { en: 'Typical Schottky diode; the substring is -0.5 V while it is bypassed.', es: 'Diodo Schottky típico; la subcadena queda a -0,5 V mientras está en derivación.', de: 'Typische Schottky-Diode; der Substring liegt bei -0,5 V, solange er überbrückt ist.' } },
    { id: 'pv-isc-coeff', what: { en: 'Temperature coefficient of Isc', es: 'Coeficiente de temperatura de Isc', de: 'Temperaturkoeffizient von Isc' }, value: ALPHA, unit: '/K', source: MOD.tempCoeffIscPerK != null ? 'data' : 'assumed', note: { en: 'Typical +0.05 %/K; the voltage coefficient follows from the data\'s -0.34 %/K for Pmax.', es: 'Típico +0,05 %/K; el coeficiente de tensión se deduce del -0,34 %/K de Pmax de los datos.', de: 'Typisch +0,05 %/K; der Spannungskoeffizient folgt aus den -0,34 %/K für Pmax der Daten.' } },
    { id: 'pv-mppt-window', what: { en: 'MPPT voltage window of the inverter', es: 'Ventana de tensión MPPT del inversor', de: 'MPPT-Spannungsbereich des Wechselrichters' }, value: MPPT_V.join(' to '), unit: 'V', source: INV.mpptVoltageRangeV ? 'data' : 'assumed', note: { en: 'From the data (mpptVoltageRangeV); a string under the lower limit produces nothing, over the upper limit it is not allowed.', es: 'De los datos (mpptVoltageRangeV); una cadena por debajo del límite inferior no produce nada y por encima del superior no está permitida.', de: 'Aus den Daten (mpptVoltageRangeV); ein String unter der unteren Grenze liefert nichts, über der oberen ist er unzulässig.' } },
    { id: 'pv-optimiser-eff', what: { en: 'Module optimiser efficiency', es: 'Rendimiento del optimizador de módulo', de: 'Wirkungsgrad des Modul-Optimierers' }, value: EFF_OPT, unit: '', source: 'assumed', note: { en: 'Typical DC-DC stage, 98.5 %. Not in the data.', es: 'Etapa CC-CC típica, 98,5 %. No está en los datos.', de: 'Typische DC-DC-Stufe, 98,5 %. Nicht in den Daten.' } },
    { id: 'pv-micro-eff', what: { en: 'Micro-inverter efficiency and AC limit', es: 'Rendimiento y límite de CA del microinversor', de: 'Wirkungsgrad und AC-Grenze des Mikrowechselrichters' }, value: EFF_MICRO + ' / ' + MICRO_VA, unit: '/ VA', source: 'assumed', note: { en: 'Typical weighted efficiency 96.5 %, 400 VA per module. Not in the data.', es: 'Rendimiento ponderado típico 96,5 %, 400 VA por módulo. No está en los datos.', de: 'Typischer gewichteter Wirkungsgrad 96,5 %, 400 VA je Modul. Nicht in den Daten.' } },
  ];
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
    pool: 'season',   // the swimming pool's load group (pool.js, data energy.loads.pool): in season (May to September), all year, or off
    strings: Object.fromEntries(strings.map(s => [s.id, true])), batteryScale: 1, tariff: 'flat', persons: LOADS.persons || 4, treesShade: true, houseRays: true, useThermal: true, date: null,
    skyView: true, wiring: 'designed', stringing: 'rows', mpptGlobal: true, mpptWindow: true, mpptCurrentLimit: false, treeHeightM: null, optimiserEta: EFF_OPT, microEta: EFF_MICRO, microLimitW: MICRO_VA,
    snowOnModules: false,   // a what-if, off by default: snow on the glass takes the share weather.js snowCoverOf gives for the hour's snow depth on the ground (the cover the 3D view draws) off the irradiance of every module; weather source only (the typical climate has no snow)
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
    if (sunCache.size > 420) sunCache.clear(); sunCache.set(key, v); return v;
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

  // ---------- shade casters ----------
  // A caster is an ellipsoid ('e': x, y, z, ax = horizontal and az = vertical semi-axis), a box ('b': min, max) or a vertical cylinder ('c': x, y, r, z0, z1), all in the
  // model frame, with a bounding sphere (cx, cy, cz, r) for the quick cull. The trees of the scenery and the obstacles added with addObstacle() are casters alike.
  // The trees are the ones scenery.js plants, as the solids its geometry is made of (the numbers are those of buildGeometries() there, in the unit tree, scaled by the
  // instance): treeA is three overlapping rounded blobs (ellipsoids, a tenth flatter than wide), treeB three stacked cones. The trunks are too thin to shade a panel.
  const TREE_PRIMS = {
    treeA: [{ t: 'e', p: [0, 0, 2.7], r: [1.35, 1.215] }, { t: 'e', p: [0.55, 0.2, 3.5], r: [1.0, 0.9] }, { t: 'e', p: [-0.5, -0.25, 3.2], r: [0.95, 0.855] }],
    treeB: [{ t: 'k', z0: 0.9, h: 2.0, r: 1.45 }, { t: 'k', z0: 2.2, h: 1.8, r: 1.15 }, { t: 'k', z0: 3.5, h: 1.6, r: 0.8 }],
  };
  let crowns = null, crownKey = '';
  function treeCrowns() {   // the solids of every tree near the house, in the model frame
    const sc = app.scenery; if (!sc || !sc.on()) return [];
    const key = String(sc.get().trees && sc.get().trees.total) + '|' + (app.land && app.land.rev ? app.land.rev() : ''); if (crowns && key === crownKey) return crowns;   // the land layer (growth, the foliage of the day) changes the crowns: its revision is part of the key
    crowns = []; crownKey = key; const M = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), sc3 = new THREE.Vector3(), v = new THREE.Vector3(), hb = app.houseBox, c = hb.getCenter(new THREE.Vector3());
    for (const name of Object.keys(TREE_PRIMS)) {
      const im = app.scene.getObjectByName(name); if (!im || !im.isInstancedMesh) continue;
      for (let i = 0; i < im.count; i++) {
        im.getMatrixAt(i, M); M.decompose(p, q, sc3); if (Math.hypot(p.x - c.x, p.y - c.y) > 45) continue; const s = sc3.y;
        const light = app.land && app.land.treeLight ? app.land.treeLight(name, i) : undefined;   // the light this crown lets through (leaf fraction, land layer): shade weighs by 1 - light
        for (const pr of TREE_PRIMS[name]) {
          if (pr.t === 'e') { v.set(pr.p[0], pr.p[1], pr.p[2]).applyMatrix4(M); crowns.push({ t: 'e', tree: true, light, x: v.x, y: v.y, z: v.z, ax: pr.r[0] * s, az: pr.r[1] * s, cx: v.x, cy: v.y, cz: v.z, r: Math.max(pr.r[0], pr.r[1]) * s }); }
          else { const z0 = p.z + pr.z0 * s, zt = z0 + pr.h * s, rb = pr.r * s; crowns.push({ t: 'k', tree: true, light, x: p.x, y: p.y, z0, zt, rb, cx: p.x, cy: p.y, cz: (z0 + zt) / 2, r: Math.hypot(rb, (zt - z0) / 2) }); }
        }
      }
    }
    return crowns;
  }
  function hitK(c, o, d) {   // a cone with its axis vertical, apex up: the lateral surface (a hit where the ray is between the base and the apex) and the base disc
    const h = c.zt - c.z0, k = c.rb / h, ox = o.x - c.x, oy = o.y - c.y, a0 = c.zt - o.z, A = d.x * d.x + d.y * d.y - k * k * d.z * d.z, B = 2 * (ox * d.x + oy * d.y + k * k * a0 * d.z), C = ox * ox + oy * oy - k * k * a0 * a0;
    const ok = t => { if (!(t > 0)) return false; const w = a0 - t * d.z; return w >= 0 && w <= h; };
    if (Math.abs(A) < 1e-12) { if (Math.abs(B) > 1e-12 && ok(-C / B)) return true; }
    else { const disc = B * B - 4 * A * C; if (disc >= 0) { const sq = Math.sqrt(disc); if (ok((-B - sq) / (2 * A)) || ok((-B + sq) / (2 * A))) return true; } }
    if (Math.abs(d.z) > 1e-12) { const t = (c.z0 - o.z) / d.z; if (t > 0) { const x = ox + t * d.x, y = oy + t * d.y; if (x * x + y * y <= c.rb * c.rb) return true; } }
    return false;
  }
  function hitE(c, o, d) {
    const ox = (o.x - c.x) / c.ax, oy = (o.y - c.y) / c.ax, oz = (o.z - c.z) / c.az, dx = d.x / c.ax, dy = d.y / c.ax, dz = d.z / c.az;
    const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k;
    if (disc <= 0) return false; return (-b + Math.sqrt(disc)) / a > 0;
  }
  function hitB(b, o, d) {   // slab method
    let t0 = -1e9, t1 = 1e9;
    const ax = (p, dd, lo, hi) => { if (Math.abs(dd) < 1e-12) return p >= lo && p <= hi; let a = (lo - p) / dd, c = (hi - p) / dd; if (a > c) { const q = a; a = c; c = q; } if (a > t0) t0 = a; if (c < t1) t1 = c; return t0 <= t1; };
    return ax(o.x, d.x, b.min[0], b.max[0]) && ax(o.y, d.y, b.min[1], b.max[1]) && ax(o.z, d.z, b.min[2], b.max[2]) && t1 > 0;
  }
  function hitC(c, o, d) {
    const ox = o.x - c.x, oy = o.y - c.y, a = d.x * d.x + d.y * d.y; let t0 = -1e9, t1 = 1e9;
    if (a < 1e-12) { if (ox * ox + oy * oy > c.rc * c.rc) return false; }
    else { const b = ox * d.x + oy * d.y, k = ox * ox + oy * oy - c.rc * c.rc, disc = b * b - a * k; if (disc <= 0) return false; const sq = Math.sqrt(disc); t0 = (-b - sq) / a; t1 = (-b + sq) / a; }
    if (Math.abs(d.z) < 1e-12) { if (o.z < c.z0 || o.z > c.z1) return false; }
    else { let a2 = (c.z0 - o.z) / d.z, b2 = (c.z1 - o.z) / d.z; if (a2 > b2) { const q = a2; a2 = b2; b2 = q; } if (a2 > t0) t0 = a2; if (b2 < t1) t1 = b2; }
    return t0 <= t1 && t1 > 0;
  }
  const hitsShape = (c, o, d) => (c.t === 'e' ? hitE(c, o, d) : c.t === 'k' ? hitK(c, o, d) : c.t === 'b' ? hitB(c, o, d) : hitC(c, o, d));
  const obstacles = []; let obsSeq = 0, obsRev = 0;
  function normShape(s) {
    if (s && s.object && s.object.isObject3D) { s.object.updateWorldMatrix(true, true); const b = new THREE.Box3().setFromObject(s.object); s = { type: 'box', min: b.min.toArray(), max: b.max.toArray() }; }
    const t = String((s && s.type) || 'ellipsoid'), num = v => (v === undefined || v === null || v === '' ? NaN : +v);
    if (t === 'ellipsoid') {
      const x = num(s.x), y = num(s.y), z = num(s.z), ax = num(s.ax ?? s.rx ?? s.r), az = num(s.az ?? s.rz ?? s.ax ?? s.rx ?? s.r);
      if (![x, y, z, ax, az].every(Number.isFinite) || !(ax > 0) || !(az > 0)) throw new Error('An ellipsoid obstacle needs x, y, z (its centre in the model frame, m) and ax, az (horizontal and vertical semi-axes, m).');
      return { t: 'e', x, y, z, ax, az, cx: x, cy: y, cz: z, r: Math.max(ax, az) };
    }
    if (t === 'box') {
      const mn = s.min, mx = s.max; if (!Array.isArray(mn) || !Array.isArray(mx) || mn.length !== 3 || mx.length !== 3 || mn.some((v, i) => !(num(v) < num(mx[i])))) throw new Error('A box obstacle needs min [x, y, z] and max [x, y, z] (model frame, m) with min below max.');
      const min = mn.map(Number), max = mx.map(Number); return { t: 'b', min, max, cx: (min[0] + max[0]) / 2, cy: (min[1] + max[1]) / 2, cz: (min[2] + max[2]) / 2, r: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2 };
    }
    if (t === 'cylinder') {
      const x = num(s.x), y = num(s.y), r = num(s.r), z0 = num(s.z0), z1 = num(s.z1);
      if (![x, y, r, z0, z1].every(Number.isFinite) || !(r > 0) || !(z1 > z0)) throw new Error('A cylinder obstacle needs x, y (its axis), r (radius), z0 and z1 (bottom and top), all in m, the model frame.');
      return { t: 'c', x, y, rc: r, z0, z1, cx: x, cy: y, cz: (z0 + z1) / 2, r: Math.hypot(r, (z1 - z0) / 2) };
    }
    throw new Error('Obstacle types: ellipsoid, box, cylinder (or { object } with a three.js object, taken as its bounding box).');
  }
  function geometryChanged(why) { obsRev++; shadeCache.clear(); baseCache.clear(); rev++; lastYear = null; later(why); }
  // the future chimney, a mast, a neighbour's wall: anything that casts shade on the array. Returns its id.
  function addObstacle(shape, label) { const o = normShape(shape); o.id = 'obstacle-' + (++obsSeq); o.label = label || (shape && shape.label) || o.id; obstacles.push(o); geometryChanged('obstacle'); return o.id; }
  function removeObstacle(id) { const i = obstacles.findIndex(o => o.id === id); if (i < 0) return false; obstacles.splice(i, 1); geometryChanged('obstacle'); return true; }
  function clearObstacles() { const n = obstacles.length; if (n) { obstacles.length = 0; geometryChanged('obstacle'); } return n; }
  function casters(treesOn, hMax) {   // the trees (their crowns scaled in height when trimmed to hMax metres: for the shading test only) and the obstacles
    const out = [];
    if (treesOn) { let top = 0; if (hMax != null) for (const c of treeCrowns()) top = Math.max(top, c.t === 'e' ? c.z + c.az : c.zt); const k = hMax != null && top > hMax ? hMax / top : 1;   // trimmed: every crown squashed in height so that the tallest top is at hMax
      for (const c of treeCrowns()) out.push(k === 1 ? c : c.t === 'e' ? { ...c, z: c.z * k, az: c.az * k, cz: c.cz * k, r: Math.max(c.ax, c.az * k) } : { ...c, z0: c.z0 * k, zt: c.zt * k, cz: c.cz * k, r: Math.hypot(c.rb, (c.zt - c.z0) * k / 2) }); }
    for (const o of obstacles) out.push(o);
    return out;
  }
  // ---------- the geometry of the array and its sample points ----------
  const hash = (a, b, c, d) => { let h = Math.imul(a + 1, 73856093) ^ Math.imul(b + 1, 19349663) ^ Math.imul(c + 1, 83492791) ^ Math.imul(d + 1, 40503); h = Math.imul(h ^ (h >>> 13), 0x5bd1e995); h ^= h >>> 15; return ((h >>> 0) % 10007) / 10007; };
  const PU = 3, PV = 4;   // 3 across x 4 down in each substring: 12 points, jittered deterministically inside their cells
  const samples = mods.map((m, mi) => {
    const [c0, c1, , c3] = m.corners, u = c1.clone().sub(c0), v = c3.clone().sub(c0), pts = [];
    for (let g = 0; g < 3; g++) for (let i = 0; i < PU; i++) for (let j = 0; j < PV; j++) {
      const fu = (g + (i + 0.2 + 0.6 * hash(mi, g, i, j)) / PU) / 3, fv = (j + 0.2 + 0.6 * hash(mi, g, i + 7, j + 3)) / PV;
      pts.push(c0.clone().addScaledVector(u, fu).addScaledVector(v, fv).addScaledVector(N, 0.1));
    }
    return { pts, ctr: m.p.clone().addScaledVector(N, 0.1), u: u.clone().normalize(), v: v.clone().normalize() };
  });
  const AC_ = mods.reduce((a, m) => a.add(m.p), new THREE.Vector3()).multiplyScalar(1 / NM), AR_ = Math.max(...mods.flatMap(m => m.corners.map(c => c.distanceTo(AC_)))) + 0.3;
  const SVF_DIRS = Array.from({ length: 96 }, (_, i) => { const q = (i + 0.5) / 96, r = Math.sqrt(q), ph = i * 2.399963; return [r * Math.cos(ph), r * Math.sin(ph), Math.sqrt(1 - q)]; });   // cosine-weighted about the plane's normal
  const svfCache = new Map();
  function skyView(cs, key) {   // per module: the share of the sky its plane sees (1 = nothing hidden), once per layout
    const k = key; let v = svfCache.get(k); if (v) return v;
    v = new Float32Array(NM).fill(1); const near = cs.filter(c => Math.hypot(c.cx - AC_.x, c.cy - AC_.y) < 80), dir = new THREE.Vector3();
    if (near.length) for (let mi = 0; mi < NM; mi++) {
      const sm = samples[mi]; let sky_ = 0, blocked = 0;
      for (const [a, b, c] of SVF_DIRS) {
        dir.set(0, 0, 0).addScaledVector(sm.u, a).addScaledVector(sm.v, b).addScaledVector(N, c); if (dir.z <= 0.02) continue;   // below the horizon: ground, not sky
        sky_++; { let w = 0; for (const cc of near) if (hitsShape(cc, sm.ctr, dir)) { const wc = cc.tree && cc.light != null ? 1 - cc.light : 1; if (wc > w) w = wc; if (w >= 1) break; } blocked += w; }
      }
      v[mi] = sky_ ? 1 - blocked / sky_ : 1;
    }
    if (svfCache.size > 20) svfCache.clear(); svfCache.set(k, v); return v;
  }
  let hTargets = null;
  const houseTargets = () => { if (hTargets) return hTargets; hTargets = []; app.nodeByGuid.forEach((n, g) => { if (n.c === 'IfcWallStandardCase' || n.c === 'IfcSlab') { const o = app.meshByGuid.get(g); if (o) hTargets.push(o); } }); app.house.updateMatrixWorld(true); return hTargets; };
  const ray = new THREE.Raycaster();
  const houseBlocked = (o, d) => { const tg = houseTargets(); ray.set(o, d); ray.far = 120; const run = () => ray.intersectObjects(tg, true).length > 0; return app.section ? app.section.noFilter(run) : run(); };
  const shadeCache = new Map();
  const casterSig = cs => cs.length + ':' + cs.reduce((a, c) => a + c.cx * 3.1 + c.cy * 1.7 + c.cz * 0.9 + c.r + (c.light != null ? c.light * 5.3 : 0), 0).toFixed(3);
  // the fraction of each bypass substring that does not see the beam, [step][module][substring], and the sky-view factor of each module
  function shading(date, sun, trees, house, hMax) {
    const cs = casters(trees, hMax), sig = casterSig(cs), key = [date, northKey(), sig, house ? 'H' : '-', obsRev].join('|');
    let v = shadeCache.get(key); if (v) return v;
    const t0 = performance.now(), f = new Float32Array(NS * NM * 3), svf = skyView(cs, northKey() + '|' + sig), D = 12;
    for (let s = 0; s < NS; s++) {
      if (sun.el[s] <= 0.5) continue; const d = sun.dir[s];
      if (N.dot(d) <= 0.01) { f.fill(1, s * NM * 3, (s + 1) * NM * 3); continue; }   // the sun is behind the plane: no beam anyway
      const live = [];   // casters that can reach the array on the way to the sun
      for (const c of cs) { const dx = c.cx - AC_.x, dy = c.cy - AC_.y, dz = c.cz - AC_.z, along = dx * d.x + dy * d.y + dz * d.z, rr = c.r + AR_; if (along < -rr) continue; if (dx * dx + dy * dy + dz * dz - along * along > rr * rr) continue; live.push(c); }
      for (let mi = 0; mi < NM; mi++) {
        const sm = samples[mi], b = (s * NM + mi) * 3;
        if (house && houseBlocked(sm.ctr, d)) { f[b] = f[b + 1] = f[b + 2] = 1; continue; }
        if (!live.length) continue;
        for (let g = 0; g < 3; g++) { let n = 0; for (let k = 0; k < D; k++) { const o = sm.pts[g * D + k]; let w = 0; for (const c of live) if (hitsShape(c, o, d)) { const wc = c.tree && c.light != null ? 1 - c.light : 1; if (wc > w) w = wc; if (w >= 1) break; } n += w; } f[b + g] = n / D; }
      }
    }
    v = { f, svf, ms: performance.now() - t0, casters: cs.length }; if (shadeCache.size > 40) shadeCache.clear(); shadeCache.set(key, v); return v;
  }

  // ---------- the substring curve, the string and the MPPT ----------
  // Substring (a third of a module): current source Isc_s = Isc G/1000 (1 + a dT), voltage V(I) = v0 + k ln(1 - I / Isc_s) (v0, k scaled so that Pmax follows gamma),
  // clamped at the diode drop; at I >= Isc_s the substring is bypassed (V = -VD). Substrings of equal irradiance (1.2 % bins) are one cluster with a count.
  const keyOf = G => (G < 2 ? -1000 : Math.round(Math.log(G) * 40));   // bins of 2.5 %
  function addTo(cl, key, G, T, ref) {
    let c = null; for (let q = 0; q < cl.length; q++) if (cl[q].key === key) { c = cl[q]; break; }
    if (!c) { c = { key, n: 0, sg: 0, st: 0, gmin: 1e9, ref: -1, isc: 0, v0: 0, k: 0, G: 0, imp: 0 }; cl.push(c); }
    c.n++; c.sg += G; c.st += T; if (G < c.gmin) { c.gmin = G; c.ref = ref; }
  }
  function finishCl(cl) {
    for (const c of cl) { const dT = c.st / c.n - 25, vf = (1 + gamma * dT) / (1 + ALPHA * dT); c.G = c.sg / c.n; c.isc = PVE.isc * c.G / 1000 * (1 + ALPHA * dT); c.v0 = PVE.v0 * vf; c.k = PVE.k0 * vf; c.imp = c.isc * PVE.s; }
    return cl.length > 1 ? cl.sort((a, b) => a.isc - b.isc) : cl;
  }
  const makeCl = items => { const cl = []; for (const [G, T, ref] of items) addTo(cl, keyOf(G), G, T, ref); return finishCl(cl); };   // items: [G, T, ref]
  const clOfModules = (idx, subG, modT, s, subK) => { const cl = []; for (const mi of idx) { const T = modT[s * NM + mi], b = (s * NM + mi) * 3; for (let g = 0; g < 3; g++) addTo(cl, subK ? subK[b + g] : keyOf(subG[b + g]), subG[b + g], T, mi * 3 + g); } return finishCl(cl); };
  const subV = (c, I) => { if (I >= c.isc) return -VD; const v = c.v0 + c.k * Math.log(1 - I / c.isc); return v < -VD ? -VD : v; };
  const strV = (cl, I) => { let v = 0; for (let i = 0; i < cl.length; i++) v += cl[i].n * subV(cl[i], I); return v; };
  // one MPPT on one string: the global maximum over the intervals between the substrings' Isc (global = false: the first, highest-voltage maximum, as a tracker
  // that starts at open circuit and climbs would find), inside the voltage window (vmin) and the input current limit (imax). null: nothing to give.
  // voltage of the string and the slope of its power, on the interval j (substrings of the clusters before j are bypassed)
  function segF(cl, j, nb, I) { let v = -VD * nb; for (let i = j; i < cl.length; i++) { const c = cl[i]; v += c.n * (c.v0 + c.k * Math.log(1 - I / c.isc)); } return v; }
  function segDP(cl, j, nb, I) { let v = -VD * nb, d = 0; for (let i = j; i < cl.length; i++) { const c = cl[i]; v += c.n * (c.v0 + c.k * Math.log(1 - I / c.isc)); d += c.n * c.k / (c.isc - I); } return v - I * d; }
  function segNewton(cl, j, nb, lo, hi) {   // the maximum of I f(I) on [lo, hi]: the root of its slope, Newton inside a bracket
    let a = lo, b = hi, I = (lo + hi) / 2;
    for (let q = 0; q < 40; q++) {
      let v = -VD * nb, d1 = 0, d2 = 0;
      for (let i = j; i < cl.length; i++) { const c = cl[i], r = c.isc - I; v += c.n * (c.v0 + c.k * Math.log(1 - I / c.isc)); d1 += c.n * c.k / r; d2 += c.n * c.k / (r * r); }
      const dP = v - I * d1, ddP = -2 * d1 - I * d2; if (dP > 0) a = I; else b = I;
      let nI = I - dP / ddP; if (!(nI > a && nI < b)) nI = (a + b) / 2;
      if (Math.abs(nI - I) < 1e-9 || b - a < 1e-9) { I = nI; break; } I = nI;
    }
    return I;
  }
  function mppt(cl, vmin, imax, global) {
    const m = cl.length; if (!m) return null;
    if (m === 1) {   // all substrings alike: the maximum is the data's own point, in closed form
      const c = cl[0], I = c.imp, V = c.n * (c.v0 + c.k * Math.log(1 - PVE.s));
      if (V >= vmin && I <= imax && I * V > 0) return { I, V, P: I * V, j: 0 };
    }
    let best = null; const ord = [], ub = [];
    for (let j = 0; j < m; j++) {   // an upper bound of each interval's power: its highest current at its highest voltage; the best bounds are tried first
      const lo = j ? cl[j - 1].isc : 0, hi = Math.min(cl[j].isc * (1 - 1e-7), imax); if (!(hi > lo + 1e-9)) continue;
      let nb = 0; for (let i = 0; i < j; i++) nb += cl[i].n;
      const f0 = segF(cl, j, nb, lo); if (f0 < vmin) continue; ub[j] = hi * f0; ord.push(j);
    }
    if (global) ord.sort((a, b) => ub[b] - ub[a]);
    for (const j of ord) {
      if (best && ub[j] <= best.P) break;
      const lo = j ? cl[j - 1].isc : 0, hi = Math.min(cl[j].isc * (1 - 1e-7), imax); let nb = 0; for (let i = 0; i < j; i++) nb += cl[i].n;
      let I; if (segDP(cl, j, nb, lo) <= 0) I = lo; else if (segDP(cl, j, nb, hi) >= 0) I = hi; else I = segNewton(cl, j, nb, lo, hi);
      let V = segF(cl, j, nb, I);
      if (V < vmin) { let a = lo, b = I; for (let q = 0; q < 24; q++) { const mid = (a + b) / 2; if (segF(cl, j, nb, mid) >= vmin) a = mid; else b = mid; } I = a; V = segF(cl, j, nb, I); }
      const P = I * V; if (!(P > 0)) continue;
      if (!best || P > best.P) best = { I, V, P, j };
      if (!global) break;
    }
    return best;
  }
  // the current of a string held at the voltage V: the largest I with V_string(I) >= V (Newton inside a bracket; V_string falls with I)
  function strI(cl, V, I0) {
    if (strV(cl, 0) < V) return 0; let lo = 0, hi = cl[cl.length - 1].isc; if (!(hi > 0)) return 0;
    let I = I0 > lo && I0 < hi ? I0 : hi * 0.9;
    const vAt = x => { let v = 0; for (let i = 0; i < cl.length; i++) { const c = cl[i]; v += c.n * subV(c, x); } return v; };
    for (let q = 0; q < 60; q++) {
      let v = 0, d1 = 0; for (let i = 0; i < cl.length; i++) { const c = cl[i]; if (I >= c.isc) v -= c.n * VD; else { v += c.n * Math.max(-VD, c.v0 + c.k * Math.log(1 - I / c.isc)); d1 += c.n * c.k / (c.isc - I); } }
      if (v >= V) lo = I; else hi = I;
      let nI = d1 > 0 ? I + (v - V) / d1 : (lo + hi) / 2; if (!(nI > lo && nI < hi)) nI = (lo + hi) / 2;
      if (Math.abs(nI - I) < 1e-9 || hi - lo < 1e-9) { I = nI; break; } I = nI;
    }
    return vAt(I) >= V - 1e-3 ? Math.max(0, I) : lo;   // never above what the voltage allows
  }
  // strings on ONE MPPT: a common voltage, the current of each string at that voltage (string diodes: a string under that voltage gives nothing, no reverse current)
  function mpptParallel(cls, vmin, imax, global) {
    const guess = cls.map(() => 0), tot = V => { let t = 0; for (let q = 0; q < cls.length; q++) { const i = strI(cls[q], V, guess[q]); guess[q] = i; t += i; } return t; };
    let vtop = 0; for (const cl of cls) vtop = Math.max(vtop, strV(cl, 0)); let vlo = vmin; if (!(vtop > vlo)) return null;
    if (Number.isFinite(imax) && imax < 1e8 && tot(vlo) > imax) { let a = vlo, b = vtop; for (let q = 0; q < 24; q++) { const mid = (a + b) / 2; if (tot(mid) > imax) a = mid; else b = mid; } vlo = b; }
    const K = 24, Vs = [], Ps = []; for (let k = 0; k < K; k++) { const V = vtop - (vtop - vlo) * k / (K - 1); Vs.push(V); Ps.push(V * tot(V)); }
    let kb = 0; if (global) { for (let k = 1; k < K; k++) if (Ps[k] > Ps[kb]) kb = k; } else { while (kb + 1 < K && Ps[kb + 1] > Ps[kb]) kb++; }
    let a = Vs[Math.min(kb + 1, K - 1)], b = Vs[Math.max(kb - 1, 0)], bestV = Vs[kb], bestP = Ps[kb];
    const g = 0.6180339887; let x1 = b - g * (b - a), x2 = a + g * (b - a), f1 = x1 * tot(x1), f2 = x2 * tot(x2);   // golden section, one new evaluation a step
    for (let q = 0; q < 16; q++) {
      if (f1 > bestP) { bestP = f1; bestV = x1; } if (f2 > bestP) { bestP = f2; bestV = x2; }
      if (f1 < f2) { a = x1; x1 = x2; f1 = f2; x2 = a + g * (b - a); f2 = x2 * tot(x2); } else { b = x2; x2 = x1; f2 = f1; x1 = b - g * (b - a); f1 = x1 * tot(x1); }
    }
    return bestP > 0 ? { V: bestV, P: bestP, I: bestP / bestV } : null;
  }
  // a module on its own MPPT (optimiser, micro-inverter, or the bound every wiring is measured against)
  function solveModule(subG, modT, s, mi, subK) {
    const b = (s * NM + mi) * 3, T = modT[s * NM + mi], g0 = subG[b], g1 = subG[b + 1], g2 = subG[b + 2];
    if (Math.abs(g0 - g1) < 0.5 && Math.abs(g0 - g2) < 0.5) { const G = (g0 + g1 + g2) / 3, dT = T - 25; return { P: PVE.wp * G / 1000 * (1 + gamma * dT), I: PVE.imp * G / 1000 * (1 + ALPHA * dT), cl: null }; }
    const cl = clOfModules([mi], subG, modT, s, subK), r = mppt(cl, -1e9, 1e9, true); return r ? { P: r.P, I: r.I, cl } : { P: 0, I: 0, cl };
  }
  // a module or string alone: what the tests and the tab's curves use (G in W/m2 per substring, T cell temperature)
  const electrical = {
    constants: () => ({ ...PVE, vd: VD, window: MPPT_V.slice(), imaxMppt: MPPT_IMAX }),
    module: (G3, T = 25, o = {}) => { const cl = makeCl(G3.map((G, g) => [G, T, g])), r = mppt(cl, -1e9, 1e9, o.global !== false); return r ? { P: r.P, I: r.I, V: r.V, bypassed: G3.filter((_, g) => r.I >= cl.find(c => c.key === keyOf(G3[g])).isc).length } : { P: 0, I: 0, V: 0, bypassed: 0 }; },
    // a string: Gs = irradiance of each substring in series order; options: global, window ([vmin] false = none), imax
    string: (Gs, T = 25, o = {}) => { const cl = makeCl(Gs.map((G, g) => [G, T, g])), vmin = o.window === false ? -1e9 : MPPT_V[0], r = mppt(cl, vmin, o.imax ?? 1e9, o.global !== false); if (!r) return { P: 0, I: 0, V: 0, bypassed: 0, limiter: -1 }; return { P: r.P, I: r.I, V: r.V, bypassed: Gs.filter(G => r.I >= cl.find(c => c.key === keyOf(G)).isc).length }; },
    parallel: (strGs, T = 25, o = {}) => { const cls = strGs.map(Gs => makeCl(Gs.map((G, g) => [G, T, g]))), r = mpptParallel(cls, o.window === false ? -1e9 : MPPT_V[0], o.imax ?? 1e9, o.global !== false); return r || { P: 0, I: 0, V: 0 }; },
  };

  // ---------- the wirings ----------
  const WIRING_TEXT = {
    designed: 'As designed: 3 series strings, one MPPT each', parallel: '3 strings in parallel on one MPPT', optimisers: 'Module optimisers', micro: 'Micro-inverters', long: 'One string of 24',
  };
  function wirings() {
    const vocAll = NM * PVE.voc, vocN = vocAll.toFixed(0), longOk = vocAll <= MPPT_V[1];
    return [
      { id: 'designed', enabled: true, reason: null },
      { id: 'parallel', enabled: true, reason: null, note: strings.length * PVE.imp > MPPT_IMAX ? { n: strings.length, i: (strings.length * PVE.imp).toFixed(1), lim: MPPT_IMAX } : null },
      { id: 'optimisers', enabled: true, reason: null },
      { id: 'micro', enabled: true, reason: null },
      { id: 'long', enabled: longOk, reason: longOk ? null : { n: NM, voc: vocN, max: MPPT_V[1] } },
    ].map(w => ({ ...w, label: WIRING_TEXT[w.id], reasonText: w.reason ? `${w.reason.n} modules in series: open-circuit voltage ${w.reason.voc} V is over the inverter's ${w.reason.max} V input limit` : null }));
  }

  // ---------- PV production for a day ----------
  // returns per step AC power (W), the DC power, the mean plane irradiance, the mean shaded share, per-module irradiance (W/m2), and the array state (arr)
  function pvDay(date, o, shadeDate) {
    const sun = sunDay(date), sk = sky(date, sun), ta = tOut(date), set = stringSets[o.stringing] || stringSets.rows, active = set.filter(s => o.strings[s.id] !== false);
    const wiring = o.wiring === 'long' ? 'designed' : (o.wiring || 'designed');
    const sh = o.shade ? shading(shadeDate || date, shadeDate ? sunDay(shadeDate) : sun, o.treesShade, o.houseRays, o.treeHeightM) : null;   // a day of the weather year borrows the shading of its month's middle day
    const nS = set.length, ac = new Float32Array(NS), dc = new Float32Array(NS), poa = new Float32Array(NS), unshaded = new Float32Array(NS), shadeMean = new Float32Array(NS), clip = new Float32Array(NS);
    const modG = new Float32Array(NS * NM), subG = new Float32Array(NS * NM * 3), subK = new Int16Array(NS * NM * 3), modT = new Float32Array(NS * NM).fill(25), modP = new Float32Array(NS * NM), modI = new Float32Array(NS * NM), st8 = new Uint8Array(NS * NM * 3);
    const strIa = new Float32Array(NS * nS), strVa = new Float32Array(NS * nS), strPa = new Float32Array(NS * nS), strLim = new Int16Array(NS * nS).fill(-1), strNb = new Uint8Array(NS * nS), strOn = new Uint8Array(NS * nS);
    const lossShade = new Float32Array(NS), lossMis = new Float32Array(NS), lossConv = new Float32Array(NS), bound = new Float32Array(NS), pot = new Float32Array(NS), nByp = new Uint16Array(NS);
    const Pr = INV.ratedAcKw * 1000, Pmax = INV.maxDcKw * 1000, kT = (noct - 20) / 800, keep = 1 - losses;
    const isAct = new Uint8Array(NM); for (const s_ of active) for (const mi of s_.idx) isAct[mi] = 1;
    const vmin = o.mpptWindow === false ? -1e9 : MPPT_V[0], imax = o.mpptCurrentLimit ? MPPT_IMAX : 1e9, glob = o.mpptGlobal !== false;
    const etaO = o.optimiserEta ?? EFF_OPT, etaM = o.microEta ?? EFF_MICRO, limM = o.microLimitW ?? MICRO_VA;
    const stats = { lossShadeKwh: 0, lossMismatchKwh: 0, lossConvKwh: 0, dcKwh: 0, boundKwh: 0, potKwh: 0, bypassSubHours: 0, bypassAnyHours: 0 };
    // what a set of modules working at current I is doing, written per substring: 0 normal, 1 bypassed, 2 held back by the string current, 3 the substring that limits it
    const lite = !!o.lite;   // the year run: only the count of bypassed substrings is kept, not the state of each one
    const apply = (s, idx, cl, I, ki) => {
      if (lite) { let nb = 0; for (const c of cl) if (I >= c.isc) nb += c.n; if (ki >= 0) strNb[s * nS + ki] = nb; return nb; }
      let jl = -1, mx = 0; for (let i = 0; i < cl.length; i++) if (cl[i].isc > I) { if (jl < 0) jl = i; mx = Math.max(mx, cl[i].isc); }
      const limiting = jl >= 0 && (mx - cl[jl].isc) / mx > 0.03; let nb = 0;
      for (const mi of idx) {
        let pm = 0;
        for (let g = 0; g < 3; g++) {
          const k = (s * NM + mi) * 3 + g, key = subK[k]; let c = null; for (let q = 0; q < cl.length; q++) if (cl[q].key === key) { c = cl[q]; break; }
          if (I >= c.isc) { st8[k] = 1; nb++; pm -= VD * I; }
          else { pm += I * (c.v0 + c.k * Math.log(1 - I / c.isc)); st8[k] = limiting && c === cl[jl] ? 3 : I < 0.9 * c.imp ? 2 : 0; }
        }
        modP[s * NM + mi] = pm * keep; modI[s * NM + mi] = I;
      }
      if (ki >= 0) { strNb[s * nS + ki] = nb; strLim[s * nS + ki] = limiting ? cl[jl].ref : -1; }
      return nb;
    };
    const W_ = o.snowOnModules ? wx() : null, snowK = s => (W_ && W_.snowCover ? 1 - W_.snowCover(date, (s + 0.5) * DT) : 1);   // the what-if "snow on the modules": 1 - the cover of the hour
    for (let s = 0; s < NS; s++) {
      if (sun.el[s] <= 0.5) continue; const d = sun.dir[s], cosT = Math.max(0, N.dot(d)), sk_ = snowK(s);
      const dSky = sk.dhi[s] * (1 + tiltCos) / 2 * sk_, dGnd = albedo * sk.ghi[s] * (1 - tiltCos) / 2 * sk_, beam = sk.dni[s] * cosT * sk_;
      unshaded[s] = beam + dSky + dGnd; const Gun = unshaded[s], Tun = ta[s] + kT * Gun;
      let sumG = 0, shs = 0, cnt = 0;
      for (let mi = 0; mi < NM; mi++) {
        let a = 0; const svf = sh && o.skyView !== false ? sh.svf[mi] : 1;
        for (let g = 0; g < 3; g++) { const fs = sh ? sh.f[(s * NM + mi) * 3 + g] : 0, G = beam * (1 - fs) + dSky * svf + dGnd; subG[(s * NM + mi) * 3 + g] = G; subK[(s * NM + mi) * 3 + g] = keyOf(G); a += G; if (isAct[mi]) { shs += fs; cnt++; } }
        modG[s * NM + mi] = a / 3; modT[s * NM + mi] = ta[s] + kT * a / 3; if (isAct[mi]) sumG += a / 3;
      }
      const nAct = active.reduce((q, x) => q + x.idx.length, 0); poa[s] = nAct ? sumG / nAct : 0; shadeMean[s] = cnt ? shs / cnt : 0;
      if (!nAct) continue;
      // the module-level optimum: the bound every wiring is measured against, and the result of optimisers and micro-inverters
      const mm = new Array(NM); let pb = 0;
      for (let mi = 0; mi < NM; mi++) if (isAct[mi]) { const r = solveModule(subG, modT, s, mi, subK); mm[mi] = r; pb += r.P; }
      bound[s] = pb * keep; pot[s] = nAct * PVE.wp * Gun / 1000 * (1 + gamma * (Tun - 25)) * keep;
      let pdc = 0, pPre = 0, byp = 0, acMicro = 0, clipMicro = 0;
      if (wiring === 'designed') {
        active.forEach(stg => { const ki = set.indexOf(stg), cl = clOfModules(stg.idx, subG, modT, s, subK), r = mppt(cl, vmin, imax, glob);
          if (!r) { strOn[s * nS + ki] = 0; apply(s, stg.idx, cl, 0, ki); stg.idx.forEach(mi => { modP[s * NM + mi] = 0; }); byp += strNb[s * nS + ki]; return; }
          strOn[s * nS + ki] = 1; strIa[s * nS + ki] = r.I; strVa[s * nS + ki] = r.V; strPa[s * nS + ki] = r.P * keep; pdc += r.P; byp += apply(s, stg.idx, cl, r.I, ki); });
        pdc *= keep; pPre = pdc;
      } else if (wiring === 'parallel') {
        const cls = active.map(stg => clOfModules(stg.idx, subG, modT, s, subK));
        let uniform = cls.every(cl => cl.length === 1 && cl[0].n === cls[0][0].n && Math.abs(cl[0].isc - cls[0][0].isc) < 0.003 * cls[0][0].isc);
        let totI = 0, V = 0, P = 0, ok = true;
        if (uniform && (imax >= 1e8 || cls.length * cls[0][0].imp <= imax)) { const r = mppt(cls[0], vmin, imax, glob); if (r) { P = r.P * cls.length; V = r.V; totI = r.I * cls.length; cls.forEach((cl, q) => { const ki = set.indexOf(active[q]); strOn[s * nS + ki] = 1; strIa[s * nS + ki] = r.I; strVa[s * nS + ki] = r.V; strPa[s * nS + ki] = r.P * keep; byp += apply(s, active[q].idx, cl, r.I, ki); }); } else ok = false; }
        else { const r = mpptParallel(cls, vmin, imax, glob); if (r) { V = r.V; P = 0; cls.forEach((cl, q) => { const ki = set.indexOf(active[q]), Is = strI(cl, V); P += Is * V; totI += Is; strOn[s * nS + ki] = Is > 0 ? 1 : 0; strIa[s * nS + ki] = Is; strVa[s * nS + ki] = V; strPa[s * nS + ki] = Is * V * keep; byp += apply(s, active[q].idx, cl, Is, ki); }); } else ok = false; }
        if (!ok) cls.forEach((cl, q) => { byp += apply(s, active[q].idx, cl, 0, set.indexOf(active[q])); });
        pdc = P * keep; pPre = pdc;
      } else {   // optimisers, micro-inverters: every module on its own MPP
        for (let mi = 0; mi < NM; mi++) if (isAct[mi]) {
          const r = mm[mi];
          if (r.cl) byp += apply(s, [mi], r.cl, r.I, -1); else { st8[(s * NM + mi) * 3] = st8[(s * NM + mi) * 3 + 1] = st8[(s * NM + mi) * 3 + 2] = 0; modP[s * NM + mi] = r.P * keep; modI[s * NM + mi] = r.I; }
          if (wiring === 'micro') { const raw = r.P * keep * etaM, v = Math.min(raw, limM); acMicro += v; clipMicro += raw - v; }
        }
        pPre = pb * keep; pdc = wiring === 'optimisers' ? pPre * etaO : pPre;
        active.forEach(stg => { const ki = set.indexOf(stg); let pp = 0, nb = 0; for (const mi of stg.idx) { pp += modP[s * NM + mi]; for (let g = 0; g < 3; g++) if (st8[(s * NM + mi) * 3 + g] === 1) nb++; } strOn[s * nS + ki] = pp > 0 ? 1 : 0; strPa[s * nS + ki] = pp; strNb[s * nS + ki] = nb; });
      }
      nByp[s] = byp;
      let out;
      if (wiring === 'micro') { dc[s] = pPre; out = acMicro; ac[s] = Math.min(out, Pr); clip[s] = Math.max(0, out - Pr) + clipMicro; }
      else { dc[s] = pdc; const dcIn = Math.min(pdc, Pmax); out = dcIn * eta(clamp(dcIn / Pr, 0, 1.2)); ac[s] = Math.min(out, Pr); clip[s] = Math.max(0, out - Pr); }
      // the losses, in DC watts after the 8 % losses, shown as AC-equivalent: direct shade (potential - bound), mismatch (bound - what the wiring takes), conversion (optimiser / micro stage)
      const rr = dc[s] > 50 ? ac[s] / dc[s] : 0.97, conv = wiring === 'micro' ? Math.max(0, pPre - acMicro) : pPre - pdc;
      lossShade[s] = Math.max(0, pot[s] - bound[s]) * rr; lossMis[s] = Math.max(0, bound[s] - pPre) * rr; lossConv[s] = Math.max(0, conv) * rr;
      stats.lossShadeKwh += lossShade[s] * DT / 1000; stats.lossMismatchKwh += lossMis[s] * DT / 1000; stats.lossConvKwh += lossConv[s] * DT / 1000; stats.dcKwh += dc[s] * DT / 1000; stats.boundKwh += bound[s] * DT / 1000; stats.potKwh += pot[s] * DT / 1000;
      stats.bypassSubHours += byp * DT; if (byp > 0) stats.bypassAnyHours += DT;
    }
    const arr = { subG, modT, modP, modI, st8, strI: strIa, strV: strVa, strP: strPa, strLim, strNb, strOn, f: sh ? sh.f : null, svf: sh ? sh.svf : null, set, wiring, active: active.map(x => x.id), nS, opts: { vmin, imax, glob } };
    return { ac, dc, poa, unshaded, shadeMean, clip, modG, sun, sky: sk, tAmb: ta, nActive: active.length, arr, stats, lossShade, lossMis, lossConv, bound, pot, nByp, wiring };
  }

  // the AC energy a day would give with no shade at all (every module alike: the data's formula), for the year's reference
  function unshadedAc(date, o) {
    const sun = sunDay(date), sk = sky(date, sun), ta = tOut(date), set = stringSets[o.stringing] || stringSets.rows, n = set.filter(x => o.strings[x.id] !== false).reduce((q, x) => q + x.idx.length, 0), out = new Float32Array(NS);
    const Pr = INV.ratedAcKw * 1000, Pmax = INV.maxDcKw * 1000, kT = (noct - 20) / 800, keep = 1 - losses, wiring = o.wiring === 'long' ? 'designed' : (o.wiring || 'designed');
    if (!n) return out;
    const W_ = o.snowOnModules ? wx() : null;   // snow is not shade: the unshaded reference carries the same snow, so the shading loss does not count it
    for (let s = 0; s < NS; s++) {
      if (sun.el[s] <= 0.5) continue; const G = (sk.dni[s] * Math.max(0, N.dot(sun.dir[s])) + sk.dhi[s] * (1 + tiltCos) / 2 + albedo * sk.ghi[s] * (1 - tiltCos) / 2) * (W_ && W_.snowCover ? 1 - W_.snowCover(date, (s + 0.5) * DT) : 1), pm = PVE.wp * G / 1000 * (1 + gamma * (ta[s] + kT * G - 25)) * keep;
      if (wiring === 'micro') { out[s] = Math.min(n * Math.min(pm * (o.microEta ?? EFF_MICRO), o.microLimitW ?? MICRO_VA), Pr); continue; }
      const pdc = n * pm * (wiring === 'optimisers' ? (o.optimiserEta ?? EFF_OPT) : 1), dcIn = Math.min(pdc, Pmax); out[s] = Math.min(dcIn * eta(clamp(dcIn / Pr, 0, 1.2)), Pr);
    }
    return out;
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
    out.pool = out.grid && (!svc.has('pool-pump') || svc.isLive('pool-pump'));   // the pool runs (and draws) only while its pump has power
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
  const liveSig = l => [l.grid, l.inverter, l.battery, l.pool, ...Object.values(l.share).map(v => v.toFixed(3))].join(',');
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
    if (app.pool && app.pool.energyDay && o.pool !== 'off' && (data.pool)) {   // the pool: its own simulated electricity (pool.js), 0 outside the season; nothing while its supply is dead (a power cut, its breaker off): the pump drives everything else
      const pw = app.pool.energyDay(date, { mode: o.pool || 'season' }), poolLive = lv.pool !== false;
      byGroup.pool = poolLive ? Float32Array.from(pw) : new Float32Array(NS);
    }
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
    const key = [date, shadeDate || '-', wxSig(), mixed ? 'm' : 'd', JSON.stringify(o.strings), o.persons, o.treesShade, o.houseRays, o.skyView, o.shade, o.noPv, o.useThermal, o.wiring, o.stringing, o.lite, o.mpptGlobal, o.mpptWindow, o.mpptCurrentLimit, o.treeHeightM, o.optimiserEta, o.microEta, o.microLimitW, o.snowOnModules ? 'snow' : '-', o.pool, app.pool && app.pool.settings ? JSON.stringify(app.pool.settings()) : '', obsRev, liveSig(lv), thermalRun, northKey(), app.scenery ? app.scenery.on() : '-'].join('|');
    let v = baseCache.get(key); if (v) return v;
    const pv = o.noPv ? emptyPv(date) : pvDay(date, o, shadeDate), load = loadDay(date, o, lv, pv.sun, pv.tAmb, mixed);
    v = { pv, load }; if (baseCache.size > 40) baseCache.clear(); baseCache.set(key, v); return v;
  }
  function emptyPv(date) { const sun = sunDay(date), z = () => new Float32Array(NS); return { ac: z(), dc: z(), poa: z(), unshaded: z(), shadeMean: z(), clip: z(), modG: new Float32Array(NS * mods.length), sun, sky: sky(date, sun), tAmb: tOut(date), nActive: 0, arr: null, stats: { lossShadeKwh: 0, lossMismatchKwh: 0, lossConvKwh: 0, dcKwh: 0, boundKwh: 0, potKwh: 0, bypassSubHours: 0, bypassAnyHours: 0 }, lossShade: z(), lossMis: z(), lossConv: z(), bound: z(), pot: z(), nByp: z(), wiring: 'designed' }; }

  // ---------- the day ----------
  let lastDay = null, lastYear = null;
  function runDay(date, over) {
    const t0 = performance.now(); date = date || P.date || app.sun.get().date;
    const o = opts(over), lv = live(), b = base(date, o, lv, false), bat = battery(o.noBattery ? 0 : o.batteryScale, lv), d = dispatch(b.pv.ac, b.load.total, bat, lv);
    const tot = totals(date, b.pv, b.load.total, d, o), hours = Array.from({ length: NS }, (_, s) => (s + 0.5) * DT);
    const res = { date, weekend: isWeekend(date), month: monthOf(date) + 1, step: DT, steps: NS, hours, tariff: o.tariff, params: o, outage: !lv.grid, inverterConnected: lv.inverter, batteryConnected: lv.battery, usedThermalRun: b.load.usedThermalRun,
      series: { pvW: d.pv, pvAvailW: b.pv.ac, pvDcW: b.pv.dc, socStartKwh: d.start, loadW: b.load.total, toLoadW: d.toLoad, chargeW: d.charge, dischargeW: d.discharge, exportW: d.exp, importW: d.imp, curtailW: d.curt, clippedW: b.pv.clip, socPct: d.soc, socKwh: d.socKwh, batteryW: d.battW, tAmbC: b.pv.tAmb, ghiWm2: b.pv.sky.ghi, poaWm2: b.pv.poa, poaUnshadedWm2: b.pv.unshaded, shadedShare: b.pv.shadeMean, lossShadeW: b.pv.lossShade, lossMismatchW: b.pv.lossMis, lossConvW: b.pv.lossConv, pvBoundDcW: b.pv.bound, pvPotentialDcW: b.pv.pot, bypassedSubstrings: b.pv.nByp, moduleWm2: b.pv.modG, elevationDeg: b.pv.sun.el, groups: b.load.byGroup, heatDemandW: b.load.hpQ },
      totals: tot, ghiDayKwhM2: b.pv.sky.ghiDay, skyScale: b.pv.sky.k, weather: weatherLabel(), ms: 0, wiring: b.pv.wiring, stringing: o.stringing, array: b.pv.arr, pv: b.pv.stats, shadeLossKwh: b.pv.stats.lossShadeKwh, mismatchKwh: b.pv.stats.lossMismatchKwh };
    res.ms = Math.round((performance.now() - t0) * 10) / 10; if (!over || over._store) lastDay = res; return res;
  }
  // ---------- the year ----------
  function runYear(over) {
    const t0 = performance.now(), o = { ...opts(over), lite: true }, lv = live(), months = [], tot = { pvBattery: z0(), pvOnly: z0(), noPv: z0() }, peak = strings.reduce((a, s) => a + (o.strings[s.id] !== false ? s.peakW : 0), 0) / 1000;
    let ghiH = 0, unshadedKwh = 0, daysRun = 0; const acc = { lossShadeKwh: 0, lossMismatchKwh: 0, lossConvKwh: 0, bypassSubHours: 0, bypassAnyHours: 0, dcKwh: 0, boundKwh: 0 }; const wxOn = !!wx(), W = weatherLabel();
    for (let m = 0; m < 12; m++) {
      // the climate run: one representative day a month (weekday and weekend mixed) x its days; the weather run: every day of the month with its own hours
      const mid = monthDate(m), items = wxOn ? Array.from({ length: DAYS[m] }, (_, i) => ({ date: mid.slice(0, 8) + pad(i + 1), days: 1, mixed: false, shadeDate: mid })) : [{ date: mid, days: DAYS[m], mixed: true }];
      let tA = null, tB = null, tC = null, ghiM = 0, planeM = 0;
      for (const it of items) {
        const b = base(it.date, o, lv, it.mixed, it.shadeDate), np = base(it.date, { ...o, noPv: true }, lv, it.mixed);   // (o.lite is set below for the year)
        const bat = battery(o.batteryScale, lv), dA = dispatch(b.pv.ac, b.load.total, bat, lv), dB = dispatch(b.pv.ac, b.load.total, null, lv), dC = dispatch(np.pv.ac, np.load.total, null, lv);
        tA = sumT(tA, totals(it.date, b.pv, b.load.total, dA, o, it.days)); tB = sumT(tB, totals(it.date, b.pv, b.load.total, dB, o, it.days)); tC = sumT(tC, totals(it.date, np.pv, np.load.total, dC, o, it.days));
        for (const k of Object.keys(acc)) acc[k] += b.pv.stats[k] * it.days;
        ghiM += b.pv.sky.ghiDay * it.days; planeM += kwh(b.pv.unshaded, it.days); daysRun += it.days;
        if (wxOn && !o.noPv) unshadedKwh += kwh(unshadedAc(it.date, o), 1);
      }
      const date = mid, days = DAYS[m];
      add(tot.pvBattery, tA); add(tot.pvOnly, tB); add(tot.noPv, tC);
      ghiH += ghiM;
      months.push({ month: m + 1, date, days, productionKwh: tA.productionKwh, consumptionKwh: tA.consumptionKwh, selfConsumedKwh: tA.selfConsumedKwh, toBatteryKwh: tA.toBatteryKwh, fromBatteryKwh: tA.fromBatteryKwh, exportedKwh: tA.exportedKwh, importedKwh: tA.importedKwh, curtailedKwh: tA.curtailedKwh, billEur: tA.bill.total, billNoPvEur: tC.bill.total, billPvOnlyEur: tB.bill.total, ghiKwhM2: ghiM, planeKwhM2: planeM });
    }
    for (const k of ['pvBattery', 'pvOnly', 'noPv']) fin(tot[k]);
    if (!wxOn) for (let m = 0; m < 12; m++) unshadedKwh += kwh(unshadedAc(monthDate(m), o), DAYS[m]);
    const res = { tariff: o.tariff, params: { ...o, lite: undefined }, months, totals: tot, peakKwp: peak, specificYieldKwhPerKwp: peak ? tot.pvBattery.productionKwh / peak : 0, specificYieldUnshadedKwhPerKwp: peak ? unshadedKwh / peak : 0, annualGhiKwhM2: ghiH, annualPlaneKwhM2: months.reduce((a, x) => a + x.planeKwhM2, 0), shadingLossPct: unshadedKwh ? 100 * (1 - (tot.pvBattery.productionKwh) / unshadedKwh) : 0, outage: !lv.grid, weather: W, daysRun, unshadedKwh, wiring: o.wiring, stringing: o.stringing, shade: { lossKwh: acc.lossShadeKwh, mismatchKwh: acc.lossMismatchKwh, conversionKwh: acc.lossConvKwh, mismatchPct: unshadedKwh ? 100 * acc.lossMismatchKwh / unshadedKwh : 0, directPct: unshadedKwh ? 100 * acc.lossShadeKwh / unshadedKwh : 0, diodeSubstringHours: acc.bypassSubHours, diodeActiveHours: acc.bypassAnyHours }, ms: Math.round((performance.now() - t0)) };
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
  // ---------- the array now: per substring, per module, per string ----------
  const stepAt = h => clamp(Math.floor(h / DT), 0, NS - 1);
  function arrayAt(h, day = dayRes) {
    const D_ = day && day.array; if (!D_) return null;
    const s = stepAt(h), nS = D_.nS, set = D_.set, S = day.series, keep = 1 - losses, Gun = S.poaUnshadedWm2[s], Tun = S.tAmbC[s] + (noct - 20) / 800 * Gun, pUn = PVE.wp * Gun / 1000 * (1 + gamma * (Tun - 25)) * keep;
    const strOf = new Array(NM); set.forEach((st, ki) => st.idx.forEach(mi => { strOf[mi] = ki; }));
    const modulesOut = mods.map(m => {
      const mi = m.i, k = (s * NM + mi) * 3, ki = strOf[mi];
      return { i: mi, id: m.id, row: A.modules[mi].row, col: A.modules[mi].col, string: set[ki].id, stringIndex: ki, active: D_.active.includes(set[ki].id), svf: D_.svf ? D_.svf[mi] : 1,
        subs: [0, 1, 2].map(g => ({ G: D_.subG[k + g], shaded: D_.f ? D_.f[k + g] : 0, status: D_.st8[k + g], bypassed: D_.st8[k + g] === 1 })),
        powerW: D_.modP[s * NM + mi], currentA: D_.modI[s * NM + mi], unshadedW: pUn, G: S.moduleWm2[s * NM + mi], T: D_.modT[s * NM + mi] };
    });
    const stringsOut = set.map((st, ki) => { const lim = D_.strLim[s * nS + ki], mlev = D_.wiring === 'optimisers' || D_.wiring === 'micro';
      return { id: st.id, index: ki, ids: st.ids, active: D_.active.includes(st.id), on: !!D_.strOn[s * nS + ki], currentA: mlev ? null : D_.strI[s * nS + ki], voltageV: mlev ? null : D_.strV[s * nS + ki], powerW: D_.strP[s * nS + ki], nBypassed: D_.strNb[s * nS + ki],
        limitedBy: lim >= 0 ? { module: mods[Math.floor(lim / 3)].id, moduleIndex: Math.floor(lim / 3), substring: lim % 3 } : null }; });
    const onStr = stringsOut.find(x => x.on);
    return { step: s, time: (s + 0.5) * DT, wiring: D_.wiring, stringing: set === stringSets.columns ? 'columns' : 'rows', modules: modulesOut, strings: stringsOut, window: MPPT_V.slice(), imax: MPPT_IMAX, unshadedModuleW: pUn,
      mppt: D_.wiring === 'parallel' ? [{ V: onStr ? onStr.voltageV : 0, I: stringsOut.reduce((a, x) => a + (x.currentA || 0), 0), P: stringsOut.reduce((a, x) => a + x.powerW, 0) }] : D_.wiring === 'designed' ? stringsOut.map(x => ({ V: x.voltageV, I: x.currentA, P: x.powerW })) : null,
      bypassedTotal: modulesOut.reduce((a, m) => a + (m.active ? m.subs.filter(x => x.bypassed).length : 0), 0) };
  }
  // the I-V and P-V curve of one string at one step, with the operating point, the global maximum and the first (local) one
  function stringCurve(ki, h, day = dayRes) {
    const D_ = day && day.array; if (!D_ || ki < 0 || ki >= D_.nS) return null;
    const s = stepAt(h ?? app.sun.get().time), st = D_.set[ki], keep = 1 - losses, cl = clOfModules(st.idx, D_.subG, D_.modT, s), top = cl.length ? cl[cl.length - 1].isc : 0, Is = new Set([0]);
    for (let i = 0; i <= 90; i++) Is.add(top * 1.03 * i / 90); for (const c of cl) for (const f of [0.9, 0.97, 0.99, 0.999, 1.001, 1.01]) Is.add(c.isc * f);
    const pts = [...Is].sort((a, b) => a - b).map(I => { const V = strV(cl, I); return { I, V, P: I * V * keep }; });
    const o = D_.opts, g = mppt(cl, o.vmin, o.imax, true), l = mppt(cl, o.vmin, o.imax, false), pack = r => (r ? { I: r.I, V: r.V, P: r.P * keep } : null);
    return { id: st.id, step: s, pts, op: { I: D_.strI[s * D_.nS + ki], V: D_.strV[s * D_.nS + ki], P: D_.strP[s * D_.nS + ki] }, global: pack(g), local: pack(l), vmin: o.vmin > 0 ? o.vmin : 0, vmax: MPPT_V[1], clusters: cl.map(c => ({ n: c.n, G: c.G, isc: c.isc })) };
  }
  // ---------- the tint of the panels: per substring ----------
  // stripes: the irradiance now (navy to gold); violet = bypassed; red = the substring that limits the string's current; pale slate-teal ramp = sunlit but held back by the string
  // current; a coloured outline per string (the frame). Colour is emissive, so it reads in the shade too.
  let tint = false;
  const TINT = { bypass: 0x7c3aed, limiting: 0xd0342c, strings: [0x3b82f6, 0x06b6d4, 0x84cc16] };
  const ramp = (f) => { const c = new THREE.Color(); return c.setRGB(0.08 + 0.92 * f, 0.1 + 0.62 * f, 0.18 + 0.05 * f).getHex(); };
  const rampHeld = (f) => { const c = new THREE.Color(); return c.setRGB(0.15 + 0.45 * f, 0.25 + 0.5 * f, 0.3 + 0.45 * f).getHex(); };
  const subHex = (code, G, ref) => (code === 1 ? TINT.bypass : code === 3 ? TINT.limiting : G < 5 ? ramp(0) : (code === 2 ? rampHeld : ramp)(clamp(G / Math.max(ref, 400), 0, 1)));
  function tintModules(c) {
    const day = c.day || dayRes, snap = tint && day ? arrayAt(c.time ?? app.sun.get().time, day) : null;
    for (const m of mods) {
      const t = svc.thingFor(m.id); if (!t) continue; const subs = t.meshes.filter(x => x.userData.pvSub != null), frame = t.meshes.find(x => x.userData.pvFrame);
      if (!snap) { let ch = false; for (const x of [...subs, frame]) if (x && x.userData.irrHex != null) { x.userData.irrHex = null; ch = true; } if (ch) svc.refresh(t); continue; }
      const mo = snap.modules[m.i], ref = day.series.poaUnshadedWm2[snap.step];
      for (const x of subs) { const sb = mo.subs[x.userData.pvSub]; x.userData.irrHex = mo.active ? subHex(sb.status, sb.G, ref) : ramp(0); }
      if (frame) frame.userData.irrHex = TINT.strings[mo.stringIndex % TINT.strings.length];
      svc.refresh(t);
    }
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
      else if (k === 'pool') { if (!['season', 'all', 'off'].includes(p[k])) throw new Error('pool must be "season", "all" or "off".'); P[k] = p[k]; }
      else if (k === 'tariff') { if (!['flat', 'tou'].includes(p[k])) throw new Error('tariff must be "flat" or "tou".'); P[k] = p[k]; }
      else if (k === 'date') { if (p[k] != null && !/^\d{4}-\d{2}-\d{2}$/.test(p[k])) throw new Error('date must be YYYY-MM-DD or null.'); P[k] = p[k]; }
      else if (['treesShade', 'houseRays', 'useThermal', 'skyView', 'mpptGlobal', 'mpptWindow', 'mpptCurrentLimit', 'snowOnModules'].includes(k)) P[k] = !!p[k];
      else if (k === 'wiring') { const ws = wirings(), w = ws.find(x => x.id === p[k]); if (!w) throw new Error('wiring must be one of: ' + ws.map(x => x.id).join(', ') + '.'); if (!w.enabled) throw new Error('The wiring "' + w.id + '" is not possible: ' + w.reasonText + '.'); P[k] = w.id; }
      else if (k === 'stringing') { if (!['rows', 'columns'].includes(p[k])) throw new Error('stringing must be "rows" (as in the data) or "columns".'); P[k] = p[k]; }
      else if (k === 'treeHeightM') { if (p[k] != null && !(+p[k] >= 1 && +p[k] <= 40)) throw new Error('treeHeightM must be 1 to 40 m, or null for the trees as planted.'); P[k] = p[k] == null ? null : +p[k]; }
      else if (k === 'optimiserEta' || k === 'microEta') { if (!(+p[k] >= 0.5 && +p[k] <= 1)) throw new Error(k + ' must be 0.5 to 1.'); P[k] = +p[k]; }
      else if (k === 'microLimitW') { if (!(+p[k] >= 100 && +p[k] <= 2000)) throw new Error('microLimitW must be 100 to 2000 W.'); P[k] = +p[k]; }
      else throw new Error(`Unknown parameter "${k}". Parameters: ${Object.keys(DEFAULTS).join(', ')}.`);
    }
    rev++; lastYear = null; app.emit('energy', { reason: 'params' }); publish('params'); return params();
  }
  const reset = () => { P = JSON.parse(JSON.stringify(DEFAULTS)); rev++; lastYear = null; app.emit('energy', { reason: 'params' }); publish('params'); return params(); };

  // ---------- the wirings side by side (a year each; on demand) ----------
  function compareWirings(over = {}) {
    const defs = [['designed', 'rows'], ['designed', 'columns'], ['parallel', 'rows'], ['parallel', 'columns'], ['optimisers', 'rows'], ['micro', 'rows']], base_ = { ...over, _store: false };
    const t0 = performance.now(), bound = runYear({ ...base_, wiring: 'optimisers', optimiserEta: 1 }), bk = bound.totals.pvBattery.productionKwh;
    const rows = defs.map(([w, st]) => { const y = runYear({ ...base_, wiring: w, stringing: st }), p = y.totals.pvBattery.productionKwh;
      return { wiring: w, stringing: st, productionKwh: p, unshadedKwh: y.unshadedKwh, shadingLossPct: y.shadingLossPct, mismatchKwh: y.shade.mismatchKwh, mismatchPct: y.shade.mismatchPct, vsBoundPct: bk ? 100 * (1 - p / bk) : 0, diodeSubstringHours: y.shade.diodeSubstringHours, diodeActiveHours: y.shade.diodeActiveHours, ms: y.ms }; });
    return { rows, boundKwh: bk, weather: weatherLabel(), params: { ...over }, ms: Math.round(performance.now() - t0) };
  }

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
  const model = () => ({ note: 'A simple model on typical climate figures: not a yield forecast and not a quote.', timeStep: '15 minutes', year: 'one representative day a month x days, weekday/weekend mixed 5:2', array: { peakKwp: A.peakKw, modules: mods.length, strings: strings.map(s => ({ id: s.id, modules: s.ids.length, peakW: s.peakW })), tiltDeg: A.tiltDeg, azimuthDeg: A.azimuthDeg }, inverter: { ratedAcKw: INV.ratedAcKw, maxDcKw: INV.maxDcKw }, battery: { nominalKwh: BAT.nominalKwh, usableKwh: BAT.usableKwh, maxChargeKw: BAT.maxChargeKw, roundTripEfficiency: BAT.roundTripEfficiency }, tariff: { flat: { importPerKwh: TAR.importPerKwh, exportPerKwh: TAR.exportPerKwh, standingPerMonth: TAR.standingPerMonth }, timeOfUse: TAR.timeOfUse.bands, vatIncluded: TAR.vatIncluded }, sky: 'Haurwitz clear sky scaled to the month\'s mean irradiation, Erbs split, isotropic plane transposition', shading: 'trees (ellipsoid crowns, the scenery\'s own), obstacles and the house; 3 bypass substrings a module (vertical thirds), 12 sample points each; beam per substring, diffuse by a sky-view factor', electrical: 'single-exponential substring curve through the data\'s Vmp and Imp, bypass at -0.5 V, global MPPT inside the inverter window; wirings: ' + wirings().map(w => w.id + (w.enabled ? '' : ' (refused: ' + w.reasonText + ')')).join(', '), assumptions: E.assumptions.map(a => ({ id: a.id, value: a.value, unit: a.unit })).concat(PV_ASSUMPTIONS.map(a => ({ id: a.id, value: a.value, unit: a.unit, source: a.source }))) });
  const api = {
    runDay, runYear, get: () => ({ day: lastDay, year: lastYear, params: params(), now: dayRes && { ...current(), day: undefined } }), params, setParams, reset, defaults: () => JSON.parse(JSON.stringify(DEFAULTS)), current, publish, setModuleTint, isModuleTint: () => tint,
    csvDay, csvYear, model, modules: mods, strings, stringSets, data: E, addObstacle, removeObstacle, clearObstacles, obstacles: () => obstacles.map(o => ({ id: o.id, label: o.label, type: o.t === 'e' ? 'ellipsoid' : o.t === 'b' ? 'box' : 'cylinder', ...(o.t === 'b' ? { min: o.min.slice(), max: o.max.slice() } : o.t === 'e' ? { x: o.x, y: o.y, z: o.z, ax: o.ax, az: o.az } : { x: o.x, y: o.y, r: o.rc, z0: o.z0, z1: o.z1 }) })), wirings, arrayAt, stringCurve, compareWirings, electrical, pvAssumptions: PV_ASSUMPTIONS, TINT, stepAt, pvModule: PVE,
    shadeData: (date, over) => { const o = opts(over), sun = sunDay(date || '2026-06-21'); return { ...shading(date || '2026-06-21', sun, o.treesShade, o.houseRays, o.treeHeightM), sun }; },
    casterList: over => { const o = opts(over); return casters(o.treesShade, o.treeHeightM).map(c => ({ t: c.t, x: c.cx, y: c.cy, z: c.cz, r: c.r, tree: !!c.tree })); }, live, invalidate() { rev++; lastYear = null; baseCache.clear(); shadeCache.clear(); publish('invalidate'); }, DAYS, monthDate, hhmm, NS, DT,
    shadeStats: date => { const o = opts(), sun = sunDay(date || '2026-06-21'); const t = shading(date || '2026-06-21', sun, true, o.houseRays, o.treeHeightM); return { ms: t.ms, steps: sun.el.filter(e => e > 0.5).length }; },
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
