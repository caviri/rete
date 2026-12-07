// Emptying the pool and filling it again (data 2026-12-07, `poolDrain` version 2): a DESIGNED plant in the cellar (south wall), SIMULATED here with the data's typical values.
// No button does it: it is a procedure of several steps with different tools, and the page follows the states of four things:
//   pool-pump (the circulation pump: off first, by hand), drain-valve (square spindle: only the VALVE KEY turns it in first person), drain-pump (switch, by hand: off | on |
//   tripped) and pool-fill-valve (by hand: the mains branch that feeds the pool's auto-fill). The WATER GAUGE reads the flow in the suction pipe and at the auto-fill valve.
// There is NO tank and NO diverter: the pool water goes drain-tee -> drain-valve -> drain-pump -> drain-check -> drain-sewer-tee -> pool-gully, the data's one route (`routes.sewer`).
// The model (rule-drain-flow): while the drain pump is on, has power and the drain valve is open, the flow is where the pump curve H = H0 - k Q2 meets the pipe's curve
//   H = Hs + r Q2:  Q = sqrt(max(0, H0 - Hs) / (k + r)) m3/h, Hs = discharge height - height of the water at the suction (flooded suction: the pool lies above the pump),
//   r from the data's route (pipe length, friction). The pool's level falls by volume (pool.js shiftVolume: the surface shrinks in the wedge above the deep end), on the page clock.
// Rules of the data: no water at the suction for 10 s of the page clock (valve closed, or the pool empty) -> the dry-run protection trips (state tripped; off resets it);
//   below the skimmers (-12 cm) the circulation pump must be off: it is stopped, with a message (pool.js also keeps it from filtering there); while the drain valve is open or the
//   drain pump runs the auto-fill is locked out (rule-drain-pool-level). Refill = the reverse: valve closed (key), pump off, pool-fill-valve open (hand), the auto-fill tops the
//   pool up from the mains on the page clock (pool.js, fillM3h), a gauge check on pool-autofill-valve, the circulation pump on when the water is back at the skimmers.
//   Wrong order is harmless and explained (log, notification, the section's list "What goes wrong").
// Time: the page clock. With the clock stopped and the pump on the clock is moved on (2 model minutes per second; autoClock(false) leaves the clock to the user).
// app.poolDrain = { state(), hint(goal?), goal(g?), steps(goal), gauge(id), readGauge(id), fillLock(), useKey(id), needsKey(id), wrongOrder(), etaEmptyH(), sectionHtml(), run(minutes),
//   autoClock(bool?), reset(), params() }; event 'pooldrain'.
import * as THREE from 'three';
import { app } from './app.js';
import { t, lang, fmtNum, dl } from './i18n.js';
import { esc } from './shared.js';
import { poseDyn } from './fixtures-things.js';
import { SPINDLE_OPEN } from './fixtures-basement.js';
import { registerActions } from './thing-actions.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const tri = o => (o && (o[lang] || o.en)) || '';
const f1 = v => fmtNum(+(+v).toFixed(1));
const sv = s => (s ? dl('stateValues', s, s) : '-');   // the name of a state value comes from the data

