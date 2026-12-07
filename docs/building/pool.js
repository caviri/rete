// The swimming pool: what it DOES (the 3D behaviour is in pool-view.js, the Pool section and its readings in pool-ui.js). A simple model on the weather graph, typical parameters from the data
// (`pool` of the systems file, 2026-11-30): SIMULATED, not measured, not a design. No DOM here.
//
// Water temperature: one lump of 44.8 m3 (C = pool.heatBalance.heatCapacityKJPerK) with the flows of the data's `heatBalance`, in W:
//   Q_solar  = alpha G A                      (alpha 0.7; x 0.65 with the cover closed)
//   Q_evap   = A (p_w - p_a)(a + b V)  kW     (ASHRAE natatorium correlation: a 0.089 kW/(m2 kPa), b 0.0782 kW s/(m3 kPa); only while p_w > p_a; x 0.1 with the cover closed)
//   Q_conv   = (5.7 + 3.8 V) A (T_w - T_a)    (McAdams; x 0.3 closed)
//   Q_rad    = eps sigma A (T_w^4 - T_sky^4)  (eps 0.95, Swinbank T_sky = 0.0552 T_a^1.5 K, pulled to T_a by the cloud cover c; x 0.5 closed)
//   Q_ground = U_g A_wet (T_w - T_g)          (0.6 W/m2K, 65.6 m2, T_g 10 C)
//   Q_hp     = the heat pump: 9 kW x clamp(1 + 0.025 (T_a - 15), 0.4, 1.3) when it runs (pump on, flow, water below the set point - 0.5 K until the set point), electricity Q_hp / COP, COP = clamp(3.2 + 0.14 T_a, 2.5, 8)
//   Q_fill   = flow 4186 (T_mains - T_w) (mains 12 C), Q_rain = the rain on the open surface at the air temperature
//   p = saturation pressure at T (Magnus) [x relative humidity for the air]; V = the weather graph's 10 m wind x 0.761 (to 2.5 m) x the sheltering 0.6.
//   C dT/dt = sum of the flows. Integrated in steps of 15 to 60 minutes (never on a wall-clock timer: the model follows the page's clock).
// Level (cm against the skimmer mid-level): evaporation, rain on the open surface, the backwash (flow x time / surface), 1 cm a week of splash in the season, the auto-fill (opens below -5 cm if the cold water
// reaches the spout, closes at 0 cm; the volume goes into the house water meter). Filter pressure: +0.02 bar per filtration hour from 0.5, back to 0.5 after a backwash + rinse. pH rises 0.05 a day, redox falls
// about 20 mV a day in sunshine; the dosing pumps correct them only while the flow switch sees flow (the data's interlock, which the supply logic already carries).
// The operation: a daily filtration block centred on 13:30 (hours by month from the data), the heat pump with a set point, the cover (auto: closed at night and in rain), the multiport position, the backwash
// (3 min backwash, 1 min rinse, in model time: if the page's clock does not run, the clock is moved on for those 4 minutes).
// app.pool = { state(), settings(), set(patch), backwash(), day(date, opts), year(opts), params(), energy(date, opts), energyDay(date, opts), coverComparison(), spinUp(date), openSection(), ... }; event 'pool'
import { app } from './app.js';
import { t } from './i18n.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const SIGMA = 5.670374e-8, RHO_C = 4186;   // W/(m2 K4); J/(kg K)
const psat = T => 0.61094 * Math.exp(17.625 * T / (T + 243.04));   // kPa (Magnus)
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const monthOf = date => +String(date).slice(5, 7);
const addDay = (d, n) => { const [y, m, dd] = d.split('-').map(Number), x = new Date(Date.UTC(y, m - 1, dd + n)); return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0') + '-' + String(x.getUTCDate()).padStart(2, '0'); };
const clone = o => JSON.parse(JSON.stringify(o));

// the states a thing is put in when a scenario "cuts" it and that do not block the supply by themselves (systems.js, scenarios.js): the state in which it does not do its job
app.cutStates = Object.assign(app.cutStates || {}, { 'pool-cover': 'open', 'pool-heatpump': 'off', 'pool-autofill-valve': 'closed' });

// the sunken terrace: the rectangle of the lawn that is opened for the pool, its paving, the plant house and the heat pump (the lawn lies 0.27 m above the IFC terrain the data is drawn on)
export function poolCompound(P) {
  if (!P || !P.footprint) return null;
  const pts = [...P.footprint.surround, ...P.footprint.plantHouse]; const hp = P.footprint.heatPump;
  if (hp) { const [c, s] = hp; pts.push([c[0] - s[0] / 2 - 0.2, c[1] - 0.5], [c[0] + s[0] / 2 + 0.2, c[1] + 0.5]); }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]), M = 0.9;
  return { x0: Math.min(...xs) - M, x1: Math.max(...xs) + M, y0: Math.min(...ys) - M, y1: Math.max(...ys) + M };
}

export function parameters(P, data) {
  const H = P.heatBalance, B = P.basin, E = (data && data.energy && data.energy.loads && data.energy.loads.pool) || {};
  const ws = (data && data.services && data.services.weatherStation && data.services.weatherStation.wind) || {};
  return {
    areaM2: H.waterSurfaceAreaM2, volumeM3: H.volumeM3, capacityJK: H.heatCapacityKJPerK * 1000, wettedM2: H.wettedShellAreaM2, waterZ: B.waterZ,
    alpha: H.solar.absorptance, coverSolar: H.cover.solarFactor, sheltering: H.wind.sheltering, windTo25: ws.factorFrom10mTo2_5m || 0.761,
    evapA: H.evaporation.a, evapB: H.evaporation.b, latentKJ: 2430, coverEvap: H.cover.evaporationFactor, coverConv: H.cover.convectionFactor, coverRad: H.cover.radiationFactor,
    hcA: 5.7, hcB: 3.8, eps: H.radiation.emissivity, groundU: H.ground.couplingWPerM2K, groundT: 10,
    hpKw: H.heatPump.ratedThermalKw, hpHyst: H.heatPump.hysteresisK, hpSet: H.heatPump.setPointC, mains: H.fill.mainsTemperatureC,
    pumpKw: ((P.nodes && 0) || 0) || 0.75, flowM3h: P.hydraulics.pumpFlowM3h, backwashM3h: 18, backwashMin: 3, rinseMin: 1, fillM3h: 1.2,
    openBelowCm: -5, closeAtCm: 0, dirtyBar: 0.9, cleanBar: 0.5, riseBarPerH: 0.02, splashCmPerH: 1 / 168,
    phRisePerDay: 0.05, redoxFallPerDay: 20, phTarget: [7.0, 7.6], redoxTarget: [650, 800], phDose: 7.3, redoxDose: 700, acidLPerPh: 60 / 7.65, chlorLPerMv: 110 / 3060,
    filtHours: E.filtrationHoursPerDay || { 5: 7, 6: 9, 7: 10, 8: 10, 9: 7 }, centreHour: (E.profile && E.profile.centreHour) || 13.5, seasonMonths: E.seasonMonths || [5, 6, 7, 8, 9],
    airBelowCm: (data && data.poolDrain && data.poolDrain.pool && data.poolDrain.pool.skimmerAirBelowCm) ?? -12, depthS: B.depthShallowM || 1.2, depthD: B.depthDeepM || 1.6, drainedBelowCm: -30, emptyM3: 0.05,   // the basin's two depths (the floor falls from the shallow to the deep end): level <-> volume when the pool is drained (pool-drain.js)
    dosingKw: 0.06, controlKw: 0.02, lightsKw: 0.07, coverMotorKw: 0.15, coverMoveS: 60, lightsMonths: [6, 7, 8], lightsFrom: 21, lightsTo: 23, annualKwh: E.annualKwh || 1870, monthlyKwh: E.monthlyKwh || null, breakdown: E.annualBreakdownKwh || null,
  };
}

