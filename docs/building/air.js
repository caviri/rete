// CO2 in every room and basic wind (data 2026-12-04 `air`). SIMULATED: a simple multi-zone model, not a measurement and not a flow simulation (no CFD, no mixing inside a room).
// Everything advances on the PAGE CLOCK (the sun's date and time, event 'time'), like gas-live.js. Without `air` in the data (the 2026-12-03 file) this module does nothing and the kitchen
// stays with gas-live.js.
//
//   rooms        one well-mixed CO2 concentration C_i (ppm) per room (7). V dC/dt = 1e6 G + sum_in Q (C_src - C), G in m3/h of CO2, Q in m3/h. Exact step: the matrix exponential of the
//                7 x 7 system with constant flows (scaling and squaring), so any time step is stable, also a clock that jumps hours (flows are those of the end of the step).
//   people       G = 0.018 m3/h (18 l/h at rest, the data's co2PerPersonLph) x persons; persons = the state variable room-occupancy of the room (the data's occupancy.default only when the page has
//                no such variable). Nobody is there by default (the variable's default is 0).
//   hob          the kitchen only: app.gas.co2Source() (gas-live.js): CO2 of the lit burners that the hood does not capture. gas-live.js no longer writes room-co2 while this module is active.
//   stove        closed, room-sealed firebox: no CO2 into the room while its door is closed (air.stove.doorSpill, rule-stove-door-co2: with the door OPEN and the stove lit the room of the stove gets the CO2 of the fire
//                at rated output x 0.02, or x 0.10 while rule-stove-flue-spillage holds; the figures are the data's, typical values and assumptions). rule-stove-flue-spillage decides whether flue gas can spill (cold flue in the first 10 minutes, or the room pulled below the
//                hot draught by an extract device without make-up air): the page then WARNS and says so, it adds no CO2, because the data gives no spill fraction.
//   fixed        infiltration 0.1 per hour (always) and the ventilation unit's 0.5 per hour (while it runs): outdoor air in, the same out. The KITCHEN takes gas-live.js's own figures (the extract
//                point's 60 m3/h plus 0.2 per hour, plus the hood's flow) so that its CO2 stays what it was; the data's 0.6 per hour for the kitchen is lower (reported).
//   wind         the weather's wind speed U10 (m/s, at 10 m) and direction (degrees it comes FROM, from true north), what-if included. Without an active weather source: no wind, the outdoor
//                temperature of the thermal day (else 10 C).
//   openings     14 (air.openings): free area A of the state (closed, tilted, open, the roof window's own states), Cd (0.6; the roof window's areas are effective: Cd 1).
//                Pressure across an opening, inside minus outside:   dp = p_room + S z - 0.5 rho Cp U_z^2
//                  U_z = U10 (z / 10)^0.25                    wind at the height z of the opening (power law, data)
//                  Cp = table of the data by the angle between where the wind comes from and the opening's outward normal (facade, or roof30 for the roof window), linear
//                  S = rho g (Ti - To) / Ti per metre          stack, rho 1.2, temperatures in kelvin (the data's formula); z above the ground floor
//                Flow into the room Q = -Cd A sqrt(2 / rho) dp / (dp^2 + e^2)^(1/4)   (an orifice, smoothed below 5 mPa so that the solver has a derivative).
//   network      the room pressures p_i (7 unknowns) are solved so that the flows into every room add to zero (damped Newton, a few steps): exterior openings, the connections of
//                air.connections (the doors by their state: open area, or the undercut; the open boundaries always open, Cd 0.6) and a leakage path per room to the outside (Cd A so that
//                the data's infiltration flows at 4 Pa; its Cp is the mean of the four facades for this wind, at the room's mid height; no stack term, it is the reference, so infiltration is not counted twice). A closed house has no net flow.
//   single-sided where the open openings of a connected group of rooms are all on ONE facade (or one opening) the network gives little, so the usual single-sided exchange is added
//                to each opening, the same volume in and out:  Q_ss = sqrt(Qw^2 + Qs^2),  Qw = 0.025 A U10 (BS 5925),  Qs = Cd (A / 3) sqrt(g H |Ti - To| / Ti)  (H the height of the opening).
//                With openings on two or more facades (cross ventilation) the network alone is used.
//   not modelled air through the walls' pores, buoyancy between rooms of different temperature, mixing by turbulent exchange across a large open boundary (so a source stays in its room
//                unless a flow carries it away), wind shadow of trees and neighbours, the CO2 of the air in the ventilation ducts, the stove's combustion air (taken from outside).
//
// API: app.air = { active, state(), flows(), wind(), step(dtSeconds), reset(), setWindPressures(map | null) (optional, off by default: the wind simulation's mean pressure in Pa on each opening replaces the table's wind term), windOverride(), occupancy(), setOccupancy(room, n), constants }, event 'air'.
import { app } from './app.js';
import { t, L, dl, fmtNum } from './i18n.js';
import { esc } from './shared.js';