export function initPoolDrain(svc, data) {
  const D = data && data.poolDrain, pool = app.pool; if (!D || !pool) return null;
  const P = D.procedure || {};
  const ID = { valve: D.valves.drain, check: D.valves.check, pump: D.pump.node, circ: 'pool-pump', socket: 'cellar-socket', fillValve: 'pool-fill-valve', autoFill: 'pool-autofill-valve' };
  const KEY = new Set((D.tool && D.tool.operates) || [ID.valve]);
  const H0 = D.pump.shutOffHeadM, K = D.pump.curveK, TRIP_H = (D.pump.dryRunTripS || 10) / 3600, EMPTY = D.pool.emptyBelowM3 || 0.05, AIR_CM = D.pool.skimmerAirBelowCm ?? -12;
  const R = D.routes.sewer, WZ = D.pool.waterZ;
  const gaugeStep = (P.drain || []).find(x => x.check) || {}, fillGaugeStep = (P.refill || []).find(x => x.check) || {};
  const SUCTION_RUN = gaugeStep.onRun || 'pipe-drain-suction', FILL_GAUGE = fillGaugeStep.thing || ID.autoFill;
  // the suction side of the plant (the data's order: tee, valve, pump; the suction pipe and the pipe valve to pump): a gauge on any of them shows the water at the pump. The buried pipe itself is not pickable in first person.
  // the make-up line: the data's gauge step names the auto-fill valve, which stands inside the box of the chlorine dosing pump (it cannot be aimed at in first person), so the mains branch's own valve and the spout read the same flow
  const FILL_SET = new Set([FILL_GAUGE, ID.autoFill, ID.fillValve, 'pool-fill-spout']);
  const SUCTION = new Set([SUCTION_RUN, ...(D.runs || []).slice(0, 2), ...(D.nodes || []).slice(0, 3)]);
  const th = id => svc.thingFor(id), st = id => { try { return app.getState(id); } catch { return null; } };
  const S = { flow: 0, route: null, dryH: 0, sewerM3: 0, msg: null, wrongId: null, last: null, goal: 'drain', emptied: false, gauged: { drain: false, refill: false } };   // emptied: the pool ran dry in this procedure (the auto-fill may already add a few litres when the plant is closed)
  let busy = false;
  const setState = (id, s) => { busy = true; try { app.setState(id, s, { key: true, model: true }); } catch (e) { console.warn('[building] pool drain', e.message); } finally { busy = false; } };
  const say = (text, level = 'info', wrongId = null) => { S.msg = text; S.wrongId = wrongId; try { if (app.log) app.log(level, 'pool', text + ' (' + t('simulated') + ')'); if (app.notify) app.notify(text, { ms: 4500 }); } catch { /* no log */ } };
  const wrongO = id => (D.wrongOrder || []).find(w => w.id === id) || null;
  const wrong = id => tri((wrongO(id) || {}).text);
  const flowOf = (hs, r) => Math.sqrt(Math.max(0, H0 - hs) / (K + r));
  const power = () => { const s = th(ID.socket); return !s || !!s.live; };
  const poolVol = () => (pool.raw && pool.raw() ? pool.volume() : D.pool.volumeM3), poolLevel = () => { const s = pool.raw && pool.raw(); return s ? s.level : 0; };
  const poolZ = () => WZ + poolLevel() / 100;
  const fillRate = () => (pool.p && pool.p.fillM3h) || 0;   // the make-up flow of the auto-fill (pool.js, typical)
  const filling = () => { try { const s = pool.state(); return !!(s && s.filling); } catch { return false; } };
  const isEmpty = () => poolVol() <= EMPTY + 1e-6;

  // ---------- one step of the model: dtH hours of the page clock ----------
  function step(dtH) {
    let left = dtH; S.flow = 0; S.route = null;
    while (left > 1e-9) {
      const d = Math.min(left, 1 / 120); left -= d;   // half a minute at most: the flow follows the level
      if (st(ID.pump) !== 'on') { S.dryH = 0; break; }
      if (!power()) { S.flow = 0; S.route = 'no-power'; break; }
      const open = st(ID.valve) === 'open', v = poolVol();
      const dry = !open || v <= EMPTY + 1e-6;
      if (v <= EMPTY + 1e-6) S.emptied = true;
      if (dry) {
        S.dryH += d; S.flow = 0; S.route = 'dry';
        if (S.dryH >= TRIP_H - 1e-9) {
          setState(ID.pump, 'tripped'); S.dryH = 0;
          if (!open) say(wrong('pump-on-valve-closed') || t('The pump has no water: the dry-run protection tripped.'), 'warn', 'pump-on-valve-closed');
          else say(t('The pool is empty: the dry-run protection stopped the drain pump. Switch it off to reset it.'), 'warn');
          break;
        }
      } else {
        const q = flowOf(R.dischargeZ - poolZ(), R.frictionR), dV = Math.min(q * d, v - EMPTY);
        S.dryH = 0; S.flow = q; S.route = 'sewer'; move(-dV); S.sewerM3 += dV;
      }
    }
    if (st(ID.pump) !== 'on') S.flow = 0;
    publish();
  }
  // water out of the pool; the circulation pump must not draw air
  function move(dM3) {
    if (Math.abs(dM3) < 1e-9) return;
    pool.shiftVolume(dM3);
    if (dM3 < 0) airGuard(true);
  }
  // below the skimmers the circulation pump must be off (the rule's skimmerAirBelowCm): stop it and say so
  function airGuard(draining) {
    if (poolLevel() >= AIR_CM || !st(ID.circ) || st(ID.circ) === 'off') return;
    try { pool.set({ pump: 'off' }); } catch { setState(ID.circ, 'off'); }
    say(draining ? (wrong('circulation-pump-on') || t('The circulation pump was still on: it is stopped, the skimmers would draw air.')) : t('The water is below the skimmers: the circulation pump stays off until the pool has filled up again.'), 'warn', draining ? 'circulation-pump-on' : null);
  }
  // ---------- the clock ----------
  const clockNow = () => { const g = app.sun && app.sun.get ? app.sun.get() : null; return g ? { date: g.date, h: g.time } : null; };
  const dayNo = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;
  function onTime() {
    const c = clockNow(); if (!c) return;
    const prev = S.last; S.last = c; if (!prev) return;
    const dt = (dayNo(c.date) - dayNo(prev.date)) * 24 + (c.h - prev.h);
    if (dt > 1e-7 && dt <= 12) step(dt);   // a jump (another date, back in time) moves no water
    else publish();
  }
  let driveOff = null;
  let autoClock = true;   // api.autoClock(false): the pump does not move the clock (the user runs it)
  function driveClock() {   // the pump runs and the clock stands: the clock is moved on, two model minutes per second (the pool empties in about two minutes)
    if (driveOff || !autoClock || !app.sun || !app.sun.set || !app.addTicker) return;
    driveOff = app.addTicker(dt => {
      if (st(ID.pump) !== 'on' || !autoClock) { driveOff = null; return false; }
      if (app.sun.isPlaying && app.sun.isPlaying()) return;
      const c = clockNow(); if (!c || c.h >= 23.98) return;
      app.sun.set({ date: c.date, time: Math.min(23.99, c.h + Math.max(0.02, Math.min(0.2, dt)) * 2 / 60) });
    }, { fps: 12 });
  }
  // the lock of the auto-fill is gone (valve closed, pump off): one second of the clock lets the pool's own rule open the valve at once, with the clock stopped too
  function nudge() {
    if (fillLock() || poolLevel() >= -5 || !app.sun || !app.sun.set) return;
    const c = clockNow(); if (!c || c.h >= 23.98) return;
    app.sun.set({ date: c.date, time: c.h + 1 / 3600 });
  }
  // ---------- the things follow the states and the model ----------
  function pose() {
    const rot = (id, part, axis, a) => { const x = th(id), m = x && x.dyn && x.dyn[part]; if (m && Math.abs(m.rotation[axis] - a) > 1e-4) { m.rotation[axis] = a; poseDyn(m); app.requestRender(); } };
    for (const id of KEY) { const a = st(id) === 'open' ? SPINDLE_OPEN : 0; rot(id, 'spindle', 'z', a); rot(id, 'pointer', 'z', a); }
    const pm = th(ID.pump), tr = pm && pm.dyn && pm.dyn.trip; if (tr) { const k = st(ID.pump) === 'tripped' ? 1 : 0.001; if (Math.abs(tr.scale.x - k) > 1e-4) { tr.scale.setScalar(k); poseDyn(tr); app.requestRender(); } }
  }
  function provide() {
    const v = app.statevars; if (!v || !v.provide) return;
    try { v.provide('drain-flow', id => (id === ID.pump ? +S.flow.toFixed(2) : 0)); } catch { /* older data */ }
  }
  let lastKey = '';
  function publish() {
    pose();
    if (isEmpty()) S.emptied = true; else if (poolLevel() >= -5) S.emptied = false;
    const k = [S.flow.toFixed(2), S.route, st(ID.pump), st(ID.valve), st(ID.fillValve), poolLevel().toFixed(2), filling(), S.gauged.drain, S.gauged.refill, S.goal].join('|');
    if (k !== lastKey) { lastKey = k; app.emit('pooldrain', { state: state() }); app.requestRender && app.requestRender(); }
  }
  // ---------- states: a person's change ----------
  const prevState = new Map();
  app.on('state', e => {
    if (!e || busy) { if (e) prevState.set(e.id, e.state); return; }
    const was = prevState.get(e.id); prevState.set(e.id, e.state);
    if (e.id === ID.pump) {
      if (e.state === 'tripped' && was !== 'tripped') { setState(ID.pump, 'off'); e = { id: ID.pump, state: 'off' }; }   // only the dry-run protection trips the pump: a person who steps the switch past `on` switches it off
      if (e.state === 'on' && was === 'tripped') { setState(ID.pump, 'tripped'); say(t('The dry-run protection has tripped: switch the drain pump off first to reset it.'), 'warn'); }
      else if (e.state === 'on') { S.dryH = 0; S.msg = null; S.wrongId = null; if (!power()) say(t('The drain pump has no power: its socket is not live.'), 'warn'); driveClock(); }
      else if (e.state === 'off') { S.dryH = 0; if (S.wrongId === 'pump-on-valve-closed') { S.msg = null; S.wrongId = null; } }
    }
    if (e.id === ID.valve && e.state === 'open' && st(ID.pump) !== 'on') { S.msg = wrong('valve-open-pump-off') || null; S.wrongId = 'valve-open-pump-off'; }
    if (e.id === ID.valve && e.state === 'closed' && S.wrongId === 'valve-open-pump-off') { S.msg = null; S.wrongId = null; }
    if (e.id === ID.circ && e.state !== 'off') airGuard(false);
    if ([ID.pump, ID.valve, ID.circ, ID.fillValve].includes(e.id)) {
      try { pool.sync && pool.sync(); } catch { /* no weather */ }
      publish(); app.emit('pooldrain', { state: state() });
      if ([ID.pump, ID.valve].includes(e.id)) nudge();
    }
  });
  for (const id of Object.values(ID)) { const s = st(id); if (s) prevState.set(id, s); }
  // the valve key: in first person the bare hand does not turn the shut-off valve (walk.js toggles a thing with states through app.toggleState)
  const holdsKey = () => { try { const s = app.tools && app.tools.selected && app.tools.selected(); return !!s && (s.id === 'valve-key' || s === 'valve-key'); } catch { return false; } };
  const inWalk = () => { try { return !!(app.walk && typeof app.walk.info === 'function' && app.walk.info().active); } catch { return false; } };
  const toggle0 = app.toggleState;
  app.toggleState = function (id, ...rest) {
    if (KEY.has(id) && inWalk() && !holdsKey()) { say(wrong('valve-by-hand') || t('This valve has a square spindle: it turns only with the valve key.'), 'warn', 'valve-by-hand'); return st(id); }
    return toggle0.call(this, id, ...rest);
  };
  function useKey(id) {
    if (!KEY.has(id)) throw new Error(t('The valve key fits only the drain valve of the pool draining plant.'));
    const s = st(id) === 'open' ? 'closed' : 'open'; app.setState(id, s, { key: true }); return { id, state: st(id) };
  }
  // ---------- the hand tool ----------
  let toolDone = false;
  function keyModel() {
    const g = new THREE.Group(), m = new THREE.MeshStandardMaterial({ color: '#8f979e', roughness: 0.4, metalness: 0.8 }), y = new THREE.MeshStandardMaterial({ color: '#c9a227', roughness: 0.4, metalness: 0.6 });
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.2, 10), m); bar.rotation.x = Math.PI / 2; bar.position.z = -0.02; g.add(bar);
    const tee = new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.16, 10), m); tee.rotation.z = Math.PI / 2; tee.position.z = 0.08; g.add(tee);
    const sock = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.03, 0.035), y); sock.position.z = -0.13; g.add(sock);
    return { group: g, screen: null, glow: null, kind: 'valve-key', scale: 0.8, tilt: 0.35 };
  }
  function registerTool() {
    if (toolDone || !app.tools || typeof app.tools.register !== 'function') return;
    toolDone = true;
    const L = (D.tool && D.tool.labels) || { en: 'Valve key', es: 'Llave de válvulas', de: 'Schieberschlüssel' };
    const sample = c => {
      const h = c.hit, x = h && h.th, ok = !!(x && KEY.has(x.id)), far = ok && h.dist > 3.2;
      return { ok: true, value: ok ? (st(x.id) === 'open' ? 1 : 0) : null, big: ok ? t(st(x.id) === 'open' ? 'is open' : 'is closed') : '--', unit: '', lines: [ok ? (far ? t('too far: step closer') : t('click turns the spindle')) : t('Aim at a valve with a square spindle')], status: ok ? svc.names.thing(x.id) : (h ? t('not a key valve') : t('no target')), tag: '', point: h ? h.point.toArray() : null, target: ok && !far ? { id: x.id, name: svc.names.thing(x.id), room: x.room || '' } : null };
    };
    try {
      app.tools.register({ id: 'valve-key', page: 2, labels: L, icon: '<path d="M5 5h14M12 5v11M9.5 16h5v4h-5z"/>', model: keyModel, aim: true, desc: () => t('Turns the square spindle of the drain valve of the pool draining plant: aim at the valve and click'), sample, screen: () => null,
        use: r => { if (!r.target) return { partial: true, note: r.lines[0] }; const o = useKey(r.target.id); return { value: o.state === 'open' ? 1 : 0, unit: '', text: r.target.name + ': ' + sv(o.state) }; } });
    } catch (e) { console.warn('[building] the valve key', e.message); }
  }
  registerTool();
  if (!toolDone && app.loadWalk) { const lw = app.loadWalk; app.loadWalk = (...a) => lw(...a).then(r => { registerTool(); return r; }); }
  app.on('tool', registerTool); app.on('walk', registerTool);
  // a reading of the water gauge on the plant counts as the gauge step (a check step of the data's procedure): the suction pipe with the valve open, the auto-fill valve passing water
  app.on('tool', e => { const m = e && e.measurement; if (m && m.tool === 'water' && m.thing) gaugeUsed(m.thing, m.value); });
  function gaugeUsed(id, value) {
    let ch = false;
    if (SUCTION.has(id) && st(ID.valve) === 'open' && !isEmpty() && !S.gauged.drain) { S.gauged.drain = true; ch = true; }
    if (FILL_SET.has(id) && +value > 0 && !S.gauged.refill) { S.gauged.refill = true; ch = true; }
    if (ch) { publish(); app.emit('pooldrain', { state: state() }); }
  }
  // ---------- the water gauge (tool-samples.js) on a thing of the plant ----------
  const ownIds = new Set([...(D.nodes || []), ...(D.runs || [])]);
  const zOf = id => { const n = (data.nodes || []).find(x => x.id === id); if (n && n.p) return n.p[2]; const r = (data.runs || []).find(x => x.id === id); if (r && r.path && r.path.length) return r.path.reduce((a, p) => a + p[2], 0) / r.path.length; return null; };
  function gauge(id) {
    if (FILL_SET.has(id)) {   // the make-up of the pool: the flow of the auto-fill while it fills
      const q = filling() ? fillRate() : 0, lock = fillLock();
      return { value: +q.toFixed(2), unit: 'm³/h', big: f1(q), lines: [q > 0 ? t('the auto-fill tops the pool up from the mains') : lock ? t('locked out while the drain valve is open or the drain pump runs') : poolLevel() >= -5 ? t('closed: the water is at the skimmers') : t('closed now: it opens when the clock runs'), t('simulated')] };
    }
    if (!ownIds.has(id)) return null;
    const q = S.flow, z = zOf(id), head = z == null ? null : poolZ() - z, valve = st(ID.valve);
    const lines = [];
    if (q > 0) lines.push(t('water flows to the sewer'));
    else if (valve === 'open' && !isEmpty()) lines.push(t('water stands at the pump, the pump is off: nothing flows') + (head != null && head > 0 ? ' (' + t('static head {h} m', { h: f1(head) }) + ')' : ''));
    else if (valve === 'closed') lines.push(t('the drain valve is closed: no flow'));
    else lines.push(t('no flow'));
    lines.push(t('simulated'));
    return { value: +q.toFixed(2), unit: 'm³/h', big: f1(q), lines };
  }
  // the gauge read without a hand (WebMCP): the same reading, and it counts as the check step
  function readGauge(id) {
    const g = gauge(id); if (!g) throw new Error(t('The water gauge reads the pipes and valves of the pool draining plant and the auto-fill valve.'));
    gaugeUsed(id, g.value); return { thing: id, ...g, simulated: true };
  }
  // ---------- the procedure: which step is next ----------
  function steps(goal = S.goal) {
    const s = { circ: st(ID.circ), valve: st(ID.valve), pump: st(ID.pump), fill: st(ID.fillValve) }, empty = isEmpty() || S.emptied, lvl = poolLevel(), full = lvl >= -5;
    const L = P[goal] || [], by = n => L.find(x => x.step === n) || {}, out = [];
    const add = (n, done, o = {}) => { const d = by(n); out.push({ step: n, text: o.text || tri(d.text), done: !!done, thing: d.thing || null, state: d.state || null, tool: d.tool || null, check: !!d.check, onRun: d.onRun || null, ...o }); };
    const trip = s.pump === 'tripped' && !empty ? { text: t('The dry-run protection has tripped: switch the drain pump off first to reset it.') } : {};
    if (goal === 'refill') {
      add(1, s.valve === 'closed'); add(2, s.pump === 'off');
      add(3, s.fill === 'open');
      add(4, S.gauged.refill || full, filling() ? {} : { note: lvl < -5 ? t('The auto-fill valve is shut now: it opens as soon as the drain valve is closed and the pump is off and the clock runs.') : '' });
      add(5, s.circ !== 'off' && lvl >= AIR_CM, lvl < AIR_CM ? { note: t('The water is still below the skimmers: the auto-fill tops the pool up from the mains.') } : {});
      return out;
    }
    add(1, s.circ === 'off' || empty); add(2, s.valve === 'open' || empty); add(3, S.gauged.drain || s.pump === 'on' || empty);
    add(4, s.pump === 'on' || empty, trip); add(5, empty && s.pump === 'off'); add(6, empty && s.valve === 'closed');
    return out;
  }
  // hours to empty from the water that is in the pool now, by the data's rule (the pump curve against the pipe over the falling level, in 0.5 cm steps)
  function etaEmptyH(fromLevelCm = poolLevel()) {
    let l = fromLevelCm, t0 = 0, guard = 0;
    while (l > -160 && guard++ < 1000) {
      const l1 = Math.max(-160, l - 0.5), dV = pool.volumeAt(l) - pool.volumeAt(l1), v1 = pool.volumeAt(l1);
      if (v1 <= EMPTY) { t0 += Math.max(0, pool.volumeAt(l) - EMPTY) / flowOf(R.dischargeZ - (WZ + l / 100), R.frictionR); break; }
      t0 += dV / flowOf(R.dischargeZ - (WZ + (l + l1) / 200), R.frictionR); l = l1;
    }
    return t0;
  }
  const refillEta = target => Math.max(0, pool.volumeAt(target) - poolVol()) / Math.max(1e-6, fillRate());
  function hint(goal = S.goal) {
    const list = steps(goal), next = list.find(x => !x.done);
    if (!next) return { goal, done: true, text: goal === 'refill' ? t('Done: the water is back at the skimmers and the circulation pump runs.') : t('Done: the pool is empty and the plant is closed.') };
    const running = st(ID.pump) === 'on' && S.flow > 0;
    if (goal === 'drain' && running && list.filter(x => !x.done).every(x => x.step >= 5)) return { goal, done: false, step: next.step, waiting: true, text: t('The pump is running: {flow} m³/h. Wait, or let the clock run.', { flow: f1(S.flow) }), next: next.text, etaH: +etaEmptyH().toFixed(2), thing: next.thing, tool: next.tool };
    if (goal === 'refill' && next.step === 5 && poolLevel() < AIR_CM) return { goal, done: false, step: 5, waiting: true, text: t('The auto-fill tops the pool up at {flow} m³/h: about {h} h until the water is at the skimmers. Let the clock run.', { flow: f1(fillRate()), h: f1(refillEta(AIR_CM)) }), next: next.text, etaH: +refillEta(AIR_CM).toFixed(2), thing: next.thing, tool: next.tool };
    return { goal, done: false, step: next.step, text: next.text, thing: next.thing, tool: next.tool, check: next.check, onRun: next.onRun, note: next.note || null };
  }
  function state() {
    const v = poolVol(), lock = fillLock();
    return { simulated: true, designed: true, goal: S.goal, pool: { volumeM3: +v.toFixed(3), fullM3: D.pool.volumeM3, levelCm: +poolLevel().toFixed(2), empty: v <= EMPTY + 1e-6 },
      valve: st(ID.valve), pump: st(ID.pump), circulationPump: st(ID.circ), fillValve: st(ID.fillValve), power: power(), flowM3h: +S.flow.toFixed(2), route: S.route, toSewerM3: +S.sewerM3.toFixed(3),
      autoFill: { locked: lock, filling: filling(), flowM3h: filling() ? fillRate() : 0 }, autoFillLocked: lock, gauged: { ...S.gauged }, emptyFromFullH: D.times.emptyHours, emptyFromNowH: +etaEmptyH().toFixed(2),
      message: S.msg, hint: hint() };
  }
  const fillLock = () => st(ID.valve) === 'open' || st(ID.pump) === 'on';   // rule-drain-pool-level
  // run the model for some minutes of the page clock (the clock is moved): for the tools and the checks
  function run(minutes = 10) {
    const c = clockNow(); if (!c) throw new Error('The page clock is not there yet.');
    let m = Math.max(0, +minutes || 0);
    while (m > 1e-6) { const now = clockNow(), d = Math.min(m, 30, Math.max(0, (23.99 - now.h) * 60)); if (d <= 1e-6) break; app.sun.set({ date: now.date, time: now.h + d / 60 }); if (S.last && Math.abs(S.last.h - (now.h + d / 60)) > 1e-6) onTime(); m -= d; }
    return state();
  }
  function reset() { S.flow = 0; S.route = null; S.dryH = 0; S.sewerM3 = 0; S.msg = null; S.wrongId = null; S.goal = 'drain'; S.emptied = false; S.gauged = { drain: false, refill: false }; publish(); app.emit('pooldrain', { state: state() }); }
  // ---------- the rows of the Pool section (pool-ui.js draws them) ----------
  const toolName = x => (x === 'valve-key' ? tri(D.tool && D.tool.labels) || t('Valve key') : x === 'water-gauge' ? t('Water gauge') : t('by hand'));
  function sectionHtml() {
    const s = state(), h = s.hint, list = steps(), row = (a, b) => `<div class="row"><span>${esc(a)}</span>${b}</div>`;
    const chip = v => `<b>${esc(sv(v))}</b>`, cur = h.done ? null : h.step;
    const eta = s.pool.empty ? '' : row(t('Time to empty'), `<b>${f1(s.emptyFromNowH)} h</b> (${esc(t('from full: {h} h, by the data', { h: f1(s.emptyFromFullH) }))})`);
    const al = s.autoFill.locked ? ' <span class="chip">' + esc(t('locked out')) + '</span>' : s.autoFill.filling ? ' · ' + f1(s.autoFill.flowM3h) + ' m³/h' : '';
    return `<div class="pool-drain" id="poolDrain"><p class="note"><b>${esc(t('Emptying the pool'))}</b>: ${esc(t('a designed plant in the cellar, simulated with typical values. The pump sends the water to the sewer, there is no tank. It is a procedure of several steps with the hand, the valve key and the water gauge, not a button.'))}</p>
      ${row(t('Water in the pool'), `<b>${f1(s.pool.volumeM3)} m³</b> / ${f1(s.pool.fullM3)} m³ · ${f1(s.pool.levelCm)} cm${s.pool.empty ? ' <span class="chip">' + esc(t('empty')) + '</span>' : ''}`)}
      ${row(t('Drain valve'), chip(s.valve))}
      ${row(t('Drain pump'), chip(s.pump) + (s.flowM3h > 0 ? ` · ${f1(s.flowM3h)} m³/h` : '') + (s.pump === 'tripped' ? ' <span class="chip bad">' + esc(t('dry-run protection')) + '</span>' : ''))}
      ${row(t('Auto-fill'), `<b>${esc(s.autoFill.filling ? t('open') : t('closed'))}</b>${al}`)}
      ${row(t('To the sewer'), `<b>${f1(s.toSewerM3)} m³</b>`)}${eta}
      ${row(t('What to do'), `<select id="poolDrainGoal" aria-label="${esc(t('What to do'))}"><option value="drain"${s.goal === 'drain' ? ' selected' : ''}>${esc(t('empty the pool'))}</option><option value="refill"${s.goal === 'refill' ? ' selected' : ''}>${esc(t('refill from the mains'))}</option></select>`)}
      <ol class="pd-steps" id="poolDrainSteps" style="margin:4px 0 4px 18px;padding:0;font-size:.92em">${list.map(x => `<li data-step="${x.step}" data-done="${x.done ? 1 : 0}"${x.step === cur ? ' aria-current="step" style="font-weight:600"' : ''}>${x.done ? '&#10003; ' : ''}${esc(x.text)} <i>(${esc(toolName(x.tool))})</i></li>`).join('')}</ol>
      <p class="note" id="poolDrainHint"><b>${esc(h.done ? t('Done') : t('Next step'))}</b>: ${esc(h.text)}${h.note ? ' ' + esc(h.note) : ''}${!h.done && h.tool ? ' <i>(' + esc(t('tool')) + ': ' + esc(toolName(h.tool)) + ')</i>' : ''}${h.thing ? ' <button class="btn sm" type="button" id="poolDrainShow" data-id="' + esc(h.onRun || h.thing) + '">' + esc(t('Show')) + '</button>' : ''}</p>
      ${s.message ? `<p class="note" id="poolDrainMsg">${esc(s.message)}</p>` : ''}
      <details id="poolDrainWrong"><summary>${esc(t('What goes wrong'))}</summary>${(D.wrongOrder || []).map(w => `<p class="note" data-wrong="${esc(w.id)}"${S.wrongId === w.id ? ' style="font-weight:600"' : ''}>${esc(tri(w.text))}</p>`).join('')}</details></div>`;
  }
  function bindSection(root) {
    const g = root.querySelector('#poolDrainGoal'); if (g) g.addEventListener('change', e => { S.goal = e.target.value === 'refill' ? 'refill' : 'drain'; app.emit('pooldrain', { state: state() }); });
    const b = root.querySelector('#poolDrainShow'); if (b) b.addEventListener('click', () => { try { if (app.select) app.select(b.dataset.id); if (svc.focus) svc.focus(b.dataset.id); } catch { /* not selectable */ } });
  }
  // the verbs of the context menu and the inspector
  registerActions(id => {
    if (KEY.has(id)) return [{ id: 'valve-key', label: st(id) === 'open' ? t('Close with the valve key') : t('Open with the valve key'), run: () => useKey(id) }];
    if (id === ID.pump && st(id) === 'tripped') return [{ id: 'pump-reset', label: t('Reset the dry-run protection (switch off)'), run: () => app.setState(id, 'off') }];
    return [];
  });
  if (app.registerReset) app.registerReset('simulation', () => { const ch = S.sewerM3 > 0 || S.gauged.drain || S.gauged.refill; reset(); return ch ? 'pool draining' : false; }, 'pool draining', () => ({ sewerM3: S.sewerM3 }));
  if (app.modelStates) app.modelStates.push(id => id === ID.pump && st(ID.pump) === 'tripped');
  app.on('time', onTime); app.on('ready', () => { provide(); pose(); }); app.on('svclive', publish);
  const api = { data: D, ids: ID, state, hint, steps, goal: g => { if (g === 'drain' || g === 'refill') { S.goal = g; publish(); app.emit('pooldrain', { state: state() }); } return S.goal; }, gauge, readGauge, fillLock, useKey, needsKey: id => KEY.has(id), sectionHtml, bindSection, run, reset, step, etaEmptyH, toolName,
    wrongOrder: () => (D.wrongOrder || []).map(w => ({ id: w.id, when: w.when, result: w.result, text: tri(w.text), triggered: S.wrongId === w.id })),
    params: () => ({ shutOffHeadM: H0, curveK: K, route: JSON.parse(JSON.stringify(R)), emptyBelowM3: EMPTY, skimmerAirBelowCm: AIR_CM, dryRunTripS: D.pump.dryRunTripS, fillM3h: fillRate() }), flowAt: levelCm => flowOf(R.dischargeZ - (WZ + levelCm / 100), R.frictionR),
    autoClock: v => { if (v != null) { autoClock = !!v; if (autoClock && st(ID.pump) === 'on') driveClock(); } return autoClock; }, toolRegistered: () => toolDone };
  app.poolDrain = api;
  provide(); S.last = clockNow(); pose();
  return api;
}