// ---------------------------------------------------------------- level and volume (pure)
// The water left when the surface is `levelCm` against the skimmer line: the full surface down to the shallow floor, then a wedge towards the deep end (data 2026-12-05,
// poolDrain.pool.levelVolume). Above the skimmer line the surface is the whole basin.
export function poolVolumeAt(levelCm, p) { const h = -levelCm / 100, A = p.areaM2; if (h <= p.depthS) return p.volumeM3 - A * h; if (h >= p.depthD) return 0; return A / (p.depthD - p.depthS) * (p.depthD - h) ** 2 / 2; }
export function poolSurfaceAt(levelCm, p) { const h = -levelCm / 100; return h <= p.depthS ? p.areaM2 : h >= p.depthD ? 0 : p.areaM2 * (p.depthD - h) / (p.depthD - p.depthS); }
export function poolLevelFor(volM3, p) { const v = Math.max(0, volM3), vS = p.volumeM3 - p.areaM2 * p.depthS; if (v >= vS) return (v - p.volumeM3) / p.areaM2 * 100; return -(p.depthD - Math.sqrt(2 * v * (p.depthD - p.depthS) / p.areaM2)) * 100; }

// ---------------------------------------------------------------- the physics (pure)
// one step: S the state (changed in place), w the weather of the step {h (centre), T, RH, wind (10 m), cloud, ghi, precip (mm/h), elev}, dtH hours, cfg {set, av, p, season}
// returns the flows in W and the electricity in kWh of the step
export function step(S, w, dtH, cfg) {
  const { set, av, p } = cfg, A = p.areaM2, dtS = dtH * 3600, out = { dtH, qSolar: 0, qEvap: 0, qConv: 0, qRad: 0, qGround: 0, qHp: 0, qFill: 0, qRain: 0, elHp: 0, elPump: 0, elDosing: 0, elControl: 0, elLights: 0, elCover: 0, evapKg: 0, rainMm: 0, fillM3: 0, wasteM3: 0, pumpRun: false, circulating: false, hpRun: false, dosing: false, flow: 0, lights: false };
  const month = monthOf(S.date), season = cfg.season !== undefined ? cfg.season : set.season === 'all' || (set.season === 'season' && p.seasonMonths.includes(month));
  // the cover: auto = closed at night (sun below 8 degrees), when the air is under 14 C, in rain and out of the season; the motor runs for a minute when it moves
  const want = set.cover === 'auto' ? ((w.elev < 8 || w.T < 14 || (w.precip || 0) > 0.1 || !season) ? 'closed' : 'open') : set.cover;
  // cfg.hold: someone swims in the pool (swim.js): the cover stays open
  if (want !== S.cover && !(want === 'closed' && cfg.hold)) { S.cover = want; out.elCover += p.coverMotorKw * p.coverMoveS / 3600; S.today.coverMoves++; }
  const closed = S.cover === 'closed';
  // the backwash sequence
  if (S.bw) { S.valve = S.bw.phase; }
  // the pump: its block, the hand switch, the supply (breaker, suction valve, power), the multiport position
  const sched = hourInBlock(w.h, S, p, season, cfg);
  const pumpWant = set.pump !== 'off' && (set.pump === 'on' || sched || !!S.bw);
  const pumpRun = pumpWant && av.pump && (!set.cut || true);
  const v = S.valve, toReturn = v === 'filter' || v === 'recirculate' || v === 'rinse', toWaste = v === 'backwash' || v === 'waste' || v === 'rinse';
  const circulating = pumpRun && (v === 'filter' || v === 'recirculate') && av.flowPath, flow = pumpRun ? (v === 'backwash' ? p.backwashM3h : v === 'closed' ? 0 : p.flowM3h) : 0;
  out.pumpRun = pumpRun; out.circulating = circulating; out.flow = circulating ? p.flowM3h : 0;
  // weather of the step
  const Ta = w.T, Tw = S.Tw, V = Math.max(0, w.wind) * p.windTo25 * p.sheltering, ice = Tw <= 0.05;
  const fc = closed ? { e: p.coverEvap, c: p.coverConv, r: p.coverRad, s: p.coverSolar } : { e: 1, c: 1, r: 1, s: 1 };
  out.qSolar = p.alpha * Math.max(0, w.ghi) * A * fc.s;
  const pw = psat(Tw), pa = psat(Ta) * cl((w.RH ?? 60) / 100, 0, 1);
  out.qEvap = ice ? 0 : Math.max(0, A * (pw - pa) * (p.evapA + p.evapB * V)) * 1000 * fc.e;
  out.qConv = (p.hcA + p.hcB * V) * A * (Tw - Ta) * fc.c;
  const TaK = Ta + 273.15, Tclear = 0.0552 * Math.pow(TaK, 1.5), Tsky = Tclear * (1 - cl(w.cloud ?? 0.5, 0, 1)) + TaK * cl(w.cloud ?? 0.5, 0, 1);
  out.qRad = p.eps * SIGMA * A * (Math.pow(Tw + 273.15, 4) - Math.pow(Tsky, 4)) * fc.r;
  out.qGround = p.groundU * p.wettedM2 * (Tw - p.groundT);
  // the make-up water and the rain
  out.rainMm = closed ? 0 : (w.precip || 0) * dtH;
  out.qRain = out.rainMm * A * RHO_C * (Ta - Tw) / dtS;   // kg per mm per m2 = 1
  let fillM3 = 0;
  if (cfg.fillLock) { S.fillOn = false; S.fillForce = false; }   // the pool is being drained on purpose (pool-drain.js): the auto-fill is locked out
  else if (set.autoFill !== false || S.fillForce) {
    if (!S.fillOn && ((S.level < p.openBelowCm && set.autoFill !== false) || S.fillForce) && av.fill) S.fillOn = true;
    if (S.fillOn && (!av.fill || (S.level >= p.closeAtCm && !S.fillForce) || (S.fillForce && S.level >= p.closeAtCm + 1))) { S.fillOn = false; S.fillForce = false; }
  } else S.fillOn = false;
  if (S.fillOn) fillM3 = Math.min(p.fillM3h * dtH, Math.max(0, (p.closeAtCm + (S.fillForce ? 1 : 0) - S.level) / 100 * A) + 0.0);
  out.fillM3 = fillM3; out.qFill = fillM3 * 1000 * RHO_C * (p.mains - Tw) / dtS;
  // the heat pump: a thermostat with a hysteresis; it only runs with the pump, a flow, and the node on
  const hpOk = circulating && av.heatPump && set.heatPump !== 'off' && !ice && season;
  const capKw = p.hpKw * cl(1 + 0.025 * (Ta - 15), 0.4, 1.3), cop = cl(3.2 + 0.14 * Ta, 2.5, 8), sp = set.setPoint;
  if (hpOk) { if (Tw <= sp - p.hpHyst) S.hp = true; if (Tw >= sp) S.hp = false; if (set.heatPump === 'on') S.hp = Tw < 32; } else S.hp = false;
  // a drained pool (pool-drain.js): the surface flows follow the water surface that is left, the ground flow and the heat capacity the volume; an empty pool has no water temperature (it follows the air)
  const drained = S.level < p.drainedBelowCm, vol = drained ? poolVolumeAt(S.level, p) : p.volumeM3, sf = drained ? poolSurfaceAt(S.level, p) / A : 1, vf = drained ? vol / p.volumeM3 : 1, empty = drained && vol <= p.emptyM3;
  if (drained) { out.qSolar *= sf; out.qEvap *= sf; out.qConv *= sf; out.qRad *= sf; out.qRain *= sf; out.qGround *= Math.max(vf, sf * 0.3); }
  if (empty) { out.qSolar = out.qEvap = out.qConv = out.qRad = out.qGround = out.qRain = out.qFill = 0; }
  const rest = out.qSolar + out.qFill + out.qRain - out.qEvap - out.qConv - out.qRad - out.qGround;
  if (S.hp) { const need = Math.max(0, p.capacityJK * (sp - Tw) / dtS - rest); out.qHp = Math.min(capKw * 1000, set.heatPump === 'on' ? capKw * 1000 : need); out.hpRun = out.qHp > 1; out.elHp = out.qHp / cop / 1000 * dtH; }
  out.cop = cop; out.capKw = capKw;
  const net = rest + out.qHp;
  S.Tw = empty ? cl(Ta, 0, 45) : cl(Tw + net * dtS / (p.capacityJK * Math.max(vf, 0.02)), 0, 45); out.net = net; out.dTw = S.Tw - Tw; out.volumeM3 = vol;
  // the level (cm)
  const evapKg = out.qEvap / 1000 / p.latentKJ * dtS, evapMm = evapKg / A;   // kg over the surface; 1 kg per m2 = 1 mm
  out.evapMm = evapMm; out.evapKg = evapKg;
  let wasteM3 = 0;
  if (S.bw) wasteM3 = (S.bw.phase === 'backwash' ? p.backwashM3h : p.flowM3h * 0.5) * dtH; else if (v === 'waste' && pumpRun) wasteM3 = p.flowM3h * dtH;
  out.wasteM3 = wasteM3;
  const splash = season && !closed ? p.splashCmPerH * dtH : 0;
  if (drained) S.level = poolLevelFor(vol + (-evapMm * sf + out.rainMm) / 1000 * A * sf + fillM3 - wasteM3, p);   // by volume: the surface shrinks in the wedge (evapMm is over the full surface)
  else S.level += (-evapMm + out.rainMm - splash * 10) / 10 + (fillM3 - wasteM3) / A * 100;
  if (S.level > 6) S.level = 6;   // the skimmers overflow
  if (fillM3 > 0) S.fillTotalM3 += fillM3;
  // the filter
  if (pumpRun && (v === 'filter' || v === 'recirculate')) { S.fp = Math.min(1.6, S.fp + p.riseBarPerH * dtH); S.today.filtH += dtH; }
  // chemistry: drift, then the dosing (only with flow at the flow switch)
  const sunIdx = cl(Math.max(0, w.ghi) / 600, 0, 1.3), tf = 1 + 0.04 * (Tw - 24);
  S.ph = cl(S.ph + p.phRisePerDay / 24 * dtH * (1 + 0.02 * (Tw - 24)), 6, 8.5);
  S.redox = cl(S.redox - (p.redoxFallPerDay / 24) * (0.25 + 0.75 * sunIdx) * Math.max(0.3, tf) * dtH, 400, 900);
  const dosing = circulating && av.control;
  if (dosing) {
    if (av.dosePh && S.ph > p.phDose) { const d = Math.min(0.3 * dtH, S.ph - 7.2); S.ph -= d; S.today.acidL += d * p.acidLPerPh; out.dosing = true; }
    if (av.doseCl && S.redox < p.redoxDose) { const d = Math.min(80 * dtH, 740 - S.redox); S.redox += d; S.today.chlorL += d * p.chlorLPerMv; out.dosing = true; }
  }
  // the electricity
  out.elPump = pumpRun ? p.pumpKw * dtH : 0;
  out.elDosing = circulating && (av.dosePh || av.doseCl) ? p.dosingKw * dtH : 0;
  out.elControl = season && av.control ? p.controlKw * dtH : 0;
  const lightsAuto = p.lightsMonths.includes(month) && w.h >= p.lightsFrom && w.h < p.lightsTo, lights = set.lights === 'on' || (set.lights !== 'off' && lightsAuto);
  out.lights = lights && av.lights; out.elLights = out.lights ? p.lightsKw * dtH : 0;
  // the day's tallies
  const T = S.today; T.evapMm += evapMm; T.evapL += out.evapKg; T.rainMm += out.rainMm; T.fillM3 += fillM3; T.wasteM3 += wasteM3;
  for (const k of ['qSolar', 'qEvap', 'qConv', 'qRad', 'qGround', 'qHp', 'qFill', 'qRain']) T[k] += out[k] * dtH / 1000;   // kWh
  T.net += net * dtH / 1000; T.elHp += out.elHp; T.elPump += out.elPump; T.elDosing += out.elDosing; T.elControl += out.elControl; T.elLights += out.elLights; T.elCover += out.elCover;
  if (circulating) S.today.circH += dtH;
  // the backwash advances in model time
  if (S.bw) { S.bw.left -= dtH * 60; if (S.bw.left <= 1e-6) { if (S.bw.phase === 'backwash') S.bw = { phase: 'rinse', left: p.rinseMin }; else { S.bw = null; S.valve = 'filter'; S.fp = p.cleanBar; S.today.backwashes++; } } }
  S.h += dtH;
  return out;
}
const hourInBlock = (h, S, p, season, cfg) => {
  if (!season) return false;
  const month = monthOf(S.date), hrs = p.filtHours[month] != null ? p.filtHours[month] : cl(Math.round(S.Tw / 2), 3, 10), a = p.centreHour - hrs / 2, b = p.centreHour + hrs / 2;
  return h >= a && h < b;
};
export const filtrationHours = (p, month, Tw = 20) => (p.filtHours[month] != null ? p.filtHours[month] : cl(Math.round(Tw / 2), 3, 10));
export const blankToday = () => ({ evapMm: 0, evapL: 0, rainMm: 0, fillM3: 0, wasteM3: 0, qSolar: 0, qEvap: 0, qConv: 0, qRad: 0, qGround: 0, qHp: 0, qFill: 0, qRain: 0, net: 0, elHp: 0, elPump: 0, elDosing: 0, elControl: 0, elLights: 0, elCover: 0, filtH: 0, circH: 0, acidL: 0, chlorL: 0, coverMoves: 0, backwashes: 0 });
export const newState = (date, Tw = 20, p) => ({ date, h: 0, Tw, level: 0, fp: (p && p.cleanBar) || 0.5, ph: 7.3, redox: 720, valve: 'filter', cover: 'open', hp: false, fillOn: false, fillForce: false, fillTotalM3: 0, bw: null, today: blankToday() });
export const defaultSettings = p => ({ pump: 'auto', heatPump: 'auto', setPoint: p.hpSet, cover: 'auto', valve: 'filter', autoFill: true, lights: 'auto', season: 'season' });
export const fullAv = () => ({ pump: true, flowPath: true, heatPump: true, fill: true, control: true, dosePh: true, doseCl: true, lights: true });
// advance S over [S.h, h1] of S.date with the weather function wx(date, hMid) in steps of at most dt hours
export function advance(S, h1, wx, cfgOf, dt = 0.25) {
  const tot = [];
  while (S.h < h1 - 1e-9) {
    let d = Math.min(dt, h1 - S.h, (Math.floor(S.h / dt + 1e-9) + 1) * dt - S.h); if (d < 1e-6) d = Math.min(dt, h1 - S.h);
    if (S.bw) d = Math.min(d, Math.max(S.bw.left, 0.01) / 60);
    const w = wx(S.date, S.h + d / 2); if (!w) break;
    tot.push(step(S, { ...w, h: S.h + d / 2 }, d, cfgOf(S)));
  }
  return tot;
}