const RHO = 1.2, G = 9.81, K0 = 273.15, EPS = 0.005;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const ORIFICE = dp => dp / Math.pow(dp * dp + EPS * EPS, 0.25);   // sign(dp) sqrt|dp|, smoothed at 0
const dORIFICE = dp => { const s = dp * dp + EPS * EPS; return (0.5 * dp * dp + EPS * EPS) * Math.pow(s, -1.25); };

// ---------- small linear algebra ----------
function solve(M, b) {   // Gaussian elimination with partial pivoting; M n x n (rows), b n; returns x or null
  const n = b.length, a = M.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-14) return null;
    if (p !== c) { const t0 = a[p]; a[p] = a[c]; a[c] = t0; }
    for (let r = c + 1; r < n; r++) { const f = a[r][c] / a[c][c]; if (f) for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = a[r][n]; for (let k = r + 1; k < n; k++) s -= a[r][k] * x[k]; x[r] = s / a[r][r]; }
  return x;
}
const mul = (A, B) => { const n = A.length, C = A.map(() => new Array(n).fill(0)); for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) { const a = A[i][k]; if (a) for (let j = 0; j < n; j++) C[i][j] += a * B[k][j]; } return C; };
export function expm(A) {   // scaling and squaring, Taylor series of 16 terms
  const n = A.length; let nrm = 0; for (const r of A) nrm = Math.max(nrm, r.reduce((s, v) => s + Math.abs(v), 0));
  let s = 0; while (nrm > 0.5 && s < 60) { nrm /= 2; s++; }
  const f = 2 ** -s, X = A.map(r => r.map(v => v * f)), I = A.map((r, i) => r.map((_, j) => (i === j ? 1 : 0)));
  let term = I.map(r => r.slice()), sum = I.map(r => r.slice());
  for (let k = 1; k <= 16; k++) { term = mul(term, X).map(r => r.map(v => v / k)); for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) sum[i][j] += term[i][j]; }
  for (let k = 0; k < s; k++) sum = mul(sum, sum);
  return sum;
}

