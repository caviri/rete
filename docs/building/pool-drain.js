// Emptying the pool and filling it again (data 2026-12-05, `poolDrain`): DESIGNED plant in the cellar, SIMULATED here with the data's typical values. No button does it: it is
// a procedure of several steps with different tools, and the page only follows the states of five things:
//   pool-pump (the circulation pump: off first), drain-valve and drain-tank-valve (square spindle: only the VALVE KEY turns them in first person), drain-diverter (lever, by
//   hand: tank | sewer | pool), drain-pump (switch, by hand: off | on | tripped).
// The model (rule-drain-flow): while the drain pump is on and has power, the flow is where the pump curve H = H0 - k Q2 meets the pipe's curve H = Hs + r Q2:
//   Q = sqrt(max(0, H0 - Hs) / (k + r)) m3/h, Hs = discharge height - height of the water at the suction, r from the data's route (pipe length, friction). The suction is the
//   pool (drain valve open) or the tank (tank outlet valve open, drain valve closed); the discharge is the diverter's position. The pool's level falls or rises by volume
//   (pool.js shiftVolume: the surface shrinks in the wedge above the deep end), the tank fills to its usable volume.
// Rules of the data: no water at the suction for 10 s of the page clock -> the dry-run protection trips (state tripped; off resets it); the tank full with the diverter on
// tank -> the float switch stops the pump (off); water leaving the pool while the circulation pump is on and the level is below the skimmers -> the circulation pump is
// stopped; while the drain valve is open or the drain pump runs the auto-fill is locked out. Wrong order is harmless and explained (log, notification, the section's hint).
// Time: the page clock. With the clock stopped and the pump on the clock is moved on (2 model minutes per second; autoClock(false) leaves the clock to the user).
// app.poolDrain = { state(), hint(goal?), goal(g?), steps(goal), gauge(id), fillLock(), useKey(id), needsKey(id), sectionHtml(), run(minutes), autoClock(bool?), reset(), params() }; event 'pooldrain'.
import * as THREE from 'three';
import { app } from './app.js';
import { t, lang, fmtNum, dl } from './i18n.js';
import { esc } from './shared.js';
import { poseDyn } from './fixtures-things.js';
import { DIVERTER_ANGLE, SPINDLE_OPEN } from './fixtures-basement.js';
import { registerActions } from './thing-actions.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const lab = o => (o && o.labels && (o.labels[lang] || o.labels.en)) || '';
const tri = o => (o && (o[lang] || o.en)) || '';
const f1 = v => fmtNum(+(+v).toFixed(1));
const sv = s => (s ? dl('stateValues', s, s) : '-');   // the name of a state value comes from the data

