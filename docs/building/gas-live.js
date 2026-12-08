// What the propane installation, the extract hood and the kitchen air do while the page runs (data 2026-12-01 `gas`, 2026-12-02 `hood`; the drawings are in fixtures-gas.js).
// SIMULATED, not measured. Everything advances on the PAGE CLOCK (the sun's date and time, event 'time'): never on a timer. A jump of the clock is integrated in steps that
// stop at every change of state (a cylinder running empty). No DOM here except the readings card's providers.
//
//   burners        a state off / low / medium / high is the knob. A burner LIGHTS when it is live in the supply logic (every cylinder-to-burner part passes: systems.js, the data's
//                  rule-supply with the one exception rule-gas-changeover = either cylinder) AND (the ignition is live OR it is lit by hand: rule-gas-supply, the thermocouple holds it).
//                  Without gas it does not light; when the gas goes while it burns, the flame-failure device closes it (state back to off, one log line).
//   consumption    d(content)/dt = - sum(nominalKw x fraction) / Hi, Hi 12.88 kWh/kg, fractions low 0.3, medium 0.6, high 1 (rule-gas-consumption). 1 kW = 0.0776 kg/h.
//                  The service cylinder loses it; below 0.5 kg it is `empty` and the regulator changes over to the other (rule-gas-changeover-empty: one log line and a warning
//                  to replace it); at 2.2 kg a low-content warning (rule-gas-cylinder-low); with both empty the burners go out.
//   leak           an inside leak (app.gas.leak(kgPerHour)) mixes into the kitchen: dm/dt = leak - n m, LEL% = m / (rho V) / 0.017 x 100 (rho 2.019 kg/m3, V the room volume). At
//                  the detector's 10 % LEL it goes to `alarm`, its relay closes the solenoid valve (latching: it stays closed until reset by hand), the burners go out and the leak stops.
//   kitchen air    one well-mixed box of V = the zone's volume (40.76 m3):
//                    dC/dt = S_co2 - n (C - C0)            C in ppm, C0 = 450 ppm (the variable's default), S_co2 = 0.2329 kg/h per kW x P x (1 - capture) / 1.84 kg/m3 / V x 1e6
//                    d(ah)/dt = S_ah - n (ah - ah0)        ah in g/m3, ah0 = 50 % rh at the room temperature, S_ah = (0.1266 + 0.296) kg/h per kW x P x (1 - capture) x 1000 / V
//                    n = (Q_gen + Q_win + Q_hood) / V      Q_gen = the extract point ve-kueche's flow (60 m3/h) while the ventilation unit runs + 0.2 per hour of infiltration x V,
//                                                          Q_win = 180 m3/h per kitchen window open, 40 tilted (the flows of thermal.js), Q_hood = the hood's effective flow
//                  P = the heat input of the lit burners (kW, Hi); capture = the hood's capture efficiency of the stage (0.55 / 0.70 / 0.80 / 0.85) while it extracts, else 0.
//                  The exact solution of the step is used (exponential), room-co2 and room-relative-humidity of the kitchen are written to the state variables (the CO2 / air
//                  instruments read them there). Heat into the room: 0.70 kW sensible per kW x (1 - capture), an internal gain in thermal.js (app.thermalExtra).
//   hood           stages off / stage-1 / stage-2 / stage-3 / boost (`on` = stage-2). Interlock (rule-hood-makeup-air): switching it on opens the make-up air flap first; the fan is
//                  released when the flap is open; a flap that is not open or has no power (scenario hood-makeup-flap-stuck) HOLDS THE HOOD OFF and the page warns. Switched off, the
//                  fan stops at once and the flap closes after the run-on of 60 s of the page clock. A stuck backdraught damper: the fan runs, the flow is 0 (rule-hood-duct-blocked).
//                  Heat loss while it extracts: 0.34 Wh/(m3 K) x effective flow x (T in - T out) (thermal.js, app.thermalExtra); fan electricity per stage (hood.stages[].fanW).
//                  rule-gas-hob-ventilation: a warning while a burner is lit AND the hood does not extract AND no kitchen window is open or tilted.
// API: app.gas = { state(), lit(id), powerKw(), content(id), cylinders(), burners(), setBurner(n|id, level), replaceCylinder(id), leak(rate?), leakRate(), testDetector(on?), resetAlarm(), resetSolenoid(),
//                  openCabinet(on?), cabinetOpen(), kitchen(), today(), warnings(), constants, step(hours) }
//      app.hood = { stage(), running(), flow(), phase(), flapOpen(), held(), set(stage), capture(), heatLossW(), fanW(), warnings(), runOnLeftS() }.  Events 'gas' {what}, 'hood' {what}.
import * as THREE from 'three';
import { app } from './app.js';
import { t, L, dl } from './i18n.js';
import { HOOKS, dynGas, poseFlame, FLAME_FRAC } from './fixtures-gas.js';
import { registerActions } from './thing-actions.js';

const KITCHEN = 'Küche', CO2_OUT = 450, RHO_CO2 = 1.84, FLOW_WIN = { open: 180, tilted: 40 };   // m3/h per kitchen window (the numbers of thermal.js)
const satAh = T => 5.018 + 0.32321 * T + 8.1847e-3 * T * T + 3.1243e-4 * T * T * T;   // saturation vapour density of air, g/m3 (a polynomial fit, 0 to 40 C)
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