// ---------------------------------------------------------------- the module
let model = null;
export function initPool(svc, data) {
  const P = data.pool; if (!P || !P.heatBalance) return null;
  const p = parameters(P, data), SV = () => app.statevars, th = id => svc.thingFor(id), live = id => { const x = th(id); return !!(x && x.live); }, st = id => { try { return app.getState(id); } catch { return null; } };
  const ids = { pump: 'pool-pump', hp: 'pool-heatpump', cover: 'pool-cover', mp: 'pool-multiport', fillValve: 'pool-autofill-valve', retPort: 'pool-mp-return', wastePort: 'pool-mp-waste', water: 'pool-water', filter: 'pool-filter', flow: 'pool-flow-switch' };
  const routing = ((data.rules || []).find(r => r.id === 'rule-pool-multiport-routing') || {}).table || { filter: { 'pool-mp-return': 'open', 'pool-mp-waste': 'closed' } };
  let S = null, set = defaultSettings(p), day0 = null, set0 = null, events = [], busy = false, calm = defaultSettings(p);
  const wxOn = () => !!(app.weather && app.weather.active && app.weather.active());
  const wcache = new Map();
  const wxKey = () => (app.weather ? app.weather.source() + '|' + JSON.stringify(app.weather.scenario()) : 'none');
  // the weather of a day in 30 minute steps: [{h, T, RH, wind, cloud, ghi, precip, elev}] (cached); null without a weather source
  function wxDay(date, source) {
    if (!wxOn()) return null; const key = date + '|' + (source || '') + '|' + wxKey(); let d = wcache.get(key); if (d) return d;
    const rows = app.weather.irradianceDay(date, { stepMinutes: 30, ...(source ? { source } : {}) }); if (!rows.length) return null;
    d = rows.map(r => ({ h: r.h + 0.25, T: r.T, RH: r.RH, wind: r.wind, cloud: r.cloud, ghi: r.ghi, precip: r.precip || 0, elev: r.elevation }));
    if (wcache.size > 60) wcache.clear(); wcache.set(key, d); return d;
  }
  const wxAt = (date, h) => { const d = wxDay(date); if (!d) return null; const i = cl(Math.floor(h * 2), 0, d.length - 1); return d[i]; };
  const avail = () => ({ pump: live(ids.pump) && st(ids.pump) !== 'off' && !(S && S.level < p.airBelowCm),   /* below the skimmers (poolDrain rule-drain-pool-level) the circulation pump draws air: no filtering */ flowPath: live(ids.flow) && live('pool-mp-return'), heatPump: live(ids.hp) && st(ids.hp) !== 'off', fill: live('pool-fill-spout'), control: live('pool-control'),
    dosePh: live('pool-dosing-ph') && st('pool-dosing-ph') !== 'off', doseCl: live('pool-dosing-chlorine') && st('pool-dosing-chlorine') !== 'off', lights: live('pool-light-1') || live('pool-light-2') });
  const occupied = () => !!(app.walk && app.walk.swimming && app.walk.swimming());   // the walker is in the water (swim.js): the cover must not close over them
  const cfgOf = () => ({ set, av: avail(), p, hold: occupied(), fillLock: !!(app.poolDrain && app.poolDrain.fillLock && app.poolDrain.fillLock()) });
  let keepLevel = null;   // the level a draining left (pool-drain.js shiftVolume): a new date starts from it, not from a full pool
  const wxFn = (date, h) => wxAt(date, h);

  // the equilibrium estimate a new date starts from: the mean air temperature of the previous days, then a few days of the model with the same settings
  function spinUp(date, h = 0) {
    const days = 6; let Tw = 12;
    const d1 = wxDay(addDay(date, -days - 1)); if (d1) Tw = d1.reduce((a, r) => a + r.T, 0) / d1.length + 2;
    const s = newState(addDay(date, -days), cl(Tw, 2, 28), p); s.cover = 'closed';
    const c = { set: { ...set }, av: avail(), p };
    for (let i = 0; i < days; i++) { if (i) { s.date = addDay(s.date, 1); s.h = 0; s.today = blankToday(); } advance(s, 24, wxFn, () => c, 0.5); }
    s.date = date; s.h = 0; s.today = blankToday(); s.level = 0; s.fp = p.cleanBar; s.fillTotalM3 = 0; s.ph = 7.3; s.redox = 720; s.bw = null; s.fillOn = false;
    return s;
  }
  function reinit(date, h) { S = spinUp(date, h); if (keepLevel != null) S.level = keepLevel; S.valve = set.valve === 'backwash' ? 'filter' : set.valve; day0 = clone(S); set0 = clone(set); events = []; runTo(date, h); }
  function applyEvent(e) { if (e.kind === 'set') Object.assign(set, e.patch); else if (e.kind === 'backwash') startBackwash(); }
  function runTo(date, h) {
    if (!wxOn()) return;
    let i = events.findIndex(e => e.h >= S.h - 1e-9 && !e.done);
    // the events of the day are applied in order as the clock passes them
    const todo = events.filter(e => e.h >= S.h - 1e-9 && e.h <= h + 1e-9).sort((a, b) => a.h - b.h);
    for (const e of todo) { advance(S, e.h, wxFn, cfgOf); applyEvent(e); }
    advance(S, h, wxFn, cfgOf);
  }
  function startBackwash() { if (S.bw) return; S.bw = { phase: 'backwash', left: p.backwashMin }; S.valve = 'backwash'; }
  function advanceTo(date, h) {
    if (!wxOn()) { return false; }
    if (!S) { reinit(date, h); return true; }
    if (date === S.date && h >= S.h - 1e-9) runTo(date, h);
    else if (date === S.date) { S = clone(day0); set = clone(set0); runTo(date, h); }   // back in the day: from its start, with its events
    else if (date === addDay(S.date, 1) && S.h >= 0) { advance(S, 24, wxFn, cfgOf); const keep = S.bw; S.date = date; S.h = 0; S.today = blankToday(); day0 = clone(S); set0 = clone(set); events = []; runTo(date, h); }
    else reinit(date, h);
    return true;
  }
  const clockNow = () => { const g = app.sun && app.sun.get ? app.sun.get() : null; return g ? { date: g.date, h: g.time } : null; };

  // ---------------------------------------------------------------- the nodes of the page follow the model
  const wrote = new Map();   // what the model last put on each thing it drives: a thing found in another state was changed by someone else (a person), see adopt()
  function setNode(id, s) { if (!th(id) || !th(id).hasState || !app.states(id).includes(s)) return; if (st(id) === s) { wrote.set(id, s); return; } busy = true; try { app.setState(id, s); wrote.set(id, s); } finally { busy = false; } }
  // A person's change of one of these things reaches the model through the 'state' event, but the services layer recomputes (and the clock sync runs) BEFORE that event is sent,
  // and the sync wrote the model's own state back over the person's. So: before the model writes, it looks whether the thing is where it left it; if not, the person's state is adopted.
  function adopt() { if (!S || busy || app.batchChanging) return; for (const id of [ids.cover, ids.mp, ids.pump, ids.hp]) { if (!wrote.has(id) && st(id)) wrote.set(id, st(id)); /* first look: the state the thing starts in is the one the model knows */ const cur = st(id); if (wrote.has(id) && cur && cur !== wrote.get(id)) { wrote.set(id, cur); override(id, cur); } } }
  function portsFor(valve) { const r = routing[valve]; if (r) for (const [id, s] of Object.entries(r)) setNode(id, s); }
  function applyNodes() {
    if (!S) return;
    adopt();
    setNode(ids.cover, S.cover); setNode(ids.fillValve, S.fillOn ? 'open' : 'closed');
    if (st(ids.mp) !== S.valve && app.states(ids.mp).includes(S.valve)) { setNode(ids.mp, S.valve); portsFor(S.valve); }
  }
  // a state changed by a person, a scenario or the context menu: the settings follow it
  // a person's change of a pool thing (the context menu, the inspector, a tool) becomes a setting: pump and heat pump off = off, the cover and the multiport as set
  // Every such change is also an EVENT of the day (like pool.set): the model replays the day from its start when the clock goes back (day0), and a change that was not an event was lost then,
  // which put the cover back to "auto" a moment after a person had opened it. A person's explicit state wins over "auto": the rule is paused and the log says so.
  const evH = () => { const c = clockNow(); return c ? Math.min(S.h, c.h) : S.h; };   // the model can be a step ahead of the clock: an event after the clock would not be replayed when the day is run again
  const mark = patch => { if (S) events.push({ h: evH(), kind: 'set', patch }); };
  function override(id, state) {
    if (id === ids.pump) { if (state === 'off') { set.pump = 'off'; mark({ pump: 'off' }); } else if (set.pump === 'off') { set.pump = 'auto'; mark({ pump: 'auto' }); } }
    else if (id === ids.hp) { if (state === 'off') { set.heatPump = 'off'; mark({ heatPump: 'off' }); } else if (set.heatPump === 'off') { set.heatPump = 'auto'; mark({ heatPump: 'auto' }); } }
    else if (id === ids.cover) {
      if (state === 'closed' && occupied()) { setNode(ids.cover, S.cover); if (app.log) app.log('warn', 'pool', t('The cover stays open while someone is in the pool')); return false; }
      if (state !== S.cover || set.cover === 'auto') { const was = set.cover; set.cover = state; S.cover = state; mark({ cover: state }); if (was === 'auto' && app.log) app.log('info', 'pool', t('The pool cover was set by hand: the automatic rule (closed at night, in rain and in the cold) is paused until you choose auto again')); }
    }
    else if (id === ids.mp) {
      if (state === 'backwash' && !S.bw) { events.push({ h: evH(), kind: 'backwash' }); startBackwash(); set.valve = 'filter'; portsFor('backwash'); driveClock(); }   // the handle on BACKWASH starts the cycle (3 min, then rinse), as the Backwash button does
      else if (state !== S.valve && state !== 'backwash') { S.valve = state; set.valve = state; S.bw = null; portsFor(state); mark({ valve: state }); }
    }
    else if (id === ids.fillValve) { if (state === 'open' && !S.fillOn) S.fillForce = true; }
    else return false;
    return true;
  }
  let snap = null, scenPre = null, scenEv = null;   // scenEv: how many events of the day there were when a scenario started: the ones it adds (its `off` things become settings) go when it stops   // the model before a batch of state changes (a reset, a scenario): these are not a person's choices
  app.on('state', e => {
    if (busy || !e || !S) return;
    if (app.batchChanging) { if (!snap) snap = { set: clone(set), cover: S.cover, valve: S.valve, fillOn: S.fillOn, fillForce: S.fillForce, bw: S.bw ? { ...S.bw } : null }; return; }
    if (override(e.id, e.state)) changed('state');
  }, { first: true });   // first: the services layer reacts to a state change by recomputing and the clock sync then writes the model's cover back over the person's choice if the model has not seen it yet
  app.on('scenario', r => {
    // the batch is over: put the model back as it was, then let what the scenario cut act on the settings (cover left open, heat pump off, a port of the multiport closed = a backwash)
    if (r && r.off && snap && !scenPre) scenPre = snap;   // what the model was before the scenario: put back when it ends
    const back = !r && scenPre ? scenPre : snap;
    if (back && S) { set = clone(back.set); S.cover = back.cover; S.valve = back.valve; S.fillOn = back.fillOn; S.fillForce = back.fillForce; S.bw = back.bw ? { ...back.bw } : null; }
    if (!r) { if (scenPre && scenEv != null) events.length = Math.min(events.length, scenEv); scenEv = null; scenPre = null; }
    snap = null;
    if (S) {
      if (r && r.off) {
        if (scenEv == null) scenEv = events.length;
        for (const id of r.off) { const s = th(id) && th(id).hasState ? st(id) : null; if (s && id !== ids.mp) override(id, s); }
        if (r.off.includes(ids.retPort) && S.valve !== 'backwash') { S.valve = 'backwash'; set.valve = 'backwash'; startBackwash(); }
      }
      setNode(ids.pump, set.pump === 'off' ? 'off' : 'on'); setNode(ids.hp, set.heatPump === 'off' ? 'off' : 'on'); applyNodes();
    }
    changed('scenario');
  });

  // ---------------------------------------------------------------- the state variables, warnings, the water use
  function levelOf(vid, tid, v) { try { const l = SV().levelOf(vid, tid, v); return l ? l.id : null; } catch { return null; } }
  const VARS = { 'pool-water-temperature': [ids.water, () => S.Tw], 'pool-water-level': [ids.water, () => S.level], 'pool-ph': [ids.water, () => S.ph], 'pool-redox': [ids.water, () => S.redox], 'pool-turnover-today': [ids.water, () => S.today.circH], 'pool-filter-pressure': [ids.filter, () => S.fp], 'pool-flow': [ids.flow, () => (S && S.lastFlow) || 0] };
  function provideVars() { const sv = SV(); if (!sv) return; for (const [vid, [tid, f]] of Object.entries(VARS)) sv.provide(vid, id => (S && id === tid ? +f().toFixed(3) : (sv.variable(vid).default))); }
  const WARN = { 'pool-water-level-low': 'Pool water level is low', 'pool-filter-pressure-dirty': 'Pool filter is dirty: backwash needed', 'pool-ph-high': 'Pool pH is too high', 'pool-ph-low': 'Pool pH is too low', 'pool-redox-low': 'Pool chlorine (redox) is low', 'pool-redox-high': 'Pool chlorine (redox) is high' };
  function warnings() {
    if (!S) return;
    for (const [vid, [tid, f]] of Object.entries(VARS)) {
      const lv = levelOf(vid, tid, f()), key = vid;
      const prev = lastLevel.get(key); lastLevel.set(key, lv);
      if (lv && lv !== prev && WARN[lv] && prev !== undefined && app.log) app.log('warn', 'pool', t(WARN[lv]) + ' (' + t('simulated') + ')', { variable: vid, level: lv });
    }
    const ice = S.Tw <= 0.05, pi = lastLevel.get('ice'); lastLevel.set('ice', ice); if (ice && !pi && app.log) app.log('warn', 'pool', t('The pool water is freezing') + ' (' + t('simulated') + ')', {});
  }
  const lastLevel = new Map();
  let meterLast = 0;
  function meter() {   // the make-up water is drawn after the house's water meter: the reading of the indoor meter goes up by what the pool took
    const sv = SV(); if (!sv || !S) return; const id = 'water-meter', d = S.fillTotalM3 - meterLast; if (Math.abs(d) < 1e-6) return;
    if (d < 0) { meterLast = S.fillTotalM3; return; }
    try { const cur = sv.getValue('water-meter-reading', id); sv.writeSim('water-meter-reading', [[id, (typeof cur === 'number' ? cur : 0) + d]]); meterLast = S.fillTotalM3; } catch { /* no meter */ }
  }
  function publish() { applyNodes(); warnings(); meter(); app.emit('pool', { what: 'sim', state: brief() }); }
  const changed = what => { if (S) { applyNodes(); } app.emit('pool', { what, state: S ? brief() : null }); app.requestRender && app.requestRender(); };

  // ---------------------------------------------------------------- the clock drives the model
  let busyClock = false, lastErr = 0;
  function sync() {
    if (busyClock || busy) return; const c = clockNow(); if (!c) return; busyClock = true;
    try { if (advanceTo(c.date, c.h)) publish(); } catch (e) { if (Date.now() - lastErr > 5000) { lastErr = Date.now(); console.warn('[building] the pool model', e); } } finally { busyClock = false; }
  }
  for (const ev of ['time', 'weather', 'svclive', 'ready']) app.on(ev, () => { if (ev === 'weather') { wcache.clear(); if (S) { const c = clockNow(); S = null; day0 = null; if (c) reinit(c.date, c.h); } } sync(); });
  // a backwash with the clock stopped: the clock is moved on for the 4 minutes, a tenth of a second per model minute
  let bwTimer = null;
  function driveClock() {
    if (bwTimer || !app.sun || !app.sun.set) return;
    bwTimer = app.addTicker ? app.addTicker(dt => { if (!S || !S.bw) { bwTimer = null; return false; } if (app.sun.isPlaying && app.sun.isPlaying()) return; const c = clockNow(); app.sun.set({ date: c.date, time: Math.min(23.99, c.h + 1 / 60 * Math.max(0.2, dt * 6)) }); }, { fps: 12 }) : null;
  }

  // ---------------------------------------------------------------- the API
  // pool-drain.js moves water out of the basin and back: by volume, at once (the model's own steps go on from the new level; a replay of the day starts from it too)
  function shiftVolume(dM3) {
    if (!S) { const c = clockNow(); if (c) advanceTo(c.date, c.h); } if (!S) return null;
    const v0 = poolVolumeAt(S.level, p), v1 = cl(v0 + dM3, 0, p.volumeM3 + 0.06 * p.areaM2), l1 = poolLevelFor(v1, p), d = l1 - S.level;
    S.level = l1; if (day0) day0.level += d; keepLevel = l1 < -6 ? l1 : null; changed('drain'); return { volumeM3: v1, levelCm: l1, movedM3: v1 - v0 };
  }
  const brief = () => S && ({ date: S.date, hour: S.h, waterC: +S.Tw.toFixed(2), levelCm: +S.level.toFixed(2), volumeM3: +poolVolumeAt(S.level, p).toFixed(3), empty: poolVolumeAt(S.level, p) <= p.emptyM3, filterBar: +S.fp.toFixed(3), ph: +S.ph.toFixed(2), redoxMv: Math.round(S.redox), valve: S.valve, cover: S.cover, hpRunning: !!S.hp, filling: S.fillOn, backwash: S.bw ? { ...S.bw } : null });
  function setSettings(patch = {}) {
    if (patch.cover === 'closed' && occupied()) throw new Error(t('The cover stays open while someone is in the pool'));
    const keys = Object.keys(patch), bad = keys.filter(k => !['pump', 'heatPump', 'setPoint', 'cover', 'valve', 'autoFill', 'lights', 'season', 'fill'].includes(k));
    if (bad.length) throw new Error('Unknown pool setting "' + bad[0] + '". Settings: pump (auto|on|off), heatPump (auto|on|off), setPoint (15-32), cover (auto|open|closed), valve (filter|backwash|rinse|waste|recirculate|closed), autoFill (bool), lights (auto|on|off), season (season|all|off).');
    const one = (k, ok) => { if (k in patch && !ok(patch[k])) throw new Error(k + ' must be one of the allowed values: ' + JSON.stringify(patch[k]) + ' is not.'); };
    one('pump', v => ['auto', 'on', 'off'].includes(v)); one('heatPump', v => ['auto', 'on', 'off'].includes(v)); one('cover', v => ['auto', 'open', 'closed'].includes(v)); one('lights', v => ['auto', 'on', 'off'].includes(v));
    one('season', v => ['season', 'all', 'off'].includes(v)); one('valve', v => ['filter', 'backwash', 'rinse', 'waste', 'recirculate', 'closed'].includes(v)); one('setPoint', v => +v >= 15 && +v <= 32); one('autoFill', v => typeof v === 'boolean');
    const wasCover = set.cover, patch2 = { ...patch }; if ('setPoint' in patch2) patch2.setPoint = +patch2.setPoint; delete patch2.fill;
    if (S) events.push({ h: evH(), kind: 'set', patch: patch2 });
    Object.assign(set, patch2);
    if (!S) return { ...set };
    if ('pump' in patch) setNode(ids.pump, set.pump === 'off' ? 'off' : 'on');
    if ('heatPump' in patch) setNode(ids.hp, set.heatPump === 'off' ? 'off' : 'on');
    if ('cover' in patch && patch.cover !== 'auto') { if (wasCover === 'auto' && app.log) app.log('info', 'pool', t('The pool cover was set by hand: the automatic rule (closed at night, in rain and in the cold) is paused until you choose auto again')); S.cover = patch.cover; }
    if ('valve' in patch) { S.bw = null; S.valve = patch.valve; }
    if ('fill' in patch && patch.fill) S.fillForce = true;
    if ('season' in patch) { for (const k of [...wcache.keys()]) if (k) { /* the weather is the same */ } }
    sync(); changed('set'); return { ...set };
  }
  function backwash() {
    if (!S) { const c = clockNow(); if (c) advanceTo(c.date, c.h); } if (!S) throw new Error('The pool model needs a weather source (Weather panel).');
    events.push({ h: S.h, kind: 'backwash' }); startBackwash(); set.valve = 'filter'; applyNodes(); driveClock(); changed('backwash'); return brief();
  }
  // a whole day from a given state, apart from the page's own state: {state, set, av, season, dt}
  function simulateDay(date, o = {}) {
    const p2 = o.params ? { ...p, ...o.params } : p, s = o.state ? clone(o.state) : newState(date, o.Tw0 != null ? o.Tw0 : 20, p2), set2 = { ...defaultSettings(p2), ...(o.set || {}) };
    s.date = date; s.h = o.from || 0; s.today = blankToday(); if (!o.state) s.cover = set2.cover === 'closed' ? 'closed' : 'open';
    const av = o.av || fullAv(), cfg = { set: set2, av, p: p2, ...(o.season !== undefined ? { season: o.season } : {}) }, dt = o.dt || 0.25;
    const wx = o.wx || ((d, h) => wxAt(d, h)); if (!wx(date, 12)) return null;
    const hours = [], T = [], sum = blankToday(), res = advance(s, o.to || 24, wx, () => cfg, dt);
    for (const r of res) { T.push(+(s.Tw - 0).toFixed(3)); }
    const series = [], s2 = o.state ? clone(o.state) : null; void s2;
    return { date, Tw0: o.state ? o.state.Tw : (o.Tw0 != null ? o.Tw0 : 20), Tw1: s.Tw, state: s, steps: res, today: s.today, set: set2 };
  }
  const SIMDAY_CACHE = new Map();
  // hourly arrays of a day for the readings card and the year view (the model of the page's own settings from the day's start, or a hypothetical start)
  function dayCurve(date) {
    const d = date || (S && S.date); if (!d || !wxOn()) return null;
    const key = d + '|' + wxKey() + '|' + JSON.stringify(set); let c = SIMDAY_CACHE.get(key); if (c) return c;
    const base = S && d === S.date && day0 ? clone(day0) : spinUp(d), s = base; s.date = d; s.h = 0; s.today = blankToday();
    const out = { date: d, T: [], level: [], pump: [], hp: [], h: [] }, cf = { set: { ...set }, av: avail(), p };
    for (let k = 0; k < 48; k++) { const r = advance(s, (k + 1) / 2, wxFn, () => cf, 0.25); out.h.push((k + 1) / 2); out.T.push(+s.Tw.toFixed(2)); out.level.push(+s.level.toFixed(2)); out.pump.push(r.some(x => x.pumpRun) ? 1 : 0); out.hp.push(r.some(x => x.hpRun) ? 1 : 0); }
    out.today = s.today; out.T0 = base.Tw; if (SIMDAY_CACHE.size > 30) SIMDAY_CACHE.clear(); SIMDAY_CACHE.set(key, out); return out;
  }
  // the year, day by day on the weather source: the monthly mean water temperature, the heat pump electricity, the evaporation, the make-up water
  async function year(o = {}) {
    if (!wxOn()) throw new Error('The pool year needs a weather source (Weather panel).');
    const cfgSet = { ...defaultSettings(p), ...(o.set || {}) }, av = fullAv(), cfg = { set: cfgSet, av, p }, s = newState(o.startDate || '2025-01-01', o.Tw0 != null ? o.Tw0 : 6, p); s.cover = 'closed';
    const months = Array.from({ length: 12 }, () => ({ days: 0, TwSum: 0, TwMin: 99, TwMax: -99, el: 0, elPump: 0, elHp: 0, elOther: 0, evapMm: 0, evapL: 0, fillM3: 0, qHp: 0 }));
    const yearNo = o.year || 2025, src = o.source || (app.weather.source && app.weather.source());
    const daily = []; let n = 0; const dayList = app.weather.daysOfYear(yearNo);
    for (const date of dayList) {
      const rows = app.weather.irradianceDay(date, { stepMinutes: 60, ...(src ? { source: src } : {}) });
      if (!rows.length) continue;
      const wx = (d, h) => { const r = rows[cl(Math.floor(h), 0, rows.length - 1)]; return { T: r.T, RH: r.RH, wind: r.wind, cloud: r.cloud, ghi: r.ghi, precip: r.precip || 0, elev: r.elevation }; };
      s.date = date; s.h = 0; s.today = blankToday(); const res = advance(s, 24, wx, () => cfg, 1);
      const m = months[monthOf(date) - 1], T = s.today; daily.push({ date, waterC: s.Tw, kwh: T.elPump + T.elHp + T.elDosing + T.elControl + T.elLights + T.elCover, evapMm: T.evapMm, evapL: T.evapL, fillM3: T.fillM3, heatPumpKwh: T.elHp }); m.days++; m.TwSum += s.Tw; m.TwMin = Math.min(m.TwMin, s.Tw); m.TwMax = Math.max(m.TwMax, s.Tw);
      m.elPump += T.elPump; m.elHp += T.elHp; m.elOther += T.elDosing + T.elControl + T.elLights + T.elCover; m.el += T.elPump + T.elHp + T.elDosing + T.elControl + T.elLights + T.elCover; m.evapMm += T.evapMm; m.evapL += T.evapL; m.fillM3 += T.fillM3; m.qHp += T.qHp;
      if (s.level < -3 && set.autoFill !== false) { /* the auto-fill closes at 0 in the next steps */ }
      if (++n % 40 === 0) { if (o.onProgress) o.onProgress(n / dayList.length); await new Promise(r => setTimeout(r, 0)); }
    }
    const out = months.map((m, i) => ({ month: i + 1, days: m.days, meanWaterC: m.days ? +(m.TwSum / m.days).toFixed(2) : null, minWaterC: m.days ? +m.TwMin.toFixed(1) : null, maxWaterC: m.days ? +m.TwMax.toFixed(1) : null, kwh: +m.el.toFixed(1), pumpKwh: +m.elPump.toFixed(1), heatPumpKwh: +m.elHp.toFixed(1), otherKwh: +m.elOther.toFixed(1), evaporationMm: +m.evapMm.toFixed(0), evaporationL: Math.round(m.evapL), makeUpM3: +m.fillM3.toFixed(2), heatPumpThermalKwh: +m.qHp.toFixed(0) }));
    const season = out.filter(m => p.seasonMonths.includes(m.month)), sum = (a, k) => a.reduce((x, m) => x + m[k], 0);
    return { source: src, year: yearNo, settings: cfgSet, daily, months: out, totals: { kwh: +sum(out, 'kwh').toFixed(0), seasonKwh: +sum(season, 'kwh').toFixed(0), heatPumpKwh: +sum(out, 'heatPumpKwh').toFixed(0), pumpKwh: +sum(out, 'pumpKwh').toFixed(0), evaporationMm: +sum(season, 'evaporationMm').toFixed(0), makeUpM3: +sum(out, 'makeUpM3').toFixed(1), assumedKwh: p.annualKwh } };
  }
  // the electricity of a day as 96 quarter-hours of W (the energy model's group "pool"): mode 'season' | 'all' | 'off'
  const ENERGY_CACHE = new Map(), ENERGY_END = new Map();
  function energyDay(date, o = {}) {
    const mode = o.mode || set.season || 'season', W = new Float32Array(96); if (mode === 'off') return W;
    const month = monthOf(date), inSeason = p.seasonMonths.includes(month); if (mode === 'season' && !inSeason) return W;
    const key = [date, mode, wxOn() ? wxKey() : 'profile', JSON.stringify(set), JSON.stringify(avail())].join('|'); let c = ENERGY_CACHE.get(key); if (c) return c;
    if (wxOn()) {
      const bk = [mode, wxKey(), JSON.stringify(set), JSON.stringify(avail())].join('|'), prev = ENERGY_END.get(bk + '|' + addDay(date, -1));
      let s; if (prev) { s = clone(prev); s.date = date; s.h = 0; s.today = blankToday(); } else { s = spinUp(date); s.cover = 'closed'; }
      const cf = { set: { ...set, season: 'all' }, av: avail(), p, season: true };
      if (mode === 'all' && !inSeason) { /* all year: the plant runs in winter too: the block is the rule of thumb of the water temperature */ }
      for (let q = 0; q < 96; q++) { const r = advance(s, (q + 1) / 4, wxFn, () => cf, 0.25); const kwh = r.reduce((a, x) => a + x.elPump + x.elHp + x.elDosing + x.elControl + x.elLights + x.elCover, 0); W[q] = kwh * 4000; }
      if (ENERGY_END.size > 800) ENERGY_END.clear(); ENERGY_END.set(bk + '|' + date, clone(s));
    } else {   // the data's profile: the month's kWh over the filtration block, the control all day, the lights in the evening
      const kwhDay = p.monthlyKwh ? p.monthlyKwh[month - 1] / DAYS[month - 1] : p.annualKwh / 153, hrs = filtrationHours(p, month), a = p.centreHour - hrs / 2, b = p.centreHour + hrs / 2, ctl = p.controlKw * 24;
      const rest = Math.max(0, kwhDay - ctl); for (let q = 0; q < 96; q++) { const h = (q + 0.5) / 4; W[q] = p.controlKw * 1000 + (h >= a && h < b ? rest * 1000 / hrs : 0); }
    }
    if (ENERGY_CACHE.size > 80) ENERGY_CACHE.clear(); ENERGY_CACHE.set(key, W); return W;
  }
  // the cover left open against closed over a night (18:00 to 08:00 of the next day, from the day's state at 18:00)
  function coverComparison(date) {
    const d = date || (S && S.date) || (clockNow() || {}).date; if (!d || !wxOn()) return null;
    const run = cover => {
      const s = spinUp(d); s.h = 0; advance(s, 18, wxFn, () => ({ set: { ...set, cover: 'closed' }, av: avail(), p, season: true }), 0.25);
      const T0 = s.Tw, evap0 = s.today.evapMm; s.today = blankToday();
      const cf = { set: { ...set, cover, heatPump: 'off' }, av: avail(), p, season: true };
      advance(s, 24, wxFn, () => cf, 0.25); const d2 = addDay(d, 1); s.date = d2; s.h = 0; advance(s, 8, wxFn, () => cf, 0.25);
      return { T0, T1: s.Tw, dT: s.Tw - T0, evapMm: s.today.evapMm, kwhLost: -s.today.net };
    };
    return { date: d, open: run('open'), closed: run('closed') };
  }
  const params = () => JSON.parse(JSON.stringify({ ...p, settingsDefault: defaultSettings(p) }));
  model = {
    P, p, svc, data, ids,
    state: () => (S ? { ...brief(), settings: { ...set }, today: { ...S.today }, fillTotalM3: S.fillTotalM3, turnovers: S.today.circH * p.flowM3h / p.volumeM3, simulated: true } : null),
    raw: () => S, settings: () => ({ ...set }), set: setSettings, backwash, day: (date, o) => simulateDay(date, o), dayCurve, year, params, energy: (date, o) => energyDay(date, o), energyDay, coverComparison, spinUp: date => { const s = spinUp(date); return { ...brief.call(null), ...s }; },
    available: () => wxOn(), sync, step, newState, advance, shiftVolume, volume: () => (S ? poolVolumeAt(S.level, p) : p.volumeM3), volumeAt: l => poolVolumeAt(l, p), surfaceAt: l => poolSurfaceAt(l, p), levelFor: v => poolLevelFor(v, p), filtrationHours: m => filtrationHours(p, m), compound: () => poolCompound(P), avail, wxDay,
    energyParams: () => ({ pool: ['season', 'all', 'off'] }),
    openSection: () => { if (app.shell && app.shell.openSide) app.shell.openSide('services'); app.emit('pool', { what: 'open' }); },
    reset: () => { set = defaultSettings(p); S = null; day0 = null; events = []; keepLevel = null; sync(); changed('reset'); },
  };
  app.pool = model;
  // the states the pool's own rules set while a setting is on auto (the cover by the clock and the weather, the pump and the heat pump, the auto-fill valve by the level)
  if (app.modelStates) app.modelStates.push(id => (id === ids.cover && set.cover === 'auto') || (id === ids.pump && set.pump === 'auto') || (id === ids.hp && set.heatPump === 'auto') || (id === ids.fillValve && set.autoFill));
  // reset('simulation') puts the pool back as on a fresh load: the settings (cover, pump, heat pump, valve ... on auto), a model started again from the clock, the events of the day forgotten
  if (app.registerReset) app.registerReset('simulation', () => { const ch = JSON.stringify(set) !== JSON.stringify(defaultSettings(p)) || events.length > 0; model.reset(); return ch ? 'swimming pool' : false; }, 'swimming pool', () => ({ settings: { ...set }, events: events.length }));
  // the year view (yearview.js): channels for the water temperature, the electricity and the evaporation, from the model on the weather source of the entry
  let yearReg = false; const yearCache = new Map();
  const yearOf = src => { const k = (src || '') + '|' + JSON.stringify(set) + '|' + wxKey(); if (!yearCache.has(k)) { if (yearCache.size > 4) yearCache.clear(); yearCache.set(k, year({ source: src })); } return yearCache.get(k); };
  function registerYear() {
    if (yearReg || !app.yearview || !app.yearview.registerChannel) return; yearReg = true;
    const mk = (id, label, unit, key, agg, dec) => ({ id, group: 'pool', label: t(label), en: label, unit, decimals: dec, aggregate: agg, src: 'sim', compute: async (dates, o) => { const y = await yearOf(o && o.source); return dates.map((d, i) => (y.daily[i] ? y.daily[i][key] : NaN)); } });
    try { for (const c of [mk('pool_water', 'Pool water temperature (simulated)', '°C', 'waterC', 'mean', 1), mk('pool_el', 'Pool electricity (simulated)', 'kWh', 'kwh', 'sum', 2), mk('pool_evap', 'Pool evaporation (simulated)', 'mm', 'evapMm', 'sum', 1)]) app.yearview.registerChannel(c); } catch (e) { console.warn('[building] the pool year channels', e.message); }
  }
  // terminal: pool | pool set <key> <value> | pool backwash | pool day [date] | pool year
  function registerTerminal() {
    if (!app.terminal || !app.terminal.register) return false;
    const words = a => (Array.isArray(a) ? a : (a && a._ ? a._ : []));
    app.terminal.register({ name: 'pool', summary: t('The simulated swimming pool: state, settings, backwash, a day, the year'), usage: 'pool [set <pump|heatPump|setPoint|cover|valve|lights|season> <value> | backwash | day [date] | year]', group: 'pool',
      async run(args, io) {
        const w = words(args), c = w[0] || 'state';
        try {
          if (c === 'state') { const s = model.state(); if (!s) { io.error(t('The pool model needs a weather source: choose one in the Weather panel.')); return; } io.kv([[t('Water temperature'), s.waterC + ' °C'], [t('Water level'), s.levelCm + ' cm'], ['pH', s.ph], ['redox', s.redoxMv + ' mV'], [t('Filter pressure'), s.filterBar + ' bar'], [t('Valve position'), s.valve], [t('Cover'), s.cover], [t('Heat pump'), s.hpRunning ? t('running') : t('idle')], [t('Source'), t('Simulated (heat balance on the weather graph)')]]); io.data = s; }
          else if (c === 'set') { const k = w[1], v = w[2]; if (!k || v == null) { io.error(t('Which setting and value?'), 'pool set cover closed'); return; } const r = setSettings({ [k]: k === 'setPoint' ? +v : k === 'autoFill' ? v === 'true' : v }); io.ok(JSON.stringify(r)); io.data = r; }
          else if (c === 'backwash') { const s = backwash(); io.ok(t('backwash')); io.data = s; }
          else if (c === 'day') { const d = dayCurve(w[1]); if (!d) { io.error(t('The pool model needs a weather source: choose one in the Weather panel.')); return; } io.kv([['date', d.date], [t('Water temperature'), d.T0.toFixed(1) + ' → ' + d.T[d.T.length - 1] + ' °C'], [t('Evaporation'), d.today.evapMm.toFixed(1) + ' mm'], [t('Electricity today'), (d.today.elPump + d.today.elHp + d.today.elDosing + d.today.elControl + d.today.elLights + d.today.elCover).toFixed(2) + ' kWh']]); io.data = d; }
          else if (c === 'year') { io.dim(t('Running the year…')); const y = await year(); io.table(['month', '°C', 'kWh', 'heat pump kWh', 'mm', 'm³'], y.months.map(m => ({ month: m.month, c: m.meanWaterC, kwh: m.kwh, hp: m.heatPumpKwh, mm: m.evaporationMm, m3: m.makeUpM3 }))); io.data = y.totals; }
          else io.error(t('Unknown command "{name}".', { name: 'pool ' + c }), 'pool [set | backwash | day | year]');
        } catch (e) { io.error(e.message); }
      } });
    return true;
  }
  if (!registerTerminal()) { app.on('ready', registerTerminal); setTimeout(registerTerminal, 500); }
  app.on('year', registerYear); app.on('ready', registerYear); setTimeout(registerYear, 0);
  const boot = () => { provideVars(); sync(); if (data.poolDrain) import('./pool-drain.js').then(m => m.initPoolDrain(svc, data)).catch(e => console.error('[building] the pool draining failed to start', e)); import('./pool-view.js').then(m => m.initPoolView(model)).catch(e => console.error('[building] the pool view failed to start', e)); import('./pool-ui.js').then(m => m.initPoolUi(model)).catch(e => console.error('[building] the pool section failed to start', e)); };
  if (app.statevars) boot(); else app.on('ready', boot);
  return model;
}
