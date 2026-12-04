// What the rainwater things do while the page runs (data 2026-12-01 `rain`; the drawings are in fixtures-gas.js). SIMULATED. Everything advances on the PAGE CLOCK (the sun's date and
// time, event 'time'); the rain is the weather source's precipitation at the page's time (app.weather.now().precip, mm/h; a weather scenario with `rain` counts).
//   roof water   every downpipe takes half a roof slope: 35.75 m2 of roof = 35.75 l per mm of rain (rain.sizing.barrel.litresPerMmOfRain), runoff coefficient 1.
//   barrel       the north-east downpipe feeds the diverter. State `to-barrel`: all of its water runs into the barrel (rain-barrel-level + 35.75 l/mm x rain x dt); the barrel holds
//                250 l, the excess leaves through the overflow to the north-east gully. State `to-drain`: the water goes to the gully. The diverter rule (rule-rain-diverter) sets
//                `to-drain` at 240 l or more (or when it freezes, below 0 C) and takes it back to `to-barrel` below 240 l when the rule had switched it (a person's choice is kept).
//   splash       2026-12-04 (data `rain` version 2, the simple design): every downpipe discharges at its foot over its splash block (rain-splash-sw/se/nw/ne); the north-east one only while `to-drain` or
//                while the full barrel overflows. Nothing is piped: app.rain.garden() stays {litres: 0, litresToday: 0}; the rain garden hollow only takes surface water and is drawn wet while it rains and as
//                it dries (syncWet: app.land.setRainGardenWet). app.rain.splash(id) = {wet, flow, litres, litresToday}: flow 0..1 while the water leaves there (a stream from the shoe), wet 0..1 the sheet of water
//                on the block and the gravel in front: it follows the rain rate while it rains and fades over DRY_H hours of the page clock after it stops. It moves with the page clock events
//                ('time', 'weather'), not with frames: a still scene (scenery.get().still) shows the state without any animation loop, and nothing is allocated.
//   garden       2026-12-01 to 2026-12-03 data (gullies and buried pipes): the east side (south-east downpipe, the north-east one while `to-drain`, the barrel's overflow) runs through the chamber to the
//                infiltration pit of the rain garden: app.rain.garden() = {litres, litresToday}. The west side (south-west, north-west) goes to the two soakaways.
//   water flows  the runs of the system carry water (flow animation, only while the page animates and only the runs the water takes) while it rains; the barrel's fill hose while
//                `to-barrel` and below 250 l, its overflow while it is full.
//   watering     app.rain.waterGarden(l = 20): takes l from the barrel (the "water the garden" action).
// API: app.rain = { level(), capacityL, litresPerMm, rate(), raining(), diverter(), share(), garden(), splash(id), overflowL(), flowing(id), owns(id), waterGarden(l), step(hours, mmPerHour), state() }; event 'rain' {what}.
import { app } from './app.js';
import { t, dl } from './i18n.js';
import { HOOKS, dynGas } from './fixtures-gas.js';
import { registerActions } from './thing-actions.js';