export function initPoolDrain(svc, data) {
  const D = data && data.poolDrain, pool = app.pool; if (!D || !pool) return null;
  const ID = { valve: D.valves.drain, tankValve: D.valves.tankOutlet, diverter: D.valves.diverter, pump: D.pump.node, tank: D.tank.node, circ: (D.pool && 'pool-pump') || 'pool-pump', hatch: 'cellar-hatch', socket: 'cellar-socket' };
  const KEY = new Set((D.tool && D.tool.operates) || [ID.valve, ID.tankValve]);
  const CAP = D.tank.usableVolumeM3, H0 = D.pump.shutOffHeadM, K = D.pump.curveK, TRIP_H = (D.pump.dryRunTripS || 10) / 3600, EMPTY = D.pool.emptyBelowM3 || 0.05, AIR_CM = D.pool.skimmerAirBelowCm ?? -12;
  const R = D.routes, TANK_BASE = D.tank.baseZ, TANK_AREA = CAP / D.tank.overflowHeightM, WZ = D.pool.waterZ;
  const th = id => svc.thingFor(id), st = id => { try { return app.getState(id); } catch { return null; } };
  const S = { tankM3: 0, flow: 0, route: null, dryH: 0, sewerM3: 0, backM3: 0, msg: null, last: null, goal: 'drain' };
  let busy = false;
  const setState = (id, s) => { busy = true; try { app.setState(id, s, { key: true, model: true }); } catch (e) { console.warn('[building] pool drain', e.message); } finally { busy = false; } };
  const say = (text, level = 'info') => { S.msg = text; try { if (app.log) app.log(level, 'pool', text + ' (' + t('simulated') + ')'); if (app.notify) app.notify(text, { ms: 4500 }); } catch { /* no log */ } };
  const wrong = id => tri(((D.wrongOrder || []).find(w => w.id === id) || {}).text);
  const flowOf = (hs, r) => Math.sqrt(Math.max(0, H0 - hs) / (K + r));
  const power = () => { const s = th(ID.socket); return !s || !!s.live; };
  const poolVol = () => (pool.raw && pool.raw() ? pool.volume() : D.pool.volumeM3), poolLevel = () => { const s = pool.raw && pool.raw(); return s ? s.level : 0; };
  const poolZ = () => WZ + poolLevel() / 100, tankZ = () => TANK_BASE + S.tankM3 / TANK_AREA;

  // ---------- one step of the model: dtH hours of the page clock ----------
  function step(dtH) {
    let left = dtH; S.flow = 0; S.route = null;
    while (left > 1e-9) {
      const d = Math.min(left, 1 / 120); left -= d;   // half a minute at most: the flow follows the level
      if (st(ID.pump) !== 'on') { S.dryH = 0; break; }
      if (!power()) { S.flow = 0; S.route = 'no-power'; break; }
      const dv = st(ID.valve) === 'open', tv = st(ID.tankValve) === 'open', div = st(ID.diverter), src = dv ? 'pool' : tv ? 'tank' : null;
      let dry = false, q = 0;
      if (!src) dry = true;
      else if (src === 'pool') {
        const v = poolVol();
        if (v <= EMPTY + 1e-6) dry = true;
        else if (div === 'tank') {
          if (S.tankM3 >= CAP - 1e-6) { setState(ID.pump, 'off'); say(wrong('tank-full') || t('The buffer tank is full: the float switch stopped the pump.')); break; }
          q = flowOf(R.tank.dischargeZ - poolZ(), R.tank.frictionR); const dV = Math.min(q * d, v - EMPTY, CAP - S.tankM3); move(-dV); S.tankM3 += dV; S.route = 'tank';
        } else if (div === 'sewer') { q = flowOf(R.sewer.dischargeZ - poolZ(), R.sewer.frictionR); const dV = Math.min(q * d, v - EMPTY); move(-dV); S.sewerM3 += dV; S.route = 'sewer'; }
        else { q = flowOf(0, R.tank.frictionR); S.route = 'loop'; if (S.msg !== wrong('loop')) say(wrong('loop') || t('The water goes round in a loop.'), 'warn'); }
        if (tv && !dry && S.msg !== wrong('both-valves-open')) say(wrong('both-valves-open') || t('Both suction valves are open: close one of them.'), 'warn');
      } else {
        if (S.tankM3 <= 1e-6) dry = true;
        else if (div === 'pool') {
          if (poolLevel() >= 0) { setState(ID.pump, 'off'); say(t('The pool is full: the drain pump is stopped.')); break; }
          q = flowOf(Math.max(poolZ(), WZ - D.pool.depthDeepM) - tankZ(), R.refill.frictionR); const dV = Math.min(q * d, S.tankM3); S.tankM3 -= dV; S.backM3 += dV; move(dV); S.route = 'refill';
        } else if (div === 'sewer') { q = flowOf(R.sewer.dischargeZ - tankZ(), R.sewer.frictionR); const dV = Math.min(q * d, S.tankM3); S.tankM3 -= dV; S.sewerM3 += dV; S.route = 'tank-to-sewer'; }
        else { q = flowOf(0, R.tank.frictionR); S.route = 'loop'; }
      }
      if (dry) {
        S.dryH += d; S.flow = 0; S.route = 'dry';
        if (S.dryH >= TRIP_H - 1e-9) { setState(ID.pump, 'tripped'); S.dryH = 0; say(!src ? (wrong('pump-on-valves-closed') || t('The pump has no water: the dry-run protection tripped.')) : src === 'pool' ? t('The pool is empty: the dry-run protection stopped the drain pump. Switch it off to reset it.') : t('The buffer tank is empty: the dry-run protection stopped the drain pump. Switch it off to reset it.'), 'warn'); break; }
      } else { S.dryH = 0; S.flow = q; }
    }
    if (st(ID.pump) !== 'on') S.flow = 0;
    publish();
  }
  // water out of the pool or back into it; the circulation pump must not draw air
  function move(dM3) {
    if (Math.abs(dM3) < 1e-9) return;
    pool.shiftVolume(dM3);
    if (dM3 < 0 && poolLevel() < AIR_CM && st(ID.circ) && st(ID.circ) !== 'off') { try { pool.set({ pump: 'off' }); } catch { setState(ID.circ, 'off'); } say(wrong('circulation-pump-on') || t('The circulation pump was still on: it is stopped, the skimmers would draw air.'), 'warn'); }
  }
  // ---------- the clock ----------
  const clockNow = () => { const g = app.sun && app.sun.get ? app.sun.get() : null; return g ? { date: g.date, h: g.time } : null; };
  const dayNo = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;
  function onTime() {
    const c = clockNow(); if (!c) return;
    const prev = S.last; S.last = c; if (!prev) return;
    const dt = (dayNo(c.date) - dayNo(prev.date)) * 24 + (c.h - prev.h);
    if (dt > 1e-7 && dt <= 12) step(dt);   // a jump (another date, back in time) moves no water
  }
  let driveOff = null;
  let autoClock = true;   // api.autoClock(false): the pump does not move the clock (the user runs it)
  function driveClock() {   // the pump runs and the clock stands: the clock is moved on, two model minutes per second (the tank fills in about four seconds, the pool empties in under two minutes)
    if (driveOff || !autoClock || !app.sun || !app.sun.set || !app.addTicker) return;
    driveOff = app.addTicker(dt => {
      if (st(ID.pump) !== 'on' || !autoClock) { driveOff = null; return false; }
      if (app.sun.isPlaying && app.sun.isPlaying()) return;
      const c = clockNow(); if (!c || c.h >= 23.98) return;
      app.sun.set({ date: c.date, time: Math.min(23.99, c.h + Math.max(0.02, Math.min(0.2, dt)) * 2 / 60) });
    }, { fps: 12 });
  }
  // ---------- the things follow the states and the model ----------
  function pose() {
    const rot = (id, part, axis, a) => { const x = th(id), m = x && x.dyn && x.dyn[part]; if (m && Math.abs(m.rotation[axis] - a) > 1e-4) { m.rotation[axis] = a; poseDyn(m); app.requestRender(); } };
    for (const id of [ID.valve, ID.tankValve]) { const a = st(id) === 'open' ? SPINDLE_OPEN : 0; rot(id, 'spindle', 'z', a); rot(id, 'pointer', 'z', a); }
    rot(ID.diverter, 'lever', 'x', DIVERTER_ANGLE[st(ID.diverter)] ?? 0);
    const tk = th(ID.tank), lv = tk && tk.dyn && tk.dyn.level; if (lv) { const k = Math.max(0.001, cl(S.tankM3 / CAP, 0, 1) * (lv.userData.span || 1.4)); if (Math.abs(lv.scale.z - k) > 1e-3) { lv.scale.z = k; poseDyn(lv); app.requestRender(); } }
    const pm = th(ID.pump), tr = pm && pm.dyn && pm.dyn.trip; if (tr) { const k = st(ID.pump) === 'tripped' ? 1 : 0.001; if (Math.abs(tr.scale.x - k) > 1e-4) { tr.scale.setScalar(k); poseDyn(tr); app.requestRender(); } }
  }
  function provide() {
    const sv = app.statevars; if (!sv || !sv.provide) return;
    try { sv.provide('drain-tank-level', id => (id === ID.tank ? Math.round(S.tankM3 * 1000) : 0)); sv.provide('drain-flow', id => (id === ID.pump ? +S.flow.toFixed(2) : 0)); } catch { /* older data */ }
  }
  let lastKey = '';
  function publish() {
    pose();
    const k = [S.tankM3.toFixed(4), S.flow.toFixed(2), S.route, st(ID.pump), st(ID.valve), st(ID.tankValve), st(ID.diverter), poolLevel().toFixed(2)].join('|');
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
      else if (e.state === 'on') { S.dryH = 0; S.msg = null; if (!power()) say(t('The drain pump has no power: its socket is not live.'), 'warn'); driveClock(); }
      else if (e.state === 'off') { S.dryH = 0; }
    }
    if (e.id === ID.valve && e.state === 'open' && st(ID.pump) !== 'on') S.msg = wrong('valve-open-pump-off') || null;
    if ([ID.pump, ID.valve, ID.tankValve, ID.diverter, ID.circ, ID.hatch].includes(e.id)) { try { pool.sync && pool.sync(); } catch { /* no weather */ } publish(); app.emit('pooldrain', { state: state() }); }
  });
  for (const id of Object.values(ID)) { const s = st(id); if (s) prevState.set(id, s); }
  // the valve key: in first person the bare hand does not turn the two shut-off valves (walk.js toggles a thing with states through app.toggleState)
  const holdsKey = () => { try { const s = app.tools && app.tools.selected && app.tools.selected(); return !!s && (s.id === 'valve-key' || s === 'valve-key'); } catch { return false; } };
  const inCellar = () => { try { const w = app.walk && typeof app.walk.info === 'function' ? app.walk.info() : null; return !!(w && w.active && w.storey === -1); } catch { return false; } };
  const inWalk = () => { try { return !!(app.walk && typeof app.walk.info === 'function' && app.walk.info().active); } catch { return false; } };
  const toggle0 = app.toggleState;
  app.toggleState = function (id, ...rest) {
    if (KEY.has(id) && inWalk() && !holdsKey()) { say(wrong('valve-by-hand') || t('This valve has a square spindle: it turns only with the valve key.'), 'warn'); return st(id); }
    return toggle0.call(this, id, ...rest);
  };
  function useKey(id) {
    if (!KEY.has(id)) throw new Error(t('The valve key fits only the two shut-off valves of the pool draining plant.'));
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
      app.tools.register({ id: 'valve-key', page: 2, labels: L, icon: '<path d="M5 5h14M12 5v11M9.5 16h5v4h-5z"/>', model: keyModel, aim: true, desc: () => t('Turns the square spindles of the two shut-off valves of the pool draining plant: aim at the valve and click'), sample, screen: () => null,
        use: r => { if (!r.target) return { partial: true, note: r.lines[0] }; const o = useKey(r.target.id); return { value: o.state === 'open' ? 1 : 0, unit: '', text: r.target.name + ': ' + sv(o.state) }; } });
    } catch (e) { console.warn('[building] the valve key', e.message); }
  }
  registerTool();
  if (!toolDone && app.loadWalk) { const lw = app.loadWalk; app.loadWalk = (...a) => lw(...a).then(r => { registerTool(); return r; }); }
  app.on('tool', registerTool); app.on('walk', registerTool);
  // the water gauge (tool-samples.js) on a thing of the plant
  function gauge(id) {
    const ids = new Set(D.nodes || []), runs = new Set(D.runs || []); if (!ids.has(id) && !runs.has(id) && id !== 'cellar-sump') return null;
    if (id === ID.tank) return { value: Math.round(S.tankM3 * 1000), unit: 'l', big: fmtNum(Math.round(S.tankM3 * 1000)), lines: [t('of {cap} l usable', { cap: fmtNum(Math.round(CAP * 1000)) }), t('simulated')] };
    const on = { tank: ['pipe-drain-suction', 'pipe-drain-tee-valve', 'pipe-drain-valve-pump', 'pipe-drain-pump-diverter', 'pipe-drain-to-tank', 'drain-tee', ID.valve, ID.pump, ID.diverter, 'drain-refill-tee'],
      sewer: ['pipe-drain-suction', 'pipe-drain-tee-valve', 'pipe-drain-valve-pump', 'pipe-drain-pump-diverter', 'pipe-drain-to-sewer', 'drain-tee', 'drain-sewer-tee', ID.valve, ID.pump, ID.diverter, 'drain-refill-tee'],
      refill: ['pipe-drain-tank-outlet', 'pipe-drain-tank-valve-pump', 'pipe-drain-pump-diverter', 'pipe-drain-refill', 'pipe-drain-suction', 'drain-tee', 'drain-refill-tee', ID.tankValve, ID.pump, ID.diverter],
      'tank-to-sewer': ['pipe-drain-tank-outlet', 'pipe-drain-tank-valve-pump', 'pipe-drain-pump-diverter', 'pipe-drain-to-sewer', 'drain-sewer-tee', ID.tankValve, ID.pump, ID.diverter],
      loop: ['pipe-drain-tee-valve', 'pipe-drain-valve-pump', 'pipe-drain-pump-diverter', 'pipe-drain-refill', ID.valve, ID.pump, ID.diverter, 'drain-refill-tee'] }[S.route] || [];
    const q = on.includes(id) ? S.flow : 0, s = st(id);
    return { value: +q.toFixed(2), unit: 'm³/h', big: f1(q), lines: [s ? sv(s) : (q > 0 ? t('flow') : t('no flow')), t('simulated')] };
  }
  // ---------- the procedure: which step is next ----------
  function steps(goal = S.goal) {
    const s = { circ: st(ID.circ), hatch: st(ID.hatch), valve: st(ID.valve), tv: st(ID.tankValve), div: st(ID.diverter), pump: st(ID.pump) }, v = poolVol(), empty = v <= EMPTY + 1e-6, full = S.tankM3 >= CAP - 1e-6;
    const P = (D.procedure && D.procedure[goal]) || [], text = n => tri((P.find(x => x.step === n) || {}).text), out = [];
    const add = (n, done, o = {}) => out.push({ step: n, text: o.text || text(n), done: !!done, thing: (P.find(x => x.step === n) || {}).thing || null, tool: (P.find(x => x.step === n) || {}).tool || null, ...o });
    if (goal === 'refill') {
      const tankEmpty = S.tankM3 <= 1e-6;
      add(1, s.valve === 'closed'); add(2, s.tv === 'open' || tankEmpty); add(3, s.div === 'pool' || tankEmpty); add(4, s.pump === 'on' || tankEmpty, s.pump === 'tripped' && !tankEmpty ? { text: t('The dry-run protection has tripped: switch the drain pump off first to reset it.') } : {});
      add(5, tankEmpty && s.pump === 'off'); add(6, tankEmpty && s.tv === 'closed'); add(7, tankEmpty && s.tv === 'closed' && (s.circ !== 'off' || poolLevel() < AIR_CM), poolLevel() < AIR_CM ? { note: t('The water is still below the skimmers: the auto-fill tops the pool up from the mains.') } : {});
      return out;
    }
    const want = full ? 'sewer' : 'tank';
    add(1, s.circ === 'off' || empty); add(2, s.hatch === 'open' || empty || !s.hatch || inCellar());
    add(3, (s.div === want && !full) || empty || (full && s.div === 'sewer'), { text: full ? text(6) : text(3) });
    add(4, s.valve === 'open' || empty);
    add(5, s.pump === 'on' || empty, s.pump === 'tripped' && !empty ? { text: t('The dry-run protection has tripped: switch the drain pump off first to reset it.') } : {});
    add(7, empty && s.pump === 'off'); add(8, empty && s.valve === 'closed');
    return out;
  }
  function hint(goal = S.goal) {
    const list = steps(goal), next = list.find(x => !x.done);
    if (!next) return { goal, done: true, text: goal === 'refill' ? t('Done: the tank water is back in the pool.') : t('Done: the pool is empty and the plant is closed.') };
    const running = st(ID.pump) === 'on' && S.flow > 0;
    if (running && list.filter(x => !x.done).every(x => x.step >= 5)) return { goal, done: false, step: next.step, waiting: true, text: t('The pump is running: {flow} m³/h. Wait, or let the clock run.', { flow: f1(S.flow) }), next: next.text };
    return { goal, done: false, step: next.step, text: next.text, thing: next.thing, tool: next.tool, note: next.note || null };
  }
  function state() {
    const v = poolVol();
    return { simulated: true, designed: true, goal: S.goal, pool: { volumeM3: +v.toFixed(3), fullM3: D.pool.volumeM3, levelCm: +poolLevel().toFixed(2), empty: v <= EMPTY + 1e-6 }, tank: { volumeM3: +S.tankM3.toFixed(4), litres: Math.round(S.tankM3 * 1000), usableM3: CAP, full: S.tankM3 >= CAP - 1e-6, share: +(S.tankM3 / CAP).toFixed(4) },
      valve: st(ID.valve), tankValve: st(ID.tankValve), diverter: st(ID.diverter), pump: st(ID.pump), circulationPump: st(ID.circ), hatch: st(ID.hatch), power: power(), flowM3h: +S.flow.toFixed(2), route: S.route, toSewerM3: +S.sewerM3.toFixed(3), backToPoolM3: +S.backM3.toFixed(3),
      autoFillLocked: fillLock(), message: S.msg, hint: hint() };
  }
  const fillLock = () => st(ID.valve) === 'open' || st(ID.pump) === 'on';
  // run the model for some minutes of the page clock (the clock is moved): for the tools and the checks
  function run(minutes = 10) {
    const c = clockNow(); if (!c) throw new Error('The page clock is not there yet.');
    let m = Math.max(0, +minutes || 0);
    while (m > 1e-6) { const now = clockNow(), d = Math.min(m, 30, Math.max(0, (23.99 - now.h) * 60)); if (d <= 1e-6) break; app.sun.set({ date: now.date, time: now.h + d / 60 }); if (S.last && Math.abs(S.last.h - (now.h + d / 60)) > 1e-6) onTime(); m -= d; }
    return state();
  }
  function reset() { S.tankM3 = 0; S.flow = 0; S.route = null; S.dryH = 0; S.sewerM3 = 0; S.backM3 = 0; S.msg = null; S.goal = 'drain'; publish(); app.emit('pooldrain', { state: state() }); }
  // ---------- the rows of the Pool section (pool-ui.js draws them) ----------
  function sectionHtml() {
    const s = state(), h = s.hint, row = (a, b) => `<div class="row"><span>${esc(a)}</span>${b}</div>`;
    const chip = v => `<b>${esc(sv(v))}</b>`;
    return `<div class="pool-drain" id="poolDrain"><p class="note"><b>${esc(t('Emptying the pool'))}</b>: ${esc(t('a designed plant in the cellar, simulated with typical values. It is a procedure of several steps with the hand and the valve key, not a button.'))}</p>
      ${row(t('Water in the pool'), `<b>${f1(s.pool.volumeM3)} m³</b> / ${f1(s.pool.fullM3)} m³${s.pool.empty ? ' <span class="chip">' + esc(t('empty')) + '</span>' : ''}`)}
      ${row(t('Buffer tank'), `<b>${fmtNum(s.tank.litres)} l</b> / ${fmtNum(Math.round(s.tank.usableM3 * 1000))} l${s.tank.full ? ' <span class="chip">' + esc(t('full')) + '</span>' : ''}`)}
      ${row(t('Drain valve'), chip(s.valve))}${row(t('Tank outlet valve'), chip(s.tankValve))}${row(t('Diverter'), chip(s.diverter))}
      ${row(t('Drain pump'), chip(s.pump) + (s.flowM3h > 0 ? ` · ${f1(s.flowM3h)} m³/h` : '') + (s.pump === 'tripped' ? ' <span class="chip bad">' + esc(t('dry-run protection')) + '</span>' : ''))}
      ${row(t('To the sewer'), `<b>${f1(s.toSewerM3)} m³</b>`)}
      ${row(t('Procedure'), `<select id="poolDrainGoal" aria-label="${esc(t('Procedure'))}"><option value="drain"${s.goal === 'drain' ? ' selected' : ''}>${esc(t('empty the pool'))}</option><option value="refill"${s.goal === 'refill' ? ' selected' : ''}>${esc(t('refill from the tank'))}</option></select>`)}
      <p class="note" id="poolDrainHint"><b>${esc(h.done ? t('Done') : t('Next step'))}</b>: ${esc(h.text)}${h.note ? ' ' + esc(h.note) : ''}${h.thing ? ' <button class="btn sm" type="button" id="poolDrainShow" data-id="' + esc(h.thing) + '">' + esc(t('Show')) + '</button>' : ''}</p>
      ${s.message ? `<p class="note" id="poolDrainMsg">${esc(s.message)}</p>` : ''}</div>`;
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
  if (app.registerReset) app.registerReset('simulation', () => { const ch = S.tankM3 > 0 || S.sewerM3 > 0 || S.backM3 > 0; reset(); return ch ? 'pool draining' : false; }, 'pool draining', () => ({ tankM3: S.tankM3, sewerM3: S.sewerM3 }));
  if (app.modelStates) app.modelStates.push(id => id === ID.pump && st(ID.pump) === 'tripped');
  app.on('time', onTime); app.on('ready', () => { provide(); pose(); }); app.on('svclive', publish);
  const api = { data: D, ids: ID, state, hint, steps, goal: g => { if (g === 'drain' || g === 'refill') { S.goal = g; app.emit('pooldrain', { state: state() }); } return S.goal; }, gauge, fillLock, useKey, needsKey: id => KEY.has(id), sectionHtml, bindSection, run, reset, step,
    params: () => ({ shutOffHeadM: H0, curveK: K, usableTankM3: CAP, routes: JSON.parse(JSON.stringify(R)), emptyBelowM3: EMPTY, skimmerAirBelowCm: AIR_CM, dryRunTripS: D.pump.dryRunTripS }), flowAt: (route, levelCm) => flowOf(R[route].dischargeZ - (WZ + levelCm / 100), R[route].frictionR),
    autoClock: v => { if (v != null) { autoClock = !!v; if (autoClock && st(ID.pump) === 'on') driveClock(); } return autoClock; },
    setTank: m3 => { S.tankM3 = cl(+m3 || 0, 0, CAP); publish(); return S.tankM3; }, toolRegistered: () => toolDone };
  app.poolDrain = api;
  provide(); S.last = clockNow(); pose();
  return api;
}