export function initAir() {
  const data = app.systems, AIR = data && data.air;
  if (!AIR || !AIR.rooms || !AIR.openings || !AIR.connections) return null;
  const K = AIR.constants || {}, val = (o, d) => (o && typeof o === 'object' ? (o.value ?? d) : (o ?? d));
  const CD = val(K.dischargeCoefficient, 0.6), ALPHA = (K.windProfile && K.windProfile.alpha) ?? 0.25, UREF = (K.windProfile && K.windProfile.referenceHeightM) || 10;
  const CO2_PERSON = val(K.co2PerPersonLph, 18) / 1000, C_OUT = val(K.outdoorCo2Ppm, 450);
  const CP = AIR.pressureCoefficients || {}, TERRAIN = (AIR.site && AIR.site.terrainZ) ?? -0.3;
  const SV = () => app.statevars, st = id => { try { return app.getState(id); } catch { return undefined; } };
  const live = id => { try { return app.svc ? app.svc.isLive(id) : true; } catch { return true; } };
  const clock = () => { const g = app.sun.get(); return Date.parse(g.date + 'T00:00:00Z') / 3600000 + g.time; };
  const log = (level, msg, d) => { try { app.log && app.log(level, 'air', msg, d); } catch { /* no log */ } };

  // ---------- rooms ----------
  const zone = (data.thermal && data.thermal.zones || []).find(z => z.label === 'Küche');
  const KITCHEN = zone && zone.room;
  const dataRoom = new Map((data.rooms || []).map(r => [r.guid, r]));
  const rooms = AIR.rooms.map((r, i) => {
    const d = dataRoom.get(r.guid), z0 = d ? d.z0 : 0, z1 = d ? d.z1 : 2.5;
    return { i, guid: r.guid, label: r.label, V: r.volumeM3, infM3h: r.infiltrationM3h, mechM3h: r.mechanicalM3h, occDefault: (r.occupancy && r.occupancy.default) || 0,
      zMid: Math.max(0.3, (z0 + z1) / 2 - TERRAIN), C: C_OUT, kitchen: r.guid === KITCHEN };
  });
  const N = rooms.length, idx = new Map(rooms.map(r => [r.guid, r.i]));
  const openings = AIR.openings.filter(o => idx.has(o.room)).map(o => ({ ...o, i: idx.get(o.room), facadeKey: o.pressureCoefficientTable === 'roof30' ? 'roof' : String(Math.round(o.azimuthDeg)) }));
  const conns = AIR.connections.filter(c => c.rooms && c.rooms.length === 2 && idx.has(c.rooms[0]) && idx.has(c.rooms[1])).map(c => ({ ...c, a: idx.get(c.rooms[0]), b: idx.get(c.rooms[1]) }));
  const leakCdA = rooms.map(r => (r.infM3h / 3600) / Math.sqrt(2 * 4 / RHO));   // Cd A [m2] that passes the infiltration at 4 Pa (the data's reference difference)
  const nameOf = i => { try { return SV().names.thing(rooms[i].guid); } catch { return rooms[i].label; } };

  // ---------- inputs ----------
  function weatherNow() {
    try { if (app.weather && app.weather.active && app.weather.active()) { const w = app.weather.now(); if (w) return { T: typeof w.T === 'number' ? w.T : 10, speed: Math.max(0, +w.wind || 0), fromDeg: ((+w.windDir || 0) % 360 + 360) % 360, active: true, simulated: !!(app.weather.simulated && app.weather.simulated()) }; } } catch { /* no weather */ }
    let T = 10; try { const l = app.thermal && app.thermal.last && app.thermal.last(); if (l && l.tOut) { const s = Math.round(app.sun.get().time * 6); T = l.tOut[clamp(s, 0, l.tOut.length - 1)]; } } catch { /* no thermal day */ }
    return { T, speed: 0, fromDeg: 0, active: false, simulated: false };
  }
  const roomT = i => { try { const v = SV().getValue('room-air-temperature', rooms[i].guid); return typeof v === 'number' ? v : 20; } catch { return 20; } };
  const occ = i => { try { const sv = SV(); if (sv && sv.has('room-occupancy')) { const v = sv.getValue('room-occupancy', rooms[i].guid); if (typeof v === 'number') return v; } } catch { /* none */ } return rooms[i].occDefault; };
  const stateOf = o => st(o.guid) || 'closed';
  const areaOf = o => (o.freeAreaM2 && o.freeAreaM2[stateOf(o)]) || 0;
  const doorOpen = c => c.kind === 'open-boundary' || (c.element && st(c.element) === 'open');
  const connArea = c => (doorOpen(c) ? c.openAreaM2 : (c.closedLeakageAreaM2 || 0));
  const hrvOn = () => { try { return app.svc && app.svc.nodeById.has('hrv-unit') ? live('hrv-unit') && st('hrv-unit') !== 'off' : true; } catch { return true; } };
  const cpOf = (tbl, wdeg, az) => {
    const T = CP[tbl] || CP.facade; if (!T) return 0;
    let d = Math.abs((((wdeg - az) % 360) + 360) % 360); if (d > 180) d = 360 - d;
    const a = T.angleDeg, c = T.cp;
    for (let k = 1; k < a.length; k++) if (d <= a[k]) { const f = (d - a[k - 1]) / (a[k] - a[k - 1]); return c[k - 1] + f * (c[k] - c[k - 1]); }
    return c[c.length - 1];
  };

  // ---------- the flows ----------
  let SIMP = null;   // optional: the mean wind pressure (Pa) on each opening from the wind simulation (app.wind.windowPressures()), set by setWindPressures; null = the table of the data above (the default)
  const S = { C: rooms.map(() => C_OUT), last: null, flows: null, key: null, dirty: true, spill: { active: false, cold: false, under: false }, stoveSince: null, lastReal: 0, warned: false, people: [], sources: [], pub: rooms.map(() => C_OUT) };
  function solveNetwork(w, Tout) {
    const U10 = w.speed, qOf = z => 0.5 * RHO * Math.pow(U10 * Math.pow(Math.max(z, 1) / UREF, ALPHA), 2);
    const Cpmean = (cpOf('facade', w.fromDeg, 0) + cpOf('facade', w.fromDeg, 90) + cpOf('facade', w.fromDeg, 180) + cpOf('facade', w.fromDeg, 270)) / 4;
    const Ti = rooms.map(r => roomT(r.i)), Sr = Ti.map(T => RHO * G * (T - Tout) / (T + K0));
    const ex = [];   // exterior paths: opening or leak
    for (const o of openings) { const A = areaOf(o); if (A <= 0) continue; const z = o.centreHeightAboveGroundM, cp = cpOf(o.pressureCoefficientTable, w.fromDeg, o.azimuthDeg), cd = o.dischargeCoefficient ?? CD; ex.push({ o, id: o.guid, i: o.i, c: cd * A * Math.sqrt(2 / RHO), z, wind: SIMP && SIMP[o.guid] != null ? SIMP[o.guid] : qOf(z) * cp, A, cd }); }
    const nOpen = ex.length;
    for (const r of rooms) if (leakCdA[r.i] > 0) ex.push({ leak: true, id: 'leak-' + r.guid, i: r.i, c: leakCdA[r.i] * Math.sqrt(2 / RHO), z: 0, wind: qOf(r.zMid) * Cpmean, A: 0 });
    const cn = conns.map(c => ({ c, a: c.a, b: c.b, k: CD * connArea(c) * Math.sqrt(2 / RHO) })).filter(x => x.k > 0);
    const p = S.p && S.p.length === N ? S.p.slice() : new Array(N).fill(0);
    const resid = pp => {
      const F = new Array(N).fill(0);
      for (const e of ex) F[e.i] += -e.c * ORIFICE(pp[e.i] + Sr[e.i] * e.z - e.wind);
      for (const x of cn) { const q = x.k * ORIFICE(pp[x.a] - pp[x.b]); F[x.a] -= q; F[x.b] += q; }
      return F;
    };
    const nrm = F => F.reduce((s, v) => s + v * v, 0);
    let F = resid(p), it = 0;
    for (; it < 60 && Math.sqrt(nrm(F)) > 1e-9; it++) {
      const J = Array.from({ length: N }, () => new Array(N).fill(0));
      for (const e of ex) J[e.i][e.i] += -e.c * dORIFICE(p[e.i] + Sr[e.i] * e.z - e.wind);
      for (const x of cn) { const d = x.k * dORIFICE(p[x.a] - p[x.b]); J[x.a][x.a] -= d; J[x.a][x.b] += d; J[x.b][x.b] -= d; J[x.b][x.a] += d; }
      const dx = solve(J, F.map(v => -v)); if (!dx) break;
      let lam = 1, n0 = nrm(F), pn, Fn;
      for (let k = 0; k < 12; k++) { pn = p.map((v, i) => v + lam * dx[i]); Fn = resid(pn); if (nrm(Fn) < n0 || n0 < 1e-24) break; lam /= 2; }
      for (let i = 0; i < N; i++) p[i] = pn[i]; F = Fn;
    }
    S.p = p;
    // results in m3/h
    const inFromOut = new Array(N).fill(0), outToOut = new Array(N).fill(0), items = [];
    for (let k = 0; k < ex.length; k++) {
      const e = ex[k], dp = p[e.i] + Sr[e.i] * e.z - e.wind, Q = -e.c * ORIFICE(dp) * 3600;   // into the room
      if (Q > 0) inFromOut[e.i] += Q; else outToOut[e.i] -= Q;
      if (!e.leak) items.push({ e, net: Q, windPa: e.wind, stackPa: Sr[e.i] * e.z });
    }
    const inter = new Array(N * N).fill(0), connItems = [];   // inter[a*N+b] flow a -> b (m3/h) when positive
    for (const x of cn) { const q = x.k * ORIFICE(p[x.a] - p[x.b]) * 3600; if (q > 0) inter[x.a * N + x.b] += q; else inter[x.b * N + x.a] -= q; connItems.push({ x, q }); }
    // single-sided exchange per connected group when all its open openings face one side
    const grp = rooms.map((_, i) => i), find = i => (grp[i] === i ? i : (grp[i] = find(grp[i])));
    for (const x of cn) if (doorOpen(x.c)) grp[find(x.a)] = find(x.b);
    const facades = new Map(), exch = new Array(N).fill(0), ss = new Map();
    for (const it2 of items) { const g = find(it2.e.i); if (!facades.has(g)) facades.set(g, new Set()); facades.get(g).add(it2.e.o.facadeKey); }
    for (const it2 of items) {
      const g = find(it2.e.i); if (facades.get(g).size !== 1) continue;
      const o = it2.e.o, A = it2.e.A, Ti2 = Ti[it2.e.i] + K0, H = o.heightM || 1;
      const Qw = 0.025 * A * U10, Qs = it2.e.cd * (A / 3) * Math.sqrt(G * H * Math.abs(Ti[it2.e.i] - Tout) / Ti2), E = Math.sqrt(Qw * Qw + Qs * Qs) * 3600;
      ss.set(o.guid, { m3h: E, wind: Qw * 3600, stack: Qs * 3600 }); exch[it2.e.i] += E;
    }
    return { p, it, resid: Math.sqrt(nrm(F)) * 3600, inFromOut, outToOut, inter, items, connItems, ss, exch, U10, Tout, Ti, Sr, wind: w };
  }
  function drivenBy(windPa, stackPa) { const a = Math.abs(windPa) >= 0.3, b = Math.abs(stackPa) >= 0.3; return a && b ? 'both' : a ? 'wind' : 'stack'; }

  // sources and fixed exchange (m3/h) per room, the kitchen's from gas-live.js
  function stoveDoor(spill) {   // the CO2 of a lit stove whose door is open (air.stove.doorSpill of the data): rated CO2 x the share that reaches the room; 0 with the door closed or the stove out
    const ds = AIR.stove && AIR.stove.doorSpill, o = { room: ds ? ds.room : null, node: ds ? ds.node : null, lit: st('stove') === 'lit', doorOpen: !!ds && st(ds.node) === 'open', m3h: 0, fraction: 0, ratedM3h: ds ? ds.co2AtRatedOutput.m3h : 0, ruleHolds: !!(spill && spill.active) };
    if (ds && o.lit && o.doorOpen) { o.fraction = o.ruleHolds ? ds.fractions.doorOpenWhileSpillageRule : ds.fractions.doorOpen; o.m3h = ds.co2AtRatedOutput.m3h * o.fraction; }
    return o;
  }
  function sources() {
    S.spill = stoveSpill(weatherNow().T);
    const out = rooms.map(r => ({ guid: r.guid, people: Math.max(0, occ(r.i)), peopleM3h: 0, hobM3h: 0, stoveM3h: 0, fixedM3h: r.infM3h + (hrvOn() ? r.mechM3h : 0), hoodM3h: 0 }));
    const sd = stoveDoor(S.spill); S.stoveDoor = sd;
    if (sd.m3h > 0 && idx.has(sd.room)) out[idx.get(sd.room)].stoveM3h = sd.m3h;
    for (const s of out) s.peopleM3h = s.people * CO2_PERSON;
    try {
      const gs = app.gas && app.gas.co2Source && app.gas.co2Source();
      if (gs && idx.has(gs.room)) { const s = out[idx.get(gs.room)]; s.hobM3h = gs.co2M3h; s.fixedM3h = gs.exchangeM3h; s.hoodM3h = gs.hoodM3h; }
    } catch { /* no gas model */ }
    return out;
  }
  function stoveSpill(Tout) {   // rule-stove-flue-spillage
    const sv = AIR.stove, spill = { active: false, cold: false, under: false, lit: false, draughtColdPa: null, underPa: 0 };
    if (!sv || st('stove') !== 'lit') { return spill; }
    spill.lit = true; if (S.stoveSince == null) S.stoveSince = clock() - 1;   // lit before this module saw it: burning for long, a hot flue
    const dr = sv.draught || {}, H = dr.effectiveHeightM || 4.8, rho = T => 1.293 * K0 / (K0 + T);
    const draught = Tg => H * G * (rho(Tout) - rho(Tg)), minD = dr.minDraughtPa || 12, startMin = dr.startPhaseMinutes ?? 10;
    const tg = (clock() - S.stoveSince) * 60 < startMin ? (dr.coldFlueGasC ?? 20) : (dr.hotFlueGasC ?? 200);
    spill.cold = draught(tg) < minD; spill.draughtColdPa = +draught(tg).toFixed(1);
    try {
      const net = app.hood && app.hood.flow ? app.hood.flow() * (1 - clamp(app.hood.flapOpen ? app.hood.flapOpen() : 0, 0, 1)) : 0, ua = sv.underPressure || {}, cdA = CD * (ua.leakageAreaM2 || 0.00845);
      spill.underPa = net > 0 ? 0.5 * RHO * Math.pow(net / 3600 / cdA, 2) : 0; spill.under = net > 0 && spill.underPa > draught(dr.hotFlueGasC ?? 200);
    } catch { /* no hood */ }
    spill.active = spill.cold || spill.under; return spill;
  }
  function signature() {
    const w = weatherNow();
    return [openings.map(o => stateOf(o)).join(','), conns.map(c => (doorOpen(c) ? 1 : 0)).join(''), w.T.toFixed(1), w.speed.toFixed(2), Math.round(w.fromDeg), rooms.map(r => roomT(r.i).toFixed(0)).join(','), hrvOn() ? 1 : 0].join('|');
  }
  function ensure(force) {
    const key = signature();
    if (!force && !S.dirty && S.flows && key === S.key) return S.flows;
    const w = weatherNow(); S.key = key; S.dirty = false; S.flows = solveNetwork(w, w.T); return S.flows;
  }

  // ---------- the step ----------
  function integrate(hours, old) {
    if (!(hours > 0)) return;
    const f = old && S.flows ? S.flows : ensure(), src = old && S.sources && S.sources.length ? S.sources : sources(), n1 = N + 1, M = Array.from({ length: n1 }, () => new Array(n1).fill(0));
    S.sources = src;
    for (let r = 0; r < N; r++) {
      const V = rooms[r].V, out = f.inFromOut[r] + f.exch[r] + src[r].fixedM3h;
      let inRooms = 0; for (let j = 0; j < N; j++) { const q = f.inter[j * N + r]; if (q > 0) { M[r][j] += q / V; inRooms += q; } }
      M[r][r] = -(out + inRooms) / V; M[r][N] = (1e6 * (src[r].peopleM3h + src[r].hobM3h + src[r].stoveM3h) + out * C_OUT) / V;
    }
    const E = expm(M.map(row => row.map(v => v * hours))), x = [...S.C, 1];
    S.C = x.map((_, r) => (r < N ? E[r].reduce((s, v, k) => s + v * x[k], 0) : 1)).slice(0, N).map(v => Math.max(0, v));
    const spill = S.spill;
    if (spill.active && !S.warned) { S.warned = true; log('warn', t('The wood stove is lit and the flue is cold or the room is pulled below the draught: flue gas can spill into the room (rule-stove-flue-spillage). The page adds no CO₂ for it: the data gives no spill fraction.'), { rule: 'rule-stove-flue-spillage' }); }
    if (!spill.active) S.warned = false;
    publish(); app.emit('air', { what: 'step', hours });
  }
  // only the rooms whose rounded value changed are written (a room that stays at the outdoor value is never touched, so a value set by hand or by a test stays)
  function publish(all) {
    const sv = SV(); if (!sv) return;
    const list = rooms.map((r, i) => [r.guid, Math.round(S.C[i]), i]).filter(([, v, i]) => all || v !== S.pub[i]);
    for (const [, v, i] of list) S.pub[i] = v;
    try { if (list.length) sv.writeSim('room-co2', list.map(([g, v]) => [g, v])); } catch { /* the variable is absent */ }
  }
  // the clock: integrate what has passed since the last event, with the flows of the time before the change (events of a state first call catchUp())
  function catchUp(force, old) {
    const now = clock(); if (S.last == null) { S.last = now; return; }
    const dt = now - S.last; if (dt < 0) { S.last = now; return; }
    if (dt === 0) return;
    if (!force && dt < 1 / 60 && performance.now() - S.lastReal < 200) return;   // at most a few times a second while the clock plays
    S.last = now; S.lastReal = performance.now(); integrate(dt, old);
  }
  const touch = () => { S.dirty = true; scheduleUi(); };
  const RELEVANT = new Set(['stove', 'stove-door', 'hrv-unit', 'cooker-hood', 'hood-makeup-air-flap', 'gas-solenoid']);
  const ids = new Set([...openings.map(o => o.guid), ...conns.map(c => c.element).filter(Boolean)]);
  app.on('time', () => { S.dirty = true; catchUp(false, false); });
  app.on('air', () => scheduleUi());
  app.on('state', e => { if (!e) return; if (ids.has(e.id) || RELEVANT.has(e.id)) { catchUp(true, true); if (e.id === 'stove') S.stoveSince = st('stove') === 'lit' ? clock() : null; touch(); } });
  app.on('weather', () => { catchUp(true, true); touch(); });
  app.on('value', e => { if (e && ['room-occupancy', 'room-air-temperature'].includes(e.variable)) { catchUp(true, true); touch(); } });
  app.on('gas', e => { if (e && e.what !== 'advance') { catchUp(true, true); touch(); } });
  app.on('hood', () => { catchUp(true, true); touch(); });
  app.on('svclive', () => { catchUp(true, true); touch(); });
  app.on('ready', () => { S.last = clock(); });
  try { S.last = clock(); } catch { S.last = null; }

  // ---------- the API ----------
  function state() {
    const f = ensure(), src = sources(), r = {};
    rooms.forEach((rm, i) => {
      const exch = f.exch[i], fixed = src[i].fixedM3h, inOut = f.inFromOut[i] + exch + fixed;
      let inR = 0, outR = 0; for (let j = 0; j < N; j++) { inR += f.inter[j * N + i]; outR += f.inter[i * N + j]; }
      r[rm.guid] = { name: nameOf(i), co2Ppm: Math.round(S.C[i] * 10) / 10, airChangePerHour: +(inOut / rm.V).toFixed(3), inflowM3h: +(inOut + inR).toFixed(2), outflowM3h: +(f.outToOut[i] + exch + fixed + outR).toFixed(2), volumeM3: rm.V,
        sources: { persons: src[i].people, peopleCo2M3h: +src[i].peopleM3h.toFixed(4), hobCo2M3h: +src[i].hobM3h.toFixed(4), stoveCo2M3h: +src[i].stoveM3h.toFixed(4), fixedExchangeM3h: +fixed.toFixed(2), singleSidedM3h: +exch.toFixed(2), networkInM3h: +f.inFromOut[i].toFixed(2), networkOutM3h: +f.outToOut[i].toFixed(2), hoodM3h: +src[i].hoodM3h.toFixed(1) } };
    });
    return { rooms: r, simulated: true, stove: { ...S.spill, door: S.stoveDoor ? { open: S.stoveDoor.doorOpen, lit: S.stoveDoor.lit, ratedCo2M3h: S.stoveDoor.ratedM3h, fraction: S.stoveDoor.fraction, co2M3h: +S.stoveDoor.m3h.toFixed(4), room: S.stoveDoor.room } : null }, solver: { iterations: f.it, residualM3h: +f.resid.toExponential(2) } };
  }
  function flows() {
    const f = ensure(), out = [];
    for (const it of f.items) {
      const ss = f.ss.get(it.e.o.guid), net = it.net, o = it.e.o;
      out.push({ id: o.guid, kind: 'opening', label: o.label, room: o.room, state: stateOf(o), from: net >= 0 ? 'outdoors' : o.room, to: net >= 0 ? o.room : 'outdoors', m3h: +Math.abs(net).toFixed(2), singleSidedExchangeM3h: ss ? +ss.m3h.toFixed(2) : 0,
        drivenBy: ss ? (ss.wind > 0.5 && ss.stack > 0.5 ? 'both' : ss.wind > ss.stack ? 'wind' : 'stack') : drivenBy(it.windPa, it.stackPa), windPa: +it.windPa.toFixed(2), stackPa: +it.stackPa.toFixed(2) });
    }
    for (const { x, q } of f.connItems) out.push({ id: x.c.id, kind: 'connection', label: x.c.label, state: doorOpen(x.c) ? 'open' : 'closed', from: q >= 0 ? rooms[x.a].guid : rooms[x.b].guid, to: q >= 0 ? rooms[x.b].guid : rooms[x.a].guid, m3h: +Math.abs(q).toFixed(2), drivenBy: drivenBy(0.5 * RHO * f.U10 * f.U10 * 0.5, f.Sr[x.a] * 3) });
    return out;
  }
  const wind = () => { const w = weatherNow(); return { speed: +w.speed.toFixed(2), fromDeg: Math.round(w.fromDeg), outdoorC: +w.T.toFixed(1), weatherActive: w.active, simulated: w.simulated }; };
  function step(dtSeconds) { const h = (+dtSeconds || 0) / 3600; if (!(h > 0)) return state(); catchUp(true, false); integrate(h, false); return state(); }
  function reset() { SIMP = null; S.C = rooms.map(() => C_OUT); S.dirty = true; S.p = null; S.spill = { active: false, cold: false, under: false }; S.sources = []; S.warned = false; S.last = clock(); publish(true); app.emit('air', { what: 'reset' }); }
  function setWindPressures(map) { SIMP = map && Object.keys(map).length ? { ...map } : null; S.dirty = true; S.key = null; scheduleUi(); app.emit('air'); return !!SIMP; }
  const api = {
    active: true, state, flows, wind, step, reset, setWindPressures, windOverride: () => !!SIMP, rooms: () => rooms.map(r => ({ guid: r.guid, name: nameOf(r.i), volumeM3: r.V })),
    occupancy: () => Object.fromEntries(rooms.map(r => [r.guid, occ(r.i)])),
    setOccupancy: (room, n) => { const r = rooms.find(x => x.guid === room || x.label === room || nameOf(x.i) === room); if (!r) throw new Error('No room "' + room + '".'); catchUp(true, true); SV().setValue('room-occupancy', r.guid, +n); touch(); return occ(r.i); },
    formulas: () => FORMULAS, constants: { rho: RHO, cd: CD, windProfileAlpha: ALPHA, co2PerPersonM3h: CO2_PERSON, outdoorCo2Ppm: C_OUT, leakageReferencePa: 4 }, simulated: true,
  };
  app.air = api;
  app.registerReset('simulation', () => { const dirty = S.C.some(v => Math.abs(v - C_OUT) > 0.5) || S.spill.active; reset(); return dirty ? 'air' : false; }, 'air', () => ({ co2: S.C.map(v => Math.round(v)) }));
  mountUi();
  return api;

  // ---------- the Air block of the Thermal panel ----------
  function mountUi() {
    const body = document.getElementById('thermSec') && document.getElementById('thermSec').parentElement; if (!body || document.getElementById('airSec')) return;
    const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'airSec';
    sec.innerHTML = `<summary>${esc(t('Air: CO₂ and wind'))}</summary><div class="sec-b" id="airBody"></div>`; body.appendChild(sec);
    const host = sec.querySelector('#airBody');
    function draw() {
      const s = state(), w = wind(), fl = flows().filter(x => x.kind === 'opening' && x.state !== 'closed');
      const sv = SV(), rowsHtml = rooms.map((rm, i) => {
        const x = s.rooms[rm.guid]; let lv = null, word = '', col = '#888';
        try { lv = sv.levelOf('room-co2', rm.guid, x.co2Ppm); if (lv) { word = sv.names.level('room-co2', lv.id); col = lv.color || col; } } catch { /* no levels */ }
        const pct = clamp((x.co2Ppm - 400) / 1600, 0, 1) * 100;
        const so = x.sources, parts = [];
        if (so.persons > 0) parts.push(t('{n} persons', { n: fmtNum(so.persons) }));
        if (so.hobCo2M3h > 0) parts.push(t('gas hob'));
        if (so.stoveCo2M3h > 0) parts.push(t('wood stove with its door open') + ' (' + fmtNum(+so.stoveCo2M3h.toFixed(3)) + ' m³/h CO₂)');
        const srcLine = parts.length ? `<div class="note" style="margin:0 0 4px 8px">${esc(t('CO₂ sources: {list}', { list: parts.join(', ') }))}</div>` : '';
        return `<div class="row" data-g="${esc(rm.guid)}" style="cursor:pointer"><span>${esc(x.name)}</span><span><span style="display:inline-block;width:56px;height:6px;border-radius:3px;background:rgba(128,128,128,.28);vertical-align:middle;margin-right:6px"><i style="display:block;height:100%;width:${pct.toFixed(0)}%;border-radius:3px;background:${esc(col)}"></i></span><b>${Math.round(x.co2Ppm)} ppm</b> ${esc(word)} · ${esc(t('{n} air changes per hour', { n: fmtNum(+x.airChangePerHour.toFixed(2)) }))}</span></div>${srcLine}`;
      }).join('');
      const windText = w.weatherActive ? t('Wind from {deg}° at {speed} m/s, outdoors {temp} °C', { deg: w.fromDeg, speed: fmtNum(w.speed), temp: fmtNum(w.outdoorC) }) : t('No weather source: no wind, outdoors {temp} °C', { temp: fmtNum(w.outdoorC) });
      const openText = fl.length ? t('Open to the outside: {list}', { list: fl.map(x => (rooms.find(r => r.guid === x.room) ? nameOf(idx.get(x.room)) + ' ' : '') + L(openings.find(o => o.guid === x.id), x.label) + ' (' + dl('stateValues', x.state, x.state) + ')').join(', ') }) : t('Nothing to the outside is open.');
      host.innerHTML = `<p class="note">${esc(t('Simulated: a simple zone model of the air (CO₂ per room, wind and stack through the open windows and doors), not a measurement and not a flow simulation.'))}</p>${rowsHtml}<p class="note">${esc(windText)}</p><p class="note">${esc(openText)}</p>${s.stove.active ? `<p class="note">${esc(t('The wood stove is lit and the flue is cold or the room is pulled below the draught: flue gas can spill into the room (rule-stove-flue-spillage). The page adds no CO₂ for it: the data gives no spill fraction.'))}</p>` : ''}`;
      host.querySelectorAll('[data-g]').forEach(el => { el.onclick = () => { try { app.select(el.dataset.g); } catch { /* none */ } }; });
    }
    sec.addEventListener('toggle', () => { if (sec.open) draw(); }); api.redraw = () => { if (sec.open) draw(); };
  }
  function scheduleUi() { if (scheduleUi.tm) return; scheduleUi.tm = setTimeout(() => { scheduleUi.tm = 0; if (api.redraw) api.redraw(); }, 200); }
}