export function initRain(svc, data) {
  const R = data.rain || null, barrelT = svc.thingFor('rain-barrel'), divT = svc.thingFor('rain-diverter');
  if (!R || !barrelT || !divT) return null;
  const SV = () => app.statevars, st = id => { try { return app.getState(id); } catch { return undefined; } };
  const rule = (data.rules || []).find(r => r.id === 'rule-rain-diverter') || {}, LPM = rule.litresPerMmOfRain || (R.sizing && R.sizing.barrel && R.sizing.barrel.litresPerMmOfRain) || 35.75;
  const CAP = (R.sizing && R.sizing.barrel && R.sizing.barrel.volumeL) || 250, FULL = rule.toDrainAtOrAboveL || 240, ids = new Set((data.runs || []).filter(r => /^pipe-rain-/.test(r.id)).map(r => r.id));
  const S = { last: null, auto: false, garden: 0, gardenToday: 0, date: null, overflow: 0, rate: 0 };
  // 2026-12-04: the splash blocks. `simple` = the data has the four (older data has gullies and buried pipes: the old behaviour below stays for it)
  const SPL = ['sw', 'se', 'nw', 'ne'].map(c => 'rain-splash-' + c), SPT = SPL.map(id => svc.thingFor(id)), simple = SPT.every(Boolean), DRY_H = 0.75;
  const SP = {}; for (const id of SPL) SP[id] = { wet: 0, flow: 0, litres: 0, litresToday: 0 };
  HOOKS.splash = id => SP[id] || { wet: 0, flow: 0 };
  const clock = () => { const g = app.sun.get(); return Date.parse(g.date + 'T00:00:00Z') / 3600000 + g.time; };
  const log = (level, msg, d) => { try { app.log && app.log(level, 'rain', msg, d); } catch { /* none */ } };
  const level = () => { try { const v = SV().getValue('rain-barrel-level', 'rain-barrel'); return typeof v === 'number' ? v : 0; } catch { return 0; } };
  const setLevel = l => { try { SV().writeSim('rain-barrel-level', [['rain-barrel', Math.max(0, Math.min(CAP, l))]]); } catch { /* none */ } };
  const weather = () => { try { const W = app.weather; return W && W.active && W.active() ? W.now() : null; } catch { return null; } };
  const rate = () => { const w = weather(); return w && w.precip > 0 ? w.precip : 0; };
  const THRESH = (data.rules || []).find(r => r.id === 'rule-roof-window-rain-close'), RAINING = (THRESH && THRESH.threshold) || 0.05;
  const raining = () => rate() >= RAINING;
  const frozen = () => { const w = weather(); return !!w && typeof w.T === 'number' && w.T < 0; };
  const share = () => (st('rain-diverter') === 'to-barrel' && level() < CAP ? 1 : 0);
  HOOKS.barrelL = level; HOOKS.barrelMax = CAP;
  const touch = () => { dynGas(barrelT, null, { refresh: svc.refresh }); dynGas(divT, st('rain-diverter'), { refresh: svc.refresh }); if (simple) for (const t of SPT) dynGas(t, null, { refresh: svc.refresh }); app.requestRender(); };
  // does the water of this block's downpipe leave here now? (the three others always; the north-east one when the diverter sends it to the ground or the full barrel overflows)
  const leavesHere = id => id !== 'rain-splash-ne' || st('rain-diverter') === 'to-drain' || level() >= CAP;
  function splash(h, mm) {   // h hours at mm mm/h of the page clock (h = 0: only the weather or the diverter changed)
    const on = mm >= RAINING, k = Math.min(1, Math.max(0.2, mm / 6));
    for (const id of SPL) {
      const q = SP[id], go = on && leavesHere(id);
      q.flow = go ? k : 0; q.wet = go ? (k >= q.wet ? k : Math.max(k, q.wet - h / DRY_H)) : Math.max(0, q.wet - h / DRY_H); if (q.wet < 0.005) q.wet = 0;   // it rises at once with the rain and fades over DRY_H hours
    }
  }

  function rule1() {   // rule-rain-diverter
    const L = level(), d = st('rain-diverter');
    if ((L >= FULL || frozen()) && d !== 'to-drain') { S.auto = true; app.setState('rain-diverter', 'to-drain'); log('info', frozen() ? (simple ? t('The barrel is frozen: the diverter lets the roof water run onto the ground') : t('The barrel is frozen: the diverter sends the roof water to the drain')) : (simple ? t('The barrel holds {l} l: the diverter lets the roof water run onto the ground', { l: Math.round(L) }) : t('The barrel holds {l} l: the diverter sends the roof water to the drain', { l: Math.round(L) })), { rule: 'rule-rain-diverter' }); }
    else if (S.auto && L < FULL && !frozen() && d === 'to-drain') { S.auto = false; app.setState('rain-diverter', 'to-barrel'); log('info', t('The barrel holds {l} l: the diverter fills it again', { l: Math.round(L) }), { rule: 'rule-rain-diverter' }); }
  }
  function advance(h, mm) {   // h hours of the page clock at `mm` mm/h
    if (!(h > 0)) return;
    const d = app.sun.get().date; if (S.date !== d) { S.date = d; S.gardenToday = 0; }
    S.rate = mm;
    if (simple) for (const id of SPL) if (S.date === d && SP[id].dayOf !== d) { SP[id].litresToday = 0; SP[id].dayOf = d; }
    if (mm >= RAINING || mm > 0) {
      const roof = LPM * mm * h;   // litres through the north-east downpipe
      let toBarrel = st('rain-diverter') === 'to-barrel' ? roof : 0, toDrain = roof - toBarrel, over = 0;
      const L0 = level(), L1 = L0 + toBarrel; if (L1 > CAP) { over = L1 - CAP; toBarrel -= over; }
      setLevel(L0 + toBarrel); S.overflow = over;
      if (simple) {   // every downpipe lets its water out at its foot; nothing goes into a pipe (the garden stays at 0)
        for (const id of SPL) { const q = id === 'rain-splash-ne' ? toDrain + over : roof; SP[id].litres += q; SP[id].litresToday += q; }
      } else { const east = LPM * mm * h /* south-east */ + toDrain + over; S.garden += east; S.gardenToday += east; }
    } else S.overflow = 0;
    if (simple) splash(h, mm);
    rule1(); touch(); syncFlows(mm); app.emit('rain', { what: 'advance', hours: h, mm });
  }
  // the flow animation asks flowing(id): the layer is recomputed only when what flows changes (rain starts or stops, the diverter turns, the barrel fills)
  let flowKey = null;
  function syncFlows(mm = rate()) { if (simple) splash(0, mm); syncWet(); const k = raining() + '|' + st('rain-diverter') + '|' + (level() >= CAP); if (k === flowKey) return; flowKey = k; if (svc.recompute) svc.recompute(); }
  // the rain garden looks soaked while it rains (2026-12-01 to 2026-12-03: the east downpipes discharge into it; 2026-12-04: it only takes the surface water of the hollow, no pipe leads there)
  // and dries with the ground (the weather's wetness, a hollow stays wet half again as long); the land layer draws it (land-view.js setRainGardenWet)
  function syncWet() { const L_ = app.land; if (!L_ || !L_.setRainGardenWet) return; let g = 0; try { const W = app.weather; g = W && W.active && W.active() && W.ground ? W.ground().wet || 0 : 0; } catch { g = 0; } L_.setRainGardenWet(raining() ? 1 : Math.min(1, 1.5 * g)); }
  function onTime() { const now = clock(), dt = S.last == null ? 0 : now - S.last; S.last = now; if (dt > 0 && dt <= 48) advance(dt, rate()); else syncWet(); }
  function waterGarden(l = 20) { const have = level(), take = Math.min(have, Math.max(0, +l || 0)); if (take <= 0) throw new Error(t('The rain barrel is empty')); setLevel(have - take); rule1(); touch(); log('info', t('The garden was watered with {l} l from the rain barrel', { l: Math.round(take) }), { litres: take }); app.emit('rain', { what: 'water', litres: take }); return level(); }

  // which runs carry water now: all of the roof side while it rains; the barrel's hoses by the diverter and the level; the buried pipes by the side
  function flowing(id) {
    if (!raining()) return false;
    const d = st('rain-diverter'), full = level() >= CAP;
    if (id === 'pipe-rain-dp-ne-diverter') return true;
    if (id === 'pipe-rain-barrel-fill') return d === 'to-barrel' && !full;
    if (id === 'pipe-rain-barrel-overflow') return d === 'to-barrel' && full;
    if (id === 'pipe-rain-dp-ne' || id === 'pipe-rain-ne-chamber') return d === 'to-drain' || (d === 'to-barrel' && full);
    if (id === 'pipe-rain-chamber-garden') return true;
    if (simple && /^pipe-rain-dp-[a-z]{2}$/.test(id)) return id !== 'pipe-rain-dp-ne' || leavesHere('rain-splash-ne');   // the downpipe's last stretch to the shoe
    return ids.has(id);
  }
  registerActions(id => (id === 'rain-barrel' && level() > 0 ? [{ id: 'water', label: t('Water the garden (20 l from the barrel)'), run: () => waterGarden(20) }] : []));
  app.on('state', e => { if (e && e.id === 'rain-diverter') { if (app.batchChanging) S.auto = false; touch(); syncFlows(); } });   // a reset or a scenario puts the diverter back: the rule's own switch is forgotten
  app.on('time', onTime); app.on('weather', e => { if (e && e.what === 'fx') return; rule1(); syncFlows(); });
  app.on('ready', () => { S.last = clock(); syncWet(); });
  try { S.last = clock(); } catch { S.last = null; }
  app.registerReset('simulation', () => {
    const dirty = S.garden > 0 || S.auto || S.overflow > 0 || (simple && SPL.some(id => SP[id].litres > 0 || SP[id].wet > 0)); S.garden = 0; S.gardenToday = 0; S.auto = false; S.overflow = 0; S.date = null; S.last = clock();
    if (simple) for (const id of SPL) { const q = SP[id]; q.wet = q.flow = q.litres = q.litresToday = 0; q.dayOf = null; }
    touch(); return dirty ? 'rain' : false;
  }, 'rain', () => ({ garden: +S.garden.toFixed(1), auto: S.auto, splash: simple ? +SPL.reduce((a, id) => a + SP[id].litres, 0).toFixed(1) : 0 }));

  const api = {
    level, capacityL: CAP, litresPerMm: LPM, rate, raining, diverter: () => st('rain-diverter'), share, garden: () => ({ litres: S.garden, litresToday: S.gardenToday }), overflowL: () => S.overflow,
    splash: id => { const q = SP[id]; return q ? { wet: q.wet, flow: q.flow, litres: q.litres, litresToday: q.litresToday } : null; }, simple,
    flowing, owns: id => ids.has(id), waterGarden, step: (h, mm) => { advance(h, mm); return api.state(); },
    state: () => ({ level: level(), capacityL: CAP, diverter: st('rain-diverter'), share: share(), rate: rate(), raining: raining(), garden: api.garden(), splash: simple ? Object.fromEntries(SPL.map(id => [id, api.splash(id)])) : null, frozen: frozen(), auto: S.auto }),
  };
  app.rain = api; void dl;
  touch();
  return api;
}