export function initGas(svc, data) {
  const G = data.gas || null, H = data.hood || null;
  const burners = svc.nodes.filter(x => x.d.type === 'gas-burner'), cyls = svc.nodes.filter(x => x.d.type === 'gas-cylinder').map(x => x.id), hobT = svc.thingFor('gas-hob');
  const hoodT = svc.thingFor('cooker-hood'), flapT = svc.thingFor('hood-makeup-air-flap'), damperT = svc.thingFor('hood-duct-flap');
  if (!burners.length && !H) return null;
  const zone = (data.thermal && data.thermal.zones || []).find(z => z.label === KITCHEN) || {};
  const V = zone.volumeM3 || 40.76, kitchen = zone.room, RULE = id => (data.rules || []).find(r => r.id === id) || {};
  const fuel = (G && G.fuel) || {}, HI = fuel.hiKwhPerKg || 12.88, KGKW = 1 / HI, RHO_GAS = fuel.densityGasKgM3N || 2.019, LEL = (fuel.lelVolPct || 1.7) / 100;
  const FR = Object.assign({ off: 0, low: 0.3, medium: 0.6, high: 1 }, RULE('rule-gas-consumption').fractions || {});
  const em = (G && G.emissions && G.emissions.perKwInput) || {}, CO2_KW = em.co2KgPerHour || 0.2329, WATER_KW = (em.waterVapourKgPerHour || 0.1266) + (em.cookingSteamKgPerHour || 0.296), SENS_KW = em.sensibleHeatKw ?? 0.7;
  const cap = (H && H.capture && H.capture.byStage) || { 'stage-1': 0.55, 'stage-2': 0.7, 'stage-3': 0.8, boost: 0.85 };
  const flowBy = {}; if (H && H.stages) for (const [s, o] of Object.entries(H.stages)) flowBy[s] = o.effectiveM3h; else Object.assign(flowBy, { 'stage-1': 135, 'stage-2': 206, 'stage-3': 257, boost: 300 });
  const fanW = {}; if (H && H.stages) for (const [s, o] of Object.entries(H.stages)) fanW[s] = o.fanW; else Object.assign(fanW, { 'stage-1': 35, 'stage-2': 55, 'stage-3': 85, boost: 140 });
  const heatLossWhM3K = (RULE('rule-hood-capture').heatLossWhPerM3K) || 0.34, alarmLel = (G && G.safety && G.safety.detector && G.safety.detector.alarmPctLel) || 10;
  const veRun = data.runs.find(r => r.id === 'duct-ve-kueche'), veFlow = (veRun && veRun.props && veRun.props.flowM3h) || 60, INF = zone.effectiveAirChangesPerHour ?? 0.2;
  // 2026-12-04 data: air.js (the CO2 of every room, the kitchen's too) owns room-co2; this module keeps the humidity, the LEL and the warnings, and gives air.js the hob's CO2 (api.co2Source)
  const airOwnsCo2 = () => !!(app.air && app.air.active), co2Now = () => { try { const r = airOwnsCo2() && kitchen && app.air.state().rooms[kitchen]; return r ? r.co2Ppm : S.co2; } catch { return S.co2; } };
  const SV = () => app.statevars, st = id => { try { return app.getState(id); } catch { return undefined; } };
  const isLive = id => { try { return svc.isLive(id); } catch { return false; } }, name = id => svc.names.thing(id);
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate && !sc.still) && !red && !document.hidden; };
  const clock = () => { const g = app.sun.get(); return Date.parse(g.date + 'T00:00:00Z') / 3600000 + g.time; };   // hours of the page clock
  const log = (level, msg, d) => { try { app.log && app.log(level, 'gas', msg, d); } catch { /* no log */ } if (level !== 'info') { try { app.notify && app.notify(msg, { ms: 8000 }); } catch { /* none */ } } };
  const capKg = id => { const n = svc.nodeById.get(id); return (n && n.props && n.props.capacityKg) || 11; };
  const content = id => { try { const v = SV().getValue('gas-cylinder-content', id); return typeof v === 'number' ? v : capKg(id); } catch { return capKg(id); } };
  const setContent = (id, kg) => { try { SV().writeSim('gas-cylinder-content', [[id, clamp(kg, 0, capKg(id))]]); } catch { /* none */ } };

  // ---------- the state of the simulation ----------
  const S = { lit: new Map(), manual: new Map(), leak: 0, leakKg: 0, lel: 0, door: false, co2: CO2_OUT, ah: null, today: { date: null, kg: 0 }, testUntil: null, warned: new Set(), warnings: [], blink: true, flick: 1, runOnUntil: null, flapCur: 0, held: null, last: null, hoodWas: false, busy: false, lowWarned: new Set() };
  const ahBase = () => 0.5 * satAh(roomT());
  function roomT() { try { const v = SV().getValue('room-air-temperature', kitchen); return typeof v === 'number' ? v : 20; } catch { return 20; } }
  S.ah = ahBase();
  const todayOf = () => { const d = app.sun && app.sun.get().date; if (S.today.date !== d) S.today = { date: d, kg: 0 }; return S.today; };

  // ---------- burners ----------
  const kwOf = x => ((x.d.props && x.d.props.nominalKw) || 0) * (FR[st(x.id)] || 0);
  const powerKw = () => burners.reduce((s, x) => s + (S.lit.get(x.id) ? kwOf(x) : 0), 0);
  const anyLit = () => burners.some(x => S.lit.get(x.id));
  const burnerTouch = () => { for (const x of burners) dynGas(x, st(x.id), { refresh: svc.refresh }); if (hobT) dynGas(hobT, st(hobT.id), { refresh: svc.refresh }); app.requestRender(); };
  HOOKS.lit = id => !!S.lit.get(id); HOOKS.flameScale = () => S.flick; HOOKS.cabinetOpen = false;
  HOOKS.nightGlow = () => { try { return app.sun.get().elevation < 4; } catch { return false; } };
  HOOKS.content = id => content(id) / capKg(id); HOOKS.alarmBlink = () => S.blink;
  function syncBurners() {
    if (S.busy) return; S.busy = true;
    try {
      for (const x of burners) {
        const s = st(x.id), was = !!S.lit.get(x.id);
        if (s === 'off') { if (was) S.lit.delete(x.id); S.manual.delete(x.id); continue; }
        if (x.live) {
          if (!was) {
            S.lit.set(x.id, true); const spark = isLive('gas-ignition'); S.manual.set(x.id, !spark);
            log('info', spark ? t('{name} lit with the spark ({level})', { name: name(x.id), level: dl('stateValues', s, s) }) : t('{name} lit by hand, no spark: the ignition has no power ({level})', { name: name(x.id), level: dl('stateValues', s, s) }), { burner: x.id, level: s });
          }
        } else {
          S.lit.delete(x.id); S.manual.delete(x.id);
          const why = x.why && x.why.text; app.setState(x.id, 'off');
          log(was ? 'warn' : 'info', was ? t('Flame failure at {name}: the gas stopped ({why}); the device closed the burner', { name: name(x.id), why: why || t('no gas') }) : t('{name} does not light: {why}', { name: name(x.id), why: why || t('no gas') }), { burner: x.id });
        }
      }
    } finally { S.busy = false; }
    ticker(); burnerTouch(); publish(); evalWarnings(); app.emit('gas', { what: 'burners', powerKw: powerKw() });
  }

  // ---------- cylinders and the changeover ----------
  const regId = 'gas-changeover', other = id => cyls.find(c => c !== id), regFor = id => 'service-' + (cyls.indexOf(id) + 1);
  const setIf = (id, s) => { if (id && st(id) !== undefined && st(id) !== s) app.setState(id, s); };
  function changeover(from, why) {
    const was = S.busy; S.busy = true;   // the state events of the changeover itself are not new causes
    try {
      const to = other(from), toOk = to && st(to) !== 'empty' && content(to) >= 0.5;
      if (st(from) !== 'empty') setIf(from, 'empty');
      if (toOk) { setIf(to, 'in-service'); setIf(regId, regFor(to)); log('warn', t('{from} is empty: the regulator changed over to {to}. Replace the empty cylinder.', { from: name(from), to: name(to) }), { from, to, reason: why }); }
      else { log('error', t('Both cylinders are empty: no gas. Replace a cylinder.'), { reason: why }); }
      app.emit('gas', { what: 'changeover', from, to: toOk ? to : null });
    } finally { S.busy = was; }
  }
  function checkCylinders() {
    for (const c of cyls) {
      if (st(c) === 'in-service' && content(c) < 0.5) changeover(c, 'content');
      else if (st(c) === 'in-service' && content(c) <= 2.2 && !S.lowWarned.has(c)) { S.lowWarned.add(c); log('warn', t('{name} is nearly empty ({kg} kg): order a replacement.', { name: name(c), kg: content(c).toFixed(1) }), { cylinder: c }); }
      if (content(c) > 2.2) S.lowWarned.delete(c);
    }
  }
  function onCylinderState(id) {   // a scenario (or a person) set a cylinder to empty: the regulator changes over, the same way
    if (S.busy) return;
    if (st(id) === 'empty') { const o = other(id); if (o && st(o) !== 'empty' && st(o) !== 'in-service') { S.busy = true; try { changeover(id, 'state'); } finally { S.busy = false; } } }
  }
  function replaceCylinder(id) {
    if (!cyls.includes(id)) throw new Error(`"${id}" is not a gas cylinder (${cyls.join(', ')}).`);
    setContent(id, capKg(id)); S.lowWarned.delete(id);
    const o = other(id), oServes = st(o) === 'in-service';
    S.busy = true; try { app.setState(id, oServes ? 'reserve' : 'in-service'); if (!oServes) setIf(regId, regFor(id)); } finally { S.busy = false; }
    log('info', t('{name} was exchanged for a full cylinder ({kg} kg)', { name: name(id), kg: capKg(id) }), { cylinder: id });
    app.emit('gas', { what: 'replace', id }); syncBurners(); publish(); return content(id);
  }

  // ---------- the hood ----------
  const stage = () => { const s = st('cooker-hood'); return s === 'on' ? 'stage-2' : s || 'off'; };
  const flapIs = () => st('hood-makeup-air-flap');
  const flapOk = () => !flapT || (flapIs() === 'open' && flapT.live);
  const wants = () => hoodT && stage() !== 'off';
  const fanRuns = () => !!(wants() && hoodT.live && flapOk() && S.flapCur >= 0.999);
  const damperOk = () => !damperT || (st('hood-duct-flap') !== 'stuck-closed' && damperT.live);
  const flow = () => (fanRuns() && damperOk() ? flowBy[stage()] || 0 : 0);
  const capture = () => (flow() > 0 ? cap[stage()] || 0 : 0);
  const phase = () => (!wants() ? (S.runOnUntil != null ? 'run-on' : 'off') : fanRuns() ? (damperOk() ? 'running' : 'blocked') : (flapIs() === 'open' && flapT.live && S.flapCur < 0.999 ? 'opening' : 'held'));
  HOOKS.hoodFlow = flow; HOOKS.flapOpen = () => S.flapCur;
  function hoodSync(why) {
    if (!hoodT) return;
    if (S.busy2) return; S.busy2 = true;
    try {
      const w = wants();
      if (w) {
        S.runOnUntil = null;
        if (flapT && flapIs() !== 'open') { app.setState(flapT.id, 'open'); log('info', t('Make-up air flap: opening first, then the fan is released'), { rule: 'rule-hood-makeup-air' }); }
        if (flapT && !flapT.live) { const why2 = flapT.why && flapT.why.text; holdWarn(t('The extract hood is held off: the make-up air flap does not open ({why})', { why: why2 || t('stuck or without power') })); }
        else if (!hoodT.live) holdWarn(t('The extract hood is held off: no power ({why})', { why: (hoodT.why && hoodT.why.text) || '-' }));
        else clearWarn('hold');
      } else {
        clearWarn('hold'); clearWarn('blocked');
        if (S.hoodWas && flapT && flapIs() === 'open' && S.runOnUntil == null) S.runOnUntil = clock() + 60 / 3600;   // run-on 60 s of the page clock
      }
      S.hoodWas = w;
      if (!w && S.runOnUntil == null && flapT && flapIs() === 'open' && !S.hoodWas) { /* the flap stays open only during the run-on */ }
      if (w && fanRuns() && !damperOk()) holdWarn(t('The exhaust damper is stuck closed: the fan runs but nothing leaves the kitchen. Switch the hood off.'), 'blocked');
      else clearWarn('blocked');
    } finally { S.busy2 = false; }
    flapMove(); publishHood(); evalWarnings(); app.emit('hood', { what: why || 'state', phase: phase(), flow: flow() });
  }
  function runOnCheck(now) {
    if (S.runOnUntil != null && now >= S.runOnUntil) { S.runOnUntil = null; if (flapT && flapIs() === 'open' && !wants()) { app.setState(flapT.id, 'closed'); log('info', t('Make-up air flap: closed after the run-on'), { rule: 'rule-hood-makeup-air' }); } }
  }
  // the blade of the flap opens in about a second when the page animates, at once when it does not
  let flapOff = null;
  function flapMove() {
    const tgt = flapIs() === 'open' ? 1 : 0;
    if (!animOk()) { if (S.flapCur !== tgt) { S.flapCur = tgt; flapTouch(); } hoodRefresh(); return; }
    if (flapOff || S.flapCur === tgt) { hoodRefresh(); return; }
    flapOff = app.addTicker(dt => {
      const g = flapIs() === 'open' ? 1 : 0, d = g - S.flapCur;
      if (Math.abs(d) < 1e-3) { S.flapCur = g; flapTouch(); flapOff = null; hoodRefresh(); return false; }
      S.flapCur += Math.sign(d) * Math.min(Math.abs(d), dt / 1.1); flapTouch(); if (fanRuns() !== S.fanWas) { S.fanWas = fanRuns(); hoodRefresh(); }
    });
  }
  const flapTouch = () => { if (flapT) dynGas(flapT, flapIs(), { refresh: svc.refresh }); app.requestRender(); };
  let rec = false, flowKey = null;
  function hoodRefresh() {
    if (damperT) dynGas(damperT, st('hood-duct-flap'), { refresh: svc.refresh }); publishHood();
    // the flows of the duct and the cable follow the fan: the layer is recomputed only when the fan or the flow changed. (A recompute inside every 'svclive' made the pool model write its
    // multiport handle back over a person's choice: the pool listens to the same event.)
    const fk = fanRuns() + '|' + Math.round(flow());
    if (!rec && fk !== flowKey) { flowKey = fk; rec = true; try { svc.recompute(); } finally { rec = false; } }
    const run = fanRuns();
    if (run && !S.fanLogged) { S.fanLogged = true; log('info', t('The hood fan is released on {stage} ({flow} m³/h): the make-up air flap is open', { stage: dl('stateValues', stage(), stage()), flow: Math.round(flow()) }), { rule: 'rule-hood-makeup-air' }); }
    else if (!run) S.fanLogged = false;
    app.requestRender();
  }

  // ---------- warnings (once per episode) ----------
  function say(key, level, msg, d) { if (S.warned.has(key)) return; S.warned.add(key); S.warnings.push({ key, msg, level }); log(level, msg, d); app.emit('gas', { what: 'warning', key, msg }); }
  function clearWarn(key) { for (const k of [...S.warned]) if (k === key || k.startsWith(key + ':')) { S.warned.delete(k); S.warnings = S.warnings.filter(w => w.key !== k); } }
  const holdWarn = (msg, key = 'hold') => say(key, 'warn', msg, { rule: 'rule-hood-makeup-air' });
  const kitchenWindows = (data.openings || []).filter(o => o.kind === 'window' && o.rooms && o.rooms.includes(kitchen) && !o.fixed && o.guid !== 'roof-window-1');
  const windowsOpen = () => kitchenWindows.reduce((n, o) => n + (['open', 'tilted'].includes(st(o.guid)) ? 1 : 0), 0);
  function evalWarnings() {
    const need = anyLit() && flow() === 0 && windowsOpen() === 0;
    if (need) say('vent', 'warn', t('A gas burner is lit and nothing ventilates the kitchen: switch the extract hood on or open a window.'), { rule: 'rule-gas-hob-ventilation' }); else clearWarn('vent');
  }

  // ---------- the kitchen air, the leak, the detector ----------
  const hrvOn = () => { try { return svc.nodeById.has('hrv-unit') ? isLive('hrv-unit') && st('hrv-unit') !== 'off' : true; } catch { return true; } };
  function air() {
    const win = kitchenWindows.reduce((q, o) => q + (FLOW_WIN[st(o.guid)] || 0), 0), gen = (hrvOn() ? veFlow : 0) + INF * V, hood = flow();
    return { Qgen: gen, Qwin: win, Qhood: hood, n: (gen + win + hood) / V };
  }
  const solenoidOpen = () => st('gas-solenoid') !== 'closed' && isLive('gas-solenoid');
  function advance(h) {   // hours of the page clock
    if (!(h > 0)) return;
    let rest = h, guard = 0;
    while (rest > 1e-9 && guard++ < 40) {
      const P = powerKw(), serviceC = cyls.find(c => st(c) === 'in-service' && content(c) >= 0.5);
      let dt = rest;
      if (P > 0 && serviceC) { const rate = P / HI, tEmpty = (content(serviceC) - 0.5) / rate; if (tEmpty < dt) dt = Math.max(tEmpty, 1e-6); }
      if (S.leak > 0 && S.lel < alarmLel && solenoidOpen()) { /* the leak step below is exact: no split needed */ }
      const kg = P / HI * dt;
      if (serviceC && kg > 0) { setContent(serviceC, content(serviceC) - kg); todayOf().kg += kg; }
      if (hoodT && flow() >= 0 && fanRuns()) { const td = todayOf(); td.fanWh = (td.fanWh || 0) + (fanW[stage()] || 0) * dt; td.lossWh = (td.lossWh || 0) + heatLossWhM3K * flow() * Math.max(0, roomT() - outdoorT()) * dt; td.minutes = (td.minutes || 0) + dt * 60; }   // the fan's electricity and the ventilation heat loss of the day
      const a = air(), c = capture(), n = a.n;
      const sCo2 = CO2_KW * P * (1 - c) / RHO_CO2 / V * 1e6, sAh = WATER_KW * P * (1 - c) * 1000 / V, T = roomT(), ahEq = 0.5 * satAh(T), e = Math.exp(-n * dt);
      S.co2 = CO2_OUT + (S.co2 - CO2_OUT) * e + (n > 1e-9 ? sCo2 / n * (1 - e) : sCo2 * dt);
      S.ah = ahEq + (S.ah - ahEq) * e + (n > 1e-9 ? sAh / n * (1 - e) : sAh * dt);
      const lr = S.leak > 0 && solenoidOpen() && isLive('gas-socket') ? S.leak : 0;
      S.leakKg = S.leakKg * e + (n > 1e-9 ? lr / n * (1 - e) : lr * dt);
      S.lel = S.leakKg / RHO_GAS / V / LEL * 100;
      rest -= dt;
      if (serviceC && content(serviceC) < 0.5) { S.busy = true; try { changeover(serviceC, 'content'); } finally { S.busy = false; } syncBurners(); }
      checkDetector();
    }
    checkCylinders(); publish(); app.emit('gas', { what: 'advance', hours: h });
  }
  function checkDetector() {
    const det = svc.thingFor('gas-detector'); if (!det) return;
    if (S.lel >= alarmLel && st('gas-detector') !== 'alarm') {
      app.setState('gas-detector', 'alarm'); setIf('gas-solenoid', 'closed');
      log('error', t('Gas alarm: {lel} % of the lower explosion limit in the kitchen. The solenoid valve closed and the burners went out. Open a window; the valve stays closed until it is reset by hand.', { lel: S.lel.toFixed(0) }), { rule: 'rule-gas-leak-detector', lel: S.lel });
      S.leak = Math.max(S.leak, 0); syncBurners(); app.emit('gas', { what: 'alarm' }); alarmTicker();
    }
    if (S.testUntil != null && clock() >= S.testUntil) { S.testUntil = null; if (S.lel < alarmLel && st('gas-detector') === 'alarm') app.setState('gas-detector', 'ok'); }
  }
  function leak(rate = 0.3) { S.leak = Math.max(0, +rate || 0); log('warn', S.leak > 0 ? t('A gas leak starts in the kitchen ({rate} kg/h, simulated)', { rate: S.leak }) : t('The gas leak was repaired'), { leak: S.leak }); if (S.leak === 0) S.leakKg = 0; publish(); app.emit('gas', { what: 'leak', rate: S.leak }); return S.leak; }
  function testDetector(on = true) {
    if (!svc.thingFor('gas-detector')) throw new Error('This data has no gas detector.');
    if (on) { S.testUntil = clock() + 1 / 60; app.setState('gas-detector', 'alarm'); log('info', t('Detector test: the alarm sounds; the solenoid valve is not touched'), {}); alarmTicker(); }
    else { S.testUntil = null; if (S.lel < alarmLel) app.setState('gas-detector', 'ok'); }
    app.emit('gas', { what: 'test', on }); return st('gas-detector');
  }
  function resetAlarm() { if (S.lel >= alarmLel) throw new Error(t('The kitchen air still holds {lel} % of the lower explosion limit: ventilate and repair the leak first.', { lel: S.lel.toFixed(0) })); S.testUntil = null; setIf('gas-detector', 'ok'); return st('gas-detector'); }
  function resetSolenoid() { if (S.lel >= alarmLel) throw new Error(t('The kitchen air still holds {lel} % of the lower explosion limit: ventilate and repair the leak first.', { lel: S.lel.toFixed(0) })); setIf('gas-detector', 'ok'); setIf('gas-solenoid', 'open'); log('info', t('The solenoid valve was reset by hand'), {}); return st('gas-solenoid'); }

  // ---------- tickers: the flames flicker and the alarm LED blinks only while the page animates ----------
  let flickOff = null, alarmOff = null;
  function ticker() {
    if (flickOff || !anyLit() || !animOk()) return;
    flickOff = app.addTicker(dt => {
      if (!anyLit() || !animOk()) { flickOff = null; S.flick = 1; burnerTouch(); return false; }
      S.flick = 0.88 + 0.12 * Math.sin(performance.now() / 70) * Math.sin(performance.now() / 130 + 1);
      for (const x of burners) if (S.lit.get(x.id)) poseFlame(x, FLAME_FRAC[st(x.id)] || 0, S.flick); app.requestRender();
    }, { fps: 14 });
  }
  function alarmTicker() {
    if (alarmOff || !animOk()) return; const det = svc.thingFor('gas-detector');
    alarmOff = app.addTicker(() => { if (st('gas-detector') !== 'alarm' || !animOk()) { alarmOff = null; S.blink = true; if (det) dynGas(det, st('gas-detector'), { refresh: svc.refresh }); return false; } S.blink = !S.blink; if (det) dynGas(det, 'alarm', { refresh: svc.refresh }); }, { fps: 2 });
  }

  // ---------- the clock, the variables, the thermal extras ----------
  function publish() {
    const sv = SV(); if (!sv) return;
    try {
      const P = powerKw(), c = flow() > 0 ? capture() : 0, T = roomT();
      if (kitchen) { if (!airOwnsCo2()) sv.writeSim('room-co2', [[kitchen, Math.round(S.co2)]]); sv.writeSim('room-relative-humidity', [[kitchen, +clamp(100 * S.ah / satAh(T), 0, 100).toFixed(1)]]); }
      if (hobT) { if (sv.has('gas-hob-power')) sv.writeSim('gas-hob-power', [['gas-hob', P]]); if (sv.has('gas-consumption')) sv.writeSim('gas-consumption', [['gas-hob', +(P / HI).toFixed(3)]]); }
      if (svc.thingFor('gas-detector') && sv.has('gas-kitchen-concentration')) sv.writeSim('gas-kitchen-concentration', [['gas-detector', +clamp(S.lel, 0, 100).toFixed(1)]]);
      if (svc.thingFor(regId) && sv.has('gas-pressure-after-regulator')) sv.writeSim('gas-pressure-after-regulator', [[regId, svc.thingFor(regId).live ? (G && G.practice && G.practice.nominalPressureMbar) || 50 : 0]]);
      void c;
    } catch { /* a variable the data does not have */ }
    thermTouch();
  }
  // the thermal day reads app.thermalExtra: its result is stale only when the burners' heat or the hood's flow changed
  let thermKey = null;
  function thermTouch() { const k = powerKw().toFixed(3) + '|' + flow().toFixed(1) + '|' + capture().toFixed(2); if (k === thermKey) return; thermKey = k; if (app.thermal && app.thermal.invalidate) app.thermal.invalidate(); }
  function publishHood() { try { if (hoodT && SV() && SV().has('hood-extract-flow')) SV().writeSim('hood-extract-flow', [['cooker-hood', flow()]]); } catch { /* none */ } thermTouch(); }
  let wasHours = null;
  function onTime() {
    const now = clock(), dt = S.last == null ? 0 : now - S.last; S.last = now;
    if (dt > 0 && dt <= 48) advance(dt); else if (dt < 0 || dt > 48) { /* a jump back or far ahead: no integration */ }
    runOnCheck(now); checkDetector(); burnerTouch(); void wasHours;
  }
  const prevExtra = app.thermalExtra;
  app.thermalExtra = guid => {
    const o = prevExtra ? prevExtra(guid) : null;
    if (guid !== kitchen) return o;
    const c = flow() > 0 ? capture() : 0, gainW = SENS_KW * powerKw() * 1000 * (1 - c), hv = heatLossWhM3K * flow();   // simulated: the burners' sensible heat that stays in the room; the hood's ventilation loss
    return { ...(o || {}), gainW: ((o && o.gainW) || 0) + gainW, hvWPerK: ((o && o.hvWPerK) || 0) + hv };
  };

  // ---------- events ----------
  for (const x of burners) { /* the knob and the lighting follow the state */ }
  app.on('state', e => {
    if (!e) return;
    if (burners.some(x => x.id === e.id)) syncBurners();
    else if (cyls.includes(e.id)) { onCylinderState(e.id); syncBurners(); }
    else if (e.id === 'cooker-hood' || e.id === 'hood-makeup-air-flap' || e.id === 'hood-duct-flap') hoodSync(e.id);
    else if (e.id === 'gas-solenoid' || e.id === 'gas-detector') { burnerTouch(); }
    else if (kitchenWindows.some(o => o.guid === e.id)) { evalWarnings(); publish(); }
  });
  app.on('svclive', () => { if (rec) return; syncBurners(); hoodSync('live'); if (hobT) burnerTouch(); });
  app.on('time', onTime); app.on('ready', () => { S.last = clock(); });
  app.on('scenario', () => { syncBurners(); hoodSync('scenario'); });
  document.addEventListener('visibilitychange', () => { ticker(); });
  app.on('scenery', () => { ticker(); flapMove(); if (st('gas-detector') === 'alarm') alarmTicker(); });
  try { S.last = clock(); } catch { S.last = null; }

  // ---------- actions: the verbs of the context menu and the inspector ----------
  const burnerNo = id => svc.nodes.filter(x => x.d.type === 'gas-burner').findIndex(x => x.id === id) + 1;
  registerActions(id => {
    const th = svc.thingFor(id); if (!th) return [];
    const ty = th.d.type, out = [];
    if (ty === 'gas-cylinder' && content(id) < capKg(id) - 0.01) out.push({ id: 'replace', label: t('Replace the cylinder (exchange for a full one)'), run: () => replaceCylinder(id) });
    if (ty === 'gas-hob' && anyLit()) out.push({ id: 'alloff', label: t('Turn all burners off'), run: () => { for (const x of burners) setIf(x.id, 'off'); } });
    if (ty === 'gas-detector') { out.push({ id: 'test', label: t('Test the detector'), run: () => testDetector(true) }); if (st(id) === 'alarm') out.push({ id: 'reset', label: t('Reset the alarm'), run: () => resetAlarm() }); }
    if (ty === 'gas-solenoid' && st(id) === 'closed') out.push({ id: 'reset', label: t('Reset the solenoid valve by hand'), run: () => resetSolenoid() });
    if (ty === 'gas-cabinet') out.push({ id: 'door', label: HOOKS.cabinetOpen ? t('Close the cabinet door') : t('Open the cabinet door'), run: () => openCabinet(!HOOKS.cabinetOpen) });
    void burnerNo;
    return out;
  });
  function openCabinet(on) { HOOKS.cabinetOpen = on === undefined ? !HOOKS.cabinetOpen : !!on; const c = svc.thingFor('gas-cabinet'); if (c) dynGas(c, null, { refresh: svc.refresh }); app.requestRender(); app.emit('gas', { what: 'door', open: HOOKS.cabinetOpen }); return HOOKS.cabinetOpen; }
  app.on('interact', e => { if (e && e.id === 'gas-cabinet') openCabinet(); });
  // a click on a knob or a burner in first person cycles app.toggleState (walk.js): nothing to add; the hit boxes of the knobs make the click land on the burner
  // the knobs are pickable: a click (first person: use) on a knob turns that burner to the next level, like the burner itself
  if (hobT && app.registerPickable) {
    const hitMat = new THREE.MeshBasicMaterial({ visible: false });
    for (const [key, m] of Object.entries(hobT.dyn)) {
      if (!m || !m.userData || !m.userData.burner || !m.parent) continue;
      const id = m.userData.burner, hit = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, 0.07), hitMat); hit.name = 'hit-' + key; hit.position.copy(m.position); hit.position.x += 0.03; m.parent.add(hit);
      app.registerPickable(hit, id, { label: name(id), kind: 'gas-burner', system: 'gas', hint: () => t('Turn the burner') });
    }
  }

  // ---------- readings ----------
  function provide() {
    if (!app.readings || !app.readings.register) return;
    const sv = SV(), chip = (key, label, get) => ({ kind: 'chip', key, label, get }), gauge = (vid, tid, primary) => { const vr = sv.variable(vid); return { kind: 'gauge', key: 'v|' + vid + '|' + tid, vid, tid, v: vr, temp: false, label: tid === 'gas-cyl-1' || tid === 'gas-cyl-2' ? name(tid) : sv.names.variable(vid), primary: !!primary, room: null, get: () => sv.getValue(vid, tid) }; };
    if (hobT) app.readings.register({ id: 'gas-hob', type: 'device', name: () => t('Gas'), series: () => {
      const out = [chip('sim|gas', t('Source'), () => ({ text: t('Simulated (propane model on the page clock)'), tone: 'off' }))];
      try { for (const c of cyls) out.push(gauge('gas-cylinder-content', c, c === cyls[0])); } catch { /* none */ }
      out.push(chip('burners|gas', t('Burners'), () => ({ text: burners.map((x, i) => (i + 1) + ' ' + dl('stateValues', st(x.id), st(x.id)) + (S.lit.get(x.id) ? '' : '')).join(' · '), tone: anyLit() ? 'on' : 'off' })));
      out.push(chip('co2|gas', t('Kitchen CO₂'), () => ({ text: Math.round(co2Now()) + ' ppm', tone: co2Now() > 1400 ? 'bad' : 'on' })));
      out.push(chip('today|gas', t('Propane today'), () => { const td = todayOf(); return { text: td.kg.toFixed(2) + ' kg · ' + (td.kg * HI).toFixed(1) + ' kWh', tone: 'on' }; }));
      out.push(chip('hood|gas', t('Extract hood'), () => ({ text: dl('stateValues', stage(), stage()) + ' · ' + Math.round(flow()) + ' m³/h', tone: flow() > 0 ? 'on' : 'off' })));
      return out; } });
    if (hoodT) app.readings.register({ id: 'cooker-hood', type: 'device', name: () => name('cooker-hood'), series: () => {
      const out = [chip('phase|hood', t('Operation'), () => ({ text: t(({ off: 'off', 'run-on': 'run-on of the flap', opening: 'the flap opens', held: 'held off', blocked: 'fan runs, damper stuck', running: 'extracting' })[phase()] || 'off'), tone: phase() === 'running' ? 'on' : phase() === 'held' || phase() === 'blocked' ? 'bad' : 'off' }))];
      out.push(chip('flow|hood', t('Extract flow'), () => ({ text: Math.round(flow()) + ' m³/h', tone: flow() > 0 ? 'on' : 'off' })));
      out.push(chip('cap|hood', t('Capture at the hob'), () => ({ text: Math.round(100 * capture()) + ' %', tone: 'off' })));
      return out; } });
  }
  if (app.readings && app.readings.register) provide(); else app.on('readings-ready', provide);

  // ---------- reset ----------
  app.registerReset('simulation', () => {
    const dirty = S.leak || S.leakKg > 0.001 || HOOKS.cabinetOpen || Math.abs(S.co2 - CO2_OUT) > 1 || S.lit.size || S.runOnUntil != null || S.today.kg > 0;
    S.lit.clear(); S.manual.clear(); S.leak = 0; S.leakKg = 0; S.lel = 0; S.co2 = CO2_OUT; S.ah = ahBase(); S.today = { date: null, kg: 0 }; S.runOnUntil = null; S.testUntil = null; S.warned.clear(); S.warnings = []; S.lowWarned.clear(); S.hoodWas = false; S.flapCur = flapIs() === 'open' ? 1 : 0;
    HOOKS.cabinetOpen = false; const c = svc.thingFor('gas-cabinet'); if (c) dynGas(c, null, { refresh: svc.refresh }); S.last = clock(); publish(); burnerTouch();
    return dirty ? 'gas' : false;
  }, 'gas', () => ({ lit: [...S.lit.keys()], leak: S.leak, door: HOOKS.cabinetOpen, co2: Math.round(S.co2), runOn: S.runOnUntil != null, kg: +S.today.kg.toFixed(3) }));

  const api = {
    state: () => ({ powerKw: powerKw(), kgPerHour: powerKw() / HI, lit: [...S.lit.keys()], service: cyls.find(c => st(c) === 'in-service') || null, regulator: st(regId), solenoid: st('gas-solenoid'), detector: st('gas-detector'), lelPct: S.lel, leakKgH: S.leak, today: { ...todayOf() }, cabinetOpen: HOOKS.cabinetOpen }),
    lit: id => !!S.lit.get(id) && st(id) !== 'off', powerKw, content, cylinders: () => cyls.map(c => ({ id: c, state: st(c), contentKg: content(c), capacityKg: capKg(c), fraction: content(c) / capKg(c) })),
    burners: () => burners.map((x, i) => ({ n: i + 1, id: x.id, kind: x.d.props.burnerKind, kw: x.d.props.nominalKw, state: st(x.id), lit: !!S.lit.get(x.id), byHand: !!S.manual.get(x.id), live: x.live, flame: S.lit.get(x.id) ? FLAME_FRAC[st(x.id)] || 0 : 0 })),
    setBurner: (n, level) => { const x = typeof n === 'number' ? burners[n - 1] : burners.find(b => b.id === n); if (!x) throw new Error(`No burner "${n}" (1 to ${burners.length}).`); if (!(level in FR)) throw new Error(`"${level}" is not a burner level (${Object.keys(FR).join(', ')}).`); app.setState(x.id, level); return { id: x.id, state: st(x.id), lit: !!S.lit.get(x.id) }; },
    replaceCylinder, leak, leakRate: () => S.leak, testDetector, resetAlarm, resetSolenoid, openCabinet, cabinetOpen: () => HOOKS.cabinetOpen,
    kitchen: () => ({ co2Ppm: Math.round(co2Now()), relativeHumidityPct: +clamp(100 * S.ah / satAh(roomT()), 0, 100).toFixed(1), lelPct: +S.lel.toFixed(2), volumeM3: V, air: air(), captured: capture(), gainW: SENS_KW * powerKw() * 1000 * (1 - capture()), windowsOpen: windowsOpen(), simulated: true }),
    today: () => ({ ...todayOf(), kwhHi: todayOf().kg * HI, kwhHs: todayOf().kg * (fuel.hsKwhPerKg || 13.98) }), warnings: () => S.warnings.slice(),
    constants: { HI, KGKW, fractions: FR, co2KgPerKwh: CO2_KW, waterKgPerKwh: WATER_KW, sensibleKwPerKw: SENS_KW, alarmLelPct: alarmLel, volumeM3: V, extractPointM3h: veFlow, infiltrationPerHour: INF, co2OutdoorPpm: CO2_OUT },
    co2Source: () => ({ room: kitchen, co2M3h: CO2_KW * powerKw() * (1 - capture()) / RHO_CO2, exchangeM3h: air().Qgen + air().Qhood, hoodM3h: air().Qhood }),   // for air.js: the hob's CO2 (m3/h of CO2 that stays in the room) and the outdoor air that the kitchen exchanges without its windows
    step: h => { advance(h); if (airOwnsCo2()) app.air.step(h * 3600); return api.kitchen(); },   // advance the model without moving the clock (tests, WebMCP); the clock's own events do the same
  };
  app.gas = api;
  app.hood = hoodT ? {
    stage, running: fanRuns, flow, phase, flapOpen: () => S.flapCur, held: () => phase() === 'held', set: s => { if (!['off', 'on', 'stage-1', 'stage-2', 'stage-3', 'boost'].includes(s)) throw new Error(`"${s}" is not a hood stage (off, stage-1, stage-2, stage-3, boost).`); app.setState('cooker-hood', s); return phase(); },
    capture, heatLossW: () => heatLossWhM3K * flow() * Math.max(0, roomT() - outdoorT()), fanW: () => (fanRuns() ? fanW[stage()] || 0 : 0), warnings: () => S.warnings.filter(w => /hood|damper|held/i.test(w.msg)), runOnLeftS: () => (S.runOnUntil == null ? 0 : Math.max(0, (S.runOnUntil - clock()) * 3600)),
    stages: { flow: flowBy, fanW, capture: cap }, today: () => { const td = todayOf(); return { fanWh: td.fanWh || 0, heatLossWh: td.lossWh || 0, minutes: td.minutes || 0 }; },
  } : null;
  function outdoorT() { try { const w = app.weather && app.weather.active && app.weather.active() && app.weather.now(); return w && typeof w.T === 'number' ? w.T : w && typeof w.temp === 'number' ? w.temp : 0; } catch { return 0; } }
  // ---------- terminal words: gas · burner <1-4> <level> · cylinder replace <1|2> · hood [stage] · rain [water <litres>] ----------
  const words = a => (Array.isArray(a) ? a : (a && a._ ? a._ : [])).map(String);
  const regTerminal = () => {
    if (!app.terminal || !app.terminal.register) return false;
    app.terminal.register({ name: 'gas', summary: t('The propane hob: cylinders, burners, kitchen air'), usage: 'gas', group: 'services',
      run(args, io) {
        const s = api.state(), k = api.kitchen();
        io.kv([[t('Heat input'), s.powerKw.toFixed(2) + ' kW · ' + (s.kgPerHour).toFixed(3) + ' kg/h'], [t('Service cylinder'), s.service || '-'], [t('Regulator'), s.regulator || '-'], [t('Solenoid valve'), s.solenoid || '-'], [t('Detector'), (s.detector || '-') + ' · ' + k.lelPct + ' % LEL'], [t('Kitchen CO₂'), k.co2Ppm + ' ppm'], [t('Kitchen humidity'), k.relativeHumidityPct + ' %'], [t('Propane today'), s.today.kg.toFixed(2) + ' kg']]);
        io.table(['#', t('Cylinder'), t('State'), 'kg'], api.cylinders().map((c, i) => ({ n: i + 1, id: c.id, s: c.state, k: c.contentKg.toFixed(2) })), { keys: ['n', 'id', 's', 'k'] });
        io.table(['#', t('Burner'), 'kW', t('Level'), t('Burns')], api.burners().map(b => ({ n: b.n, k: b.kind, kw: b.kw, l: b.state, b: b.lit ? (b.byHand ? t('by hand') : t('yes')) : t('no') })), { keys: ['n', 'k', 'kw', 'l', 'b'] });
      } });
    app.terminal.register({ name: 'burner', summary: t('Turn a gas burner: off, low, medium or high'), usage: 'burner <1-4> <off|low|medium|high>', group: 'services',
      run(args, io) { const [n, lv] = words(args); if (!n || !lv) { io.error(t('Which burner and level?'), 'burner 1 high'); return; } try { const r = api.setBurner(/^\d+$/.test(n) ? +n : n, lv); io.text(r.lit ? t('Burner {n} burns ({level}).', { n, level: lv }) : t('Burner {n} is {level} and does not burn.', { n, level: lv })); } catch (e) { io.error(e.message); } } });
    app.terminal.register({ name: 'cylinder', summary: t('Exchange a propane cylinder for a full one'), usage: 'cylinder replace <1|2>', group: 'services',
      run(args, io) { const [v, n] = words(args); if (v !== 'replace' || !n) { io.error(t('Say cylinder replace 1 or cylinder replace 2.'), 'cylinder replace 1'); return; } try { replaceCylinder(cyls[(+n || 1) - 1]); io.text(t('Cylinder {n} was exchanged for a full one.', { n })); } catch (e) { io.error(e.message); } } });
    app.terminal.register({ name: 'hood', summary: t('The extract hood: show it or set a stage'), usage: 'hood [off|stage-1|stage-2|stage-3|boost]', group: 'services',
      run(args, io) { if (!app.hood) { io.error(t('This data has no extract hood.')); return; } const [s] = words(args); if (s) { try { app.hood.set(s); } catch (e) { io.error(e.message); return; } }
        io.kv([[t('Stage'), app.hood.stage()], [t('Operation'), app.hood.phase()], [t('Extract flow'), Math.round(app.hood.flow()) + ' m³/h'], [t('Make-up air flap'), st('hood-makeup-air-flap') || '-'], [t('Capture at the hob'), Math.round(100 * app.hood.capture()) + ' %']]); } });
    app.terminal.register({ name: 'rain', summary: t('The roof water: barrel, diverter, rain garden'), usage: 'rain [water <litres>]', group: 'services',
      run(args, io) { if (!app.rain) { io.error(t('This data has no rainwater.')); return; } const [w, l] = words(args); if (w === 'water') { try { app.rain.waterGarden(+l || 20); } catch (e) { io.error(e.message); return; } }
        const r = app.rain.state(); io.kv([[t('Rain'), r.rate.toFixed(1) + ' mm/h'], [t('Barrel'), Math.round(r.level) + ' / ' + r.capacityL + ' l'], [t('Diverter'), r.diverter], r.splash ? [t('At the splash blocks today'), Math.round(Object.values(r.splash).reduce((a, q) => a + q.litresToday, 0)) + ' l'] : [t('Rain garden today'), Math.round(r.garden.litresToday) + ' l']]); } });
    return true;
  };
  if (!regTerminal()) app.on('terminal-ready', regTerminal);
  syncBurners(); hoodSync('init'); publish();
  return api;
}