const FORMULAS = {
  co2: 'V dC/dt = 1e6 G + sum over flows into the room Q (C_source - C), C in ppm, G in m3/h of CO2, Q in m3/h; the exact solution of the step (matrix exponential), so any time step is stable',
  people: 'G = 0.018 m3/h per person (18 litres per hour at rest) x the room-occupancy of the room',
  opening: 'dp = p_room + S z - 0.5 rho Cp U_z^2;  Q = Cd A sqrt(2 |dp| / rho), into the room when dp is negative; U_z = U10 (z / 10)^0.25; S = rho g (Ti - To) / Ti',
  network: 'the room pressures are solved so that the flows into each room add to zero (exterior openings, the doors and open boundaries between rooms, a leakage path per room)',
  singleSided: 'one facade only: Q = sqrt(Qw^2 + Qs^2) in and out, Qw = 0.025 A U10, Qs = Cd (A / 3) sqrt(g H |Ti - To| / Ti)',
  fixed: 'infiltration 0.1 per hour and the ventilation unit 0.5 per hour (while it runs): outdoor air in, the same out; the kitchen uses the numbers of gas-live.js',
  stove: 'closed, room-sealed: no CO2; the page warns when rule-stove-flue-spillage holds (cold flue in the first 10 minutes, or the room under-pressure above the hot draught) and adds no CO2 for it (no spill fraction in the data)',
};
