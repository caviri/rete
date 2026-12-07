// The house water reservoir (data 2026-12-07, `reservoir`): DESIGNED, SIMULATED here with the data's typical values. Nothing here is measured.
// The set sits in the cellar between the water meter and the main valve of the house: isolating valve, float valve, a 1000 l tank, suction valve, booster pump, check valve, a 24 l
// pressure vessel with its pressure switch, isolating valve; a bypass valve in the hall (closed at rest) takes the set out of service without cutting the house's water.
// What the page does with it:
//   supply     valve-main has two feeders and is live when ONE path is live (rule-water-set-or-bypass, supply-any-of: systems.js treats it like gas-changeover). A closed valve blocks.
//              With the mains cut the tank keeps the house alive while it holds water: systems.js asks app.reservoir.holds(id) (true for the tank, level > 0, or while the pump runs dry
//              for the 10 s before it trips).
//   level      res-level (l) rises through the float valve (typical 1.5 m3/h) while res-isolate-in is open and the mains are live, up to 1000 l; it falls by the house's demand while the
//              set feeds the house and nothing refills it: 500 l per day on average (the data's figure), the data's peak of 3 m3/h while a tap is open. The page clock drives it.
//   pump       the pressure switch starts it while a tap is open (the data's cut-in 2.5 bar, cut-out 4.0 bar) and stops it again: its state is the model's (off | on | tripped). A person can
//              switch it off (it stays off while a tap runs, the vessel runs down) or on (the switch stops it at the next clock step when nothing draws). Level 0 with the mains cut: the
//              pump starts dry and the dry-run protection trips it after 10 s of page clock; switching it off resets it. Then the tank is dead and the house has no water.
//   pressure   res-pressure (bar): the vessel's cut-out pressure at rest, the middle of the band while the pump runs, 0 when nothing feeds the vessel (simulated, a gauge reading).
// Time: the page clock (app.sun). The Services panel has buttons that move it on; app.reservoir.run(minutes) does too (for the tools and the checks).
// app.reservoir = { state(), gauge(id), holds(id), suspend(on), suspended(), step(hours), run(minutes), advance(hours), reset(), setLevel(l), hint(name), steps(name), demand(), params(), webmcpTools() }; event 'reservoir'.
import { app } from './app.js';
import { t, lang, fmtNum, dl } from './i18n.js';
import { esc } from './shared.js';
import { poseDyn } from './fixtures-things.js';
import { registerActions } from './thing-actions.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const tri = o => (o && (o[lang] || o.en)) || '';
const f1 = v => fmtNum(+(+v).toFixed(1));
const f2 = v => fmtNum(+(+v).toFixed(2));
const sv = s => (s ? dl('stateValues', s, s) : '-');

export function initReservoir(svc, data) {
  const D = data && data.reservoir; if (!D) return null;
  const IDS = new Set([...(D.nodes || []), ...(D.runs || [])]);
  const ID = { tank: D.tank.node, pump: D.pump.node, vessel: D.vessel.node, sw: D.pressureSwitch.node, float: D.floatValve.node, inlet: D.valves.isolateIn, outlet: D.valves.isolateOut, suction: D.valves.suction, bypass: D.valves.bypass, cock: D.valves.drainCock,
    socket: D.pump.socket, main: (D.rules.find(r => r.kind === 'supply-any-of') || {}).node || 'valve-main', check: 'res-check' };
  const CAP = D.sizing.usableVolumeL, SPAN = D.sizing.usableHeightM, FLOOR = D.tank.insideFloorZ;
  const AVG_LH = D.mainsCut.demandLPerDay / 24, PEAK_LH = D.mainsCut.peakM3h * 1000, INFLOW_LH = D.floatValve.inflowM3h * 1000, RATED = D.pump.ratedFlowM3h;
  const CUT_IN = D.pressureSwitch.cutInBar, CUT_OUT = D.pressureSwitch.cutOutBar, TRIP_H = (D.pump.dryRunTripS || 10) / 3600;
  const th = id => svc.thingFor(id), st = id => { try { return app.getState(id); } catch { return null; } }, live = id => { try { return svc.isLive(id); } catch { return false; } };
  const S = { level: CAP, flow: 0, pressure: CUT_OUT, dryRunning: false, dryH: 0, manualOff: false, susp: false, msg: null, last: null, procedure: 'service', cut: false };
  let busy = false, lastKey = '';
  const seen = new Map();   // the state each thing had when the model last looked: a different one now is a person's change
  const setModel = (id, s) => { if (st(id) === s) return; busy = true; try { app.setState(id, s); seen.set(id, s); } catch (e) { console.warn('[building] reservoir', e.message); } finally { busy = false; } };
  const say = (text, level = 'info') => { S.msg = text; try { if (app.log) app.log(level, 'reservoir', text + ' (' + t('simulated') + ')'); if (app.notify) app.notify(text, { ms: 4500 }); } catch { /* no log */ } };

  // ---------- the situation now ----------
  const mains = () => live(ID.float);                                   // the mains reach the float valve: curb valve, meter and the set's inlet valve are open and live
  const power = () => live(ID.socket);
  const inService = () => st(ID.bypass) !== 'open' && (live(ID.outlet) || S.dryRunning);   // the set feeds the house: its outlet is live and the bypass rests closed
  const tapsOpen = () => { try { return svc.tapList().some(x => x.open && x.live); } catch { return false; } };
  const demandLh = () => (tapsOpen() ? PEAK_LH : AVG_LH);                // the data's peak while a tap runs, else the average of the house
  const holds = id => !S.susp && id === ID.tank && (S.level > 0.001 || S.dryRunning);

  // ---------- one step of the model: dtH hours of the page clock ----------
  function step(dtH) {
    if (!(dtH > 0)) return;
    const wasHolding = holds(ID.tank), m = mains(), open = st(ID.inlet) === 'open', inflow = m && open ? INFLOW_LH : 0, serving = inService(), out = serving ? demandLh() : 0;
    let rate = inflow - out; if (S.level >= CAP && rate > 0) rate = 0;   // full: the float valve closes (it only passes what the house takes)
    let lv = S.level + rate * dtH, dry = 0;
    if (lv > CAP) lv = CAP;
    if (lv <= 0) { lv = 0; if (rate < 0 && inflow === 0) { const tEmpty = S.level > 0 ? S.level / -rate : 0; dry = Math.max(dtH - tEmpty, 1e-9); } }   // the tank ran dry in this step (a hair of dry time at least: the pump starts and runs for the 10 s of its protection)
    S.level = lv;
    if (dry > 0 && st(ID.pump) !== 'tripped') {   // the tank is empty and the house still draws: the switch calls the pump, which runs dry
      S.dryRunning = true; S.dryH += dry; setModel(ID.pump, 'on');
      if (S.dryH >= TRIP_H - 1e-9) { setModel(ID.pump, 'tripped'); S.dryRunning = false; S.dryH = 0; say(t('The tank is empty: the dry-run protection tripped the booster pump. The house has no water. Switch the pump off to reset it.'), 'warn'); }
    } else if (S.level > 0 || inflow > 0) { S.dryRunning = false; S.dryH = 0; }
    settle(true);
    if (wasHolding !== holds(ID.tank)) svc.recompute();
    publish();
  }
  // the states the model decides, and the readings: after a step, a change of state or of supply
  function settle(fromTime) {
    const m = mains(), open = st(ID.inlet) === 'open';
    if (m !== !S.cut) { const was = !S.cut; S.cut = !m; if (was && !m && S.level > 0 && st(ID.bypass) !== 'open') { const h = S.level / AVG_LH; say(t('The mains are cut: the house keeps its water from the reservoir. {l} l last about {h} h at the average use, about {m} min at the peak.', { l: fmtNum(Math.round(S.level)), h: fmtNum(Math.round(h)), m: fmtNum(Math.round(S.level / PEAK_LH * 60)) })); } else if (!was && m && S.level < CAP) say(t('The mains are back: the float valve fills the reservoir again.')); }
    const wantFloat = m && open && S.level < CAP ? 'open' : 'closed';   // automatic: written when the clock moves or when the supply changes; a person's poke of it (the state tests do) stands until then
    if (fromTime || wantFloat !== S.floatWant) { S.floatWant = wantFloat; setModel(ID.float, wantFloat); }
    if (!tapsOpen() && !S.dryRunning) S.manualOff = false;
    const tripped = st(ID.pump) === 'tripped';
    if (!tripped) {
      const wants = inService() && power() && !S.manualOff && (S.dryRunning || (tapsOpen() && S.level > 0));
      if (wants) setModel(ID.pump, 'on'); else if (st(ID.pump) === 'on' && (fromTime || !power())) { setModel(ID.pump, 'off'); }
    }
    const run = st(ID.pump) === 'on' && !S.dryRunning && live(ID.pump);
    S.flow = run ? Math.min(RATED, demandLh() / 1000) : 0;
    const fed = live(ID.vessel) && st(ID.pump) !== 'tripped' && !(S.level <= 0 && !S.dryRunning && !mains());
    S.pressure = !fed ? 0 : run ? +((CUT_IN + CUT_OUT) / 2).toFixed(2) : (S.manualOff && tapsOpen() ? 0 : CUT_OUT);
  }

  // ---------- the clock ----------
  const clockNow = () => { const g = app.sun && app.sun.get ? app.sun.get() : null; return g ? { date: g.date, h: g.time } : null; };
  const dayNo = d => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;
  function onTime() {
    const c = clockNow(); if (!c) return;
    const prev = S.last; S.last = c; if (!prev) return;
    const dt = (dayNo(c.date) - dayNo(prev.date)) * 24 + (c.h - prev.h);
    if (dt > 1e-7 && dt <= 72) step(dt);   // a jump (another date, back in time) moves no water; up to three days at once
  }
  // move the page clock on by some hours (across midnight); the 'time' event does the rest
  function advance(hours) {
    const c = clockNow(); if (!c || !app.sun || !app.sun.set) throw new Error('The page clock is not there yet.');
    const ms = Date.UTC(+c.date.slice(0, 4), +c.date.slice(5, 7) - 1, +c.date.slice(8, 10)) + (c.h + Math.max(0, +hours || 0)) * 3600000, d = new Date(ms);
    const date = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
    app.sun.set({ date, time: d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600 });
    onTime();   // the 'time' event may already have run it (then nothing is left to move); a clock that does not announce itself still moves the water
    return state();
  }
  const run = (minutes = 10) => advance(Math.max(0, +minutes || 0) / 60);

  // ---------- the things follow the states and the model ----------
  function pose() {
    const tk = th(ID.tank), lv = tk && tk.dyn && tk.dyn.level;
    if (lv) { const k = Math.max(0.001, cl(S.level / CAP, 0, 1) * (lv.userData.span || SPAN)); if (Math.abs(lv.scale.z - k) > 1e-4) { lv.scale.z = k; poseDyn(lv); app.requestRender(); } }
    const fv = th(ID.float), ball = fv && fv.dyn && fv.dyn.ball, rod = fv && fv.dyn && fv.dyn.rod;
    if (ball && rod) {
      const surf = FLOOR + SPAN * cl(S.level / CAP, 0, 1), bz = Math.max(FLOOR + 0.07, surf - 0.05) - fv.d.p[2], top = rod.userData.top - fv.d.p[2];
      if (Math.abs(ball.position.z - bz) > 1e-4) { ball.position.z = bz; rod.position.z = bz; rod.scale.z = Math.max(0.01, top - bz); poseDyn(ball); poseDyn(rod); app.requestRender(); }
    }
    const pm = th(ID.pump), tr = pm && pm.dyn && pm.dyn.trip; if (tr) { const k = st(ID.pump) === 'tripped' ? 1 : 0.001; if (Math.abs(tr.scale.x - k) > 1e-4) { tr.scale.setScalar(k); poseDyn(tr); app.requestRender(); } }
    hum(st(ID.pump) === 'on' && live(ID.pump));
  }
  // the pump hums while it runs: a low tone, quieter outside the cellar; only after the person has used the page (browsers refuse sound before), never an error
  let audio = null, gain = null;
  function hum(on) {
    try {
      if (!on) { if (gain) gain.gain.setTargetAtTime(0, audio.currentTime, 0.15); return; }
      if (!audio) {
        const AC = window.AudioContext || window.webkitAudioContext; if (!AC || !(navigator.userActivation && navigator.userActivation.hasBeenActive)) return;
        audio = new AC(); gain = audio.createGain(); gain.gain.value = 0; gain.connect(audio.destination);
        for (const [f, g] of [[98, 1], [196, 0.45], [294, 0.15]]) { const o = audio.createOscillator(), og = audio.createGain(); o.type = 'sine'; o.frequency.value = f; og.gain.value = g; o.connect(og); og.connect(gain); o.start(); }
      }
      if (audio.state === 'suspended') audio.resume().catch(() => {});
      const w = app.walk && typeof app.walk.info === 'function' ? app.walk.info() : null, near = !!(w && w.active && w.storey === -1);
      gain.gain.setTargetAtTime(near ? 0.03 : 0.006, audio.currentTime, 0.2);
    } catch { /* no sound */ }
  }
  function provide() {
    const v = app.statevars; if (!v || !v.provide) return;
    try { v.provide('res-level', id => (id === ID.tank ? Math.round(S.level) : 0)); v.provide('res-flow', id => (id === ID.pump ? +S.flow.toFixed(2) : 0)); v.provide('res-pressure', id => (id === ID.sw ? +S.pressure.toFixed(2) : 0)); } catch { /* older data */ }
  }
  function publish() {
    pose();
    const k = [S.level.toFixed(1), S.flow.toFixed(2), S.pressure, st(ID.pump), st(ID.float), st(ID.inlet), st(ID.outlet), st(ID.bypass), S.cut, S.msg].join('|');
    if (k !== lastKey) { lastKey = k; app.emit('reservoir', { state: state() }); app.requestRender && app.requestRender(); render(); }
  }

  // ---------- states: a person's change ----------
  // A person's change of the pump. systems.js recomputes (and emits svclive) BEFORE the state event, so both entry points call this and the first one to see the change handles it.
  function sync() {
    if (busy) return;
    const e = { id: ID.pump, state: st(ID.pump) }, was = seen.get(ID.pump); seen.set(ID.pump, e.state);
    if (was === undefined || was === e.state) return;
    {
      if (e.state === 'tripped' && was !== 'tripped') { setModel(ID.pump, 'off'); S.manualOff = inService() && tapsOpen(); }   // only the dry-run protection trips the pump: a person who steps the switch past `on` switches it off
      else if (e.state === 'on' && was === 'tripped') { setModel(ID.pump, 'tripped'); say(t('The dry-run protection has tripped: switch the booster pump off first to reset it.'), 'warn'); }
      else if (e.state === 'on') { S.manualOff = false; S.msg = null; if (!power()) say(t('The booster pump has no power: its socket is not live.'), 'warn'); }
      else if (e.state === 'off') { if (was === 'tripped') { S.dryRunning = false; S.dryH = 0; S.msg = null; } else if (was === 'on' && tapsOpen() && inService()) S.manualOff = true; }
    }
  }
  app.on('state', e => { if (!e || busy || !IDS.has(e.id)) return; sync(); settle(false); publish(); });   // the float valve is automatic: a person's change of it is put right by settle()
  for (const id of IDS) { const s = st(id); if (s) seen.set(id, s); }
  app.on('svclive', () => { if (busy || S.susp) return; sync(); settle(false); publish(); });
  app.on('time', onTime);
  app.on('ready', () => { provide(); pose(); });

  // ---------- the water gauge (tool-samples.js, placed-tools.js): level, flow, pressure ----------
  const SET_PATH = new Set(['res-suction-valve', ID.pump, ID.check, ID.vessel, ID.outlet, 'pipe-res-suction-1', 'pipe-res-suction-2', 'pipe-res-pump-check', 'pipe-res-check-vessel', 'pipe-res-vessel-out', 'pipe-res-return']);
  const FILL_PATH = new Set(['pipe-res-supply', 'pipe-res-float', ID.inlet, ID.float]);
  const BYPASS_PATH = new Set([ID.bypass, 'pipe-c-meter-main', 'pipe-c-bypass-out']);
  function gauge(id) {
    if (!IDS.has(id)) return null;
    const tag = t('simulated');
    if (id === ID.tank) return { value: Math.round(S.level), unit: 'l', big: fmtNum(Math.round(S.level)), lines: [t('of {cap} l usable', { cap: fmtNum(CAP) }), tag] };
    if (id === ID.sw || id === ID.vessel) return { value: +S.pressure.toFixed(2), unit: 'bar', big: f2(S.pressure), lines: [t('cut-in {a} bar, cut-out {b} bar (typical)', { a: f1(CUT_IN), b: f1(CUT_OUT) }), tag] };
    if (id === ID.pump) return { value: +S.flow.toFixed(2), unit: 'm³/h', big: f1(S.flow), lines: [sv(st(ID.pump)), tag] };
    const s = st(id), house = tapsOpen() ? demandLh() / 1000 : 0, serving = inService();
    let q = 0;
    if (SET_PATH.has(id)) q = serving && live(ID.outlet) ? house : 0;
    else if (FILL_PATH.has(id)) q = mains() && st(ID.inlet) === 'open' ? (S.level < CAP ? INFLOW_LH / 1000 : (serving ? house : 0)) : 0;
    else if (BYPASS_PATH.has(id)) q = !serving && st(ID.bypass) === 'open' && live(ID.bypass) ? house : 0;
    if (s === 'closed') q = 0;
    return { value: +q.toFixed(2), unit: 'm³/h', big: f1(q), lines: [s ? sv(s) : (q > 0 ? t('flow') : t('no flow')), tag] };
  }

  // ---------- the procedures: which step is next ----------
  const steps = (name = S.procedure) => (D.procedure[name] || []).map(x => ({ step: x.step, thing: x.thing, state: x.state, tool: x.tool, text: tri(x.text), done: st(x.thing) === x.state }));
  function hint(name = S.procedure) {
    const list = steps(name), next = list.find(x => !x.done);
    if (!next) return { procedure: name, done: true, text: t('Every step of this procedure is in place.') };
    return { procedure: name, done: false, step: next.step, thing: next.thing, text: next.text };
  }
  function state() {
    const lvl = Math.round(S.level);
    return { simulated: true, designed: true,
      level: { litres: lvl, usableL: CAP, share: +(S.level / CAP).toFixed(4), empty: S.level <= 0 }, mains: { live: mains(), cut: !mains() },
      house: { supplied: live(ID.main), servedBy: st(ID.bypass) === 'open' ? 'bypass' : (live(ID.outlet) ? 'set' : 'none'), demandLPerHour: +demandLh().toFixed(1), tapOpen: tapsOpen() },
      pump: { state: st(ID.pump), flowM3h: +S.flow.toFixed(2), powered: power(), tripped: st(ID.pump) === 'tripped', dryRunning: S.dryRunning, manualOff: S.manualOff, ratedFlowM3h: RATED },
      pressure: { bar: +S.pressure.toFixed(2), cutInBar: CUT_IN, cutOutBar: CUT_OUT }, floatValve: { state: st(ID.float), inflowM3h: D.floatValve.inflowM3h },
      valves: { inlet: st(ID.inlet), suction: st(ID.suction), outlet: st(ID.outlet), bypass: st(ID.bypass), drainCock: st(ID.cock) },
      autonomy: { hoursAtAverage: +(S.level / AVG_LH).toFixed(1), minutesAtPeak: +(S.level / PEAK_LH * 60).toFixed(1) }, message: S.msg, procedure: hint() };
  }
  function reset() { S.level = CAP; S.flow = 0; S.pressure = CUT_OUT; S.dryRunning = false; S.dryH = 0; S.manualOff = false; S.msg = null; S.cut = false; S.procedure = 'service'; S.last = clockNow(); setModel(ID.float, 'closed'); setModel(ID.pump, 'off'); settle(false); svc.recompute(); publish(); }
  const setLevel = l => { S.level = cl(+l || 0, 0, CAP); S.dryRunning = false; S.dryH = 0; settle(false); svc.recompute(); publish(); return S.level; };

  // ---------- the Services panel: the block under the systems ----------
  let box = null;
  const chip = (v, bad) => `<b${bad ? ' class="bad"' : ''}>${esc(sv(v))}</b>`;
  function render() {
    if (!box || !box.isConnected) return;
    const s = state(), body = box.querySelector('.dgb'), sum = box.querySelector('.dsum'); if (!body) return;
    if (sum) sum.textContent = fmtNum(s.level.litres) + ' l';
    const row = (a, b) => `<div class="row"><span>${esc(a)}</span><span>${b}</span></div>`, pct = Math.round(s.level.share * 100), h = s.procedure;
    const valve = (id, label) => `<button class="btn sm" type="button" data-res-toggle="${esc(id)}" aria-label="${esc(label)}">${esc(label)}: ${esc(sv(st(id)))}</button>`;
    body.innerHTML = `<p class="note"><b>${esc(t('House water reservoir'))}</b>: ${esc(t('a designed set in the cellar, simulated with typical values: tank, float valve, booster pump with a pressure switch and a bypass.'))}</p>
      ${row(t('Water in the tank'), `<b id="resLevel">${fmtNum(s.level.litres)} l</b> / ${fmtNum(s.level.usableL)} l <span class="chip">${pct} %</span>`)}
      <div class="meter" style="height:6px;background:var(--line,#334);border-radius:3px;margin:2px 0 6px"><i id="resBar" style="display:block;height:100%;width:${pct}%;background:#2f93c9;border-radius:3px"></i></div>
      ${row(t('Mains'), s.mains.live ? `<b>${esc(t('in service'))}</b>` : `<b class="bad">${esc(t('cut'))}</b>`)}
      ${row(t('House water from'), `<b>${esc(t(s.house.servedBy === 'set' ? 'the reservoir set' : s.house.servedBy === 'bypass' ? 'the mains by the bypass' : 'nothing'))}</b>`)}
      ${row(t('Booster pump'), chip(s.pump.state, s.pump.tripped) + (s.pump.flowM3h > 0 ? ` · ${f1(s.pump.flowM3h)} m³/h` : '') + (s.pump.tripped ? ' <span class="chip bad">' + esc(t('dry-run protection')) + '</span>' : ''))}
      ${row(t('Pressure'), `<b id="resPressure">${f2(s.pressure.bar)} bar</b> <span class="chip">${esc(t('{a} to {b} bar', { a: f1(CUT_IN), b: f1(CUT_OUT) }))}</span>`)}
      <div class="bar" style="flex-wrap:wrap;gap:4px;margin:4px 0">${valve(ID.inlet, t('Inlet valve'))}${valve(ID.outlet, t('Outlet valve'))}${valve(ID.bypass, t('Bypass valve'))}</div>
      <div class="bar" style="flex-wrap:wrap;gap:4px;margin:4px 0"><span class="note" style="margin:0 6px 0 0">${esc(t('Move the clock on'))}</span><button class="btn sm" type="button" data-res-run="1">+1 h</button><button class="btn sm" type="button" data-res-run="6">+6 h</button><button class="btn sm" type="button" data-res-run="24">+1 ${esc(t('day'))}</button></div>
      ${row(t('What to do'), `<select id="resProc" aria-label="${esc(t('What to do'))}"><option value="service"${S.procedure === 'service' ? ' selected' : ''}>${esc(t('put the set in service'))}</option><option value="bypass"${S.procedure === 'bypass' ? ' selected' : ''}>${esc(t('take the set out of service (bypass)'))}</option><option value="mainsCut"${S.procedure === 'mainsCut' ? ' selected' : ''}>${esc(t('the mains are cut'))}</option></select>`)}
      <p class="note" id="resHint"><b>${esc(h.done ? t('Done') : t('Next step'))}</b>: ${esc(h.text)}${h.thing ? ' <button class="btn sm" type="button" id="resShow" data-id="' + esc(h.thing) + '">' + esc(t('Show')) + '</button>' : ''}</p>
      ${s.message ? `<p class="note" id="resMsg">${esc(s.message)}</p>` : ''}`;
  }
  function mount() {
    const lay = document.getElementById('layers'); if (!lay || document.getElementById('resSection')) return;
    box = document.createElement('details'); box.className = 'dgrp'; box.id = 'resSection'; box.style.marginTop = '4px';
    box.innerHTML = `<summary><span class="dn">${esc(t('House water reservoir'))}</span><span class="badge dsum"></span></summary><div class="dgb"></div>`;
    const anchor = lay.querySelector('#tapsBox'); if (anchor) anchor.after(box); else lay.append(box);
    box.addEventListener('click', e => {
      const b = e.target.closest && e.target.closest('button'); if (!b) return;
      if (b.dataset.resToggle) { try { app.toggleState(b.dataset.resToggle); } catch (er) { app.notify && app.notify(String(er.message || er)); } }
      else if (b.dataset.resRun) { try { advance(+b.dataset.resRun); } catch (er) { app.notify && app.notify(String(er.message || er)); } }
      else if (b.id === 'resShow') { try { if (app.select) app.select(b.dataset.id); if (svc.focus) svc.focus(b.dataset.id); } catch { /* not selectable */ } }
    });
    box.addEventListener('change', e => { if (e.target && e.target.id === 'resProc') { S.procedure = ['service', 'bypass', 'mainsCut'].includes(e.target.value) ? e.target.value : 'service'; render(); } });
    render();
  }
  mount(); app.on('ready', mount); app.on('lang', () => render());

  // ---------- the inspector: the card of each thing of the set ----------
  const kind = { [ID.tank]: 'tank', [ID.pump]: 'pump', [ID.vessel]: 'vessel', [ID.sw]: 'switch', [ID.float]: 'float' };
  function card(id) {
    const c = document.createElement('div'); c.className = 'res-card'; c.dataset.res = id;
    const note = s => { const p = document.createElement('p'); p.className = 'note'; p.textContent = s; c.appendChild(p); }, row = (k, v) => { const d = document.createElement('div'); d.className = 'kv'; const b = document.createElement('b'); b.textContent = k + ' '; d.append(b, document.createTextNode(v)); c.appendChild(d); return d; };
    const sz = D.sizing, k = kind[id];
    note(t('Designed: the house water reservoir is a designed set in the cellar, simulated with typical values (no brands).'));
    if (k === 'tank') {
      row(t('Water now:'), fmtNum(Math.round(S.level)) + ' l ' + t('of {cap} l usable', { cap: fmtNum(CAP) }) + ' (' + t('simulated') + ')');
      row(t('Sizing (designed):'), '');
      const ul = document.createElement('ul'); ul.className = 'res-sizing'; ul.style.margin = '2px 0 4px 18px'; ul.style.padding = '0';
      for (const s of [t('{p} persons x {l} l per person and day = {d} l per day', { p: sz.persons, l: sz.litresPerPersonDay, d: fmtNum(sz.demandLPerDay) }), t('{d} l per day x {n} days of autonomy = {v} l usable', { d: fmtNum(sz.demandLPerDay), n: sz.autonomyDays, v: fmtNum(sz.usableVolumeL) }),
        t('usable height = {v} m3 / (pi x ({dd} m / 2)^2) = {h} m', { v: f1(sz.usableVolumeL / 1000), dd: f2(sz.tankInsideDiameterM), h: fmtNum(+sz.usableHeightM.toFixed(4)) })]) { const li = document.createElement('li'); li.textContent = s; ul.appendChild(li); }
      c.appendChild(ul);
      row(t('Float valve (typical):'), t('{q} m³/h at street pressure, through an air gap of {g} m above the overflow', { q: f1(D.floatValve.inflowM3h), g: f2(D.floatValve.airGapM) }));
      row(t('Overflow:'), t('to the floor drain, then the sump and the sewer'));
    } else if (k === 'pump') {
      row(t('State:'), sv(st(id)) + (S.flow > 0 ? ' · ' + f1(S.flow) + ' m³/h' : '') + ' (' + t('simulated') + ')');
      row(t('Rating (typical):'), t('{kw} kW, {q} m³/h at {h} m', { kw: f2(D.pump.ratedPowerKw), q: f1(D.pump.ratedFlowM3h), h: fmtNum(D.pump.ratedHeadM) }));
      row(t('Dry-run protection:'), t('trips after {s} s without water; switching the pump off resets it', { s: D.pump.dryRunTripS }));
    } else if (k === 'vessel') {
      row(t('Rating (typical):'), t('{v} l diaphragm vessel, pre-charge {p} bar', { v: D.vessel.numbers.vesselL, p: f1(D.vessel.numbers.precharge_bar) }));
      row(t('Draw-off between cut-in and cut-out (designed):'), t('{l} l', { l: f1(D.vessel.numbers.drawOffL) }));
    } else if (k === 'switch') {
      row(t('Pressure now:'), f2(S.pressure) + ' bar (' + t('simulated') + ')');
      row(t('Rating (typical):'), t('cut-in {a} bar, cut-out {b} bar (typical)', { a: f1(CUT_IN), b: f1(CUT_OUT) }));
    } else if (th(id) && th(id).kind === 'node' && th(id).d.type === 'valve') {
      row(t('State:'), sv(st(id)));
      row(t('Role:'), id === ID.bypass ? t('Bypass: closed at rest, the set is in service; open it and close the set\'s two isolating valves to run the house on mains pressure') : id === ID.inlet ? t('Mains shut-off of the set') : id === ID.outlet ? t('Outlet of the set to the main valve') : id === ID.cock ? t('Drain cock of the tank, to the floor drain (closed at rest)') : t('Suction valve of the booster pump'));
    }
    const g = gauge(id); if (g && !k) row(t('Water gauge:'), g.big + ' ' + g.unit + ' (' + t('simulated') + ')');
    return c;
  }
  if (app.registerInfo) app.registerInfo(thing => (thing && thing.kind === 'pickable' && typeof thing.id === 'string' && IDS.has(thing.id) && th(thing.id) ? card(thing.id) : null));
  app.on('reservoir', () => { const s = app.selectedInfo && app.selectedInfo(); if (s && s.kind === 'pickable' && IDS.has(s.id) && app.refreshInfo) app.refreshInfo(); });

  // the verbs of the context menu and the inspector
  registerActions(id => {
    if (id === ID.pump && st(id) === 'tripped') return [{ id: 'pump-reset', label: t('Reset the dry-run protection (switch off)'), run: () => app.setState(id, 'off') }];
    return [];
  });
  if (app.registerReset) app.registerReset('simulation', () => { const ch = S.level !== CAP || S.dryRunning || S.manualOff || st(ID.pump) !== 'off'; reset(); return ch ? 'house water reservoir' : false; }, 'house water reservoir', () => ({ level: Math.round(S.level) }));
  if (app.modelStates) app.modelStates.push(id => id === ID.float || (id === ID.pump && st(ID.pump) === 'tripped'));

  // ---------- WebMCP: the state, the clock ----------
  const obj = (p = {}, req = []) => ({ type: 'object', properties: p, required: req, additionalProperties: false });
  const webmcpTools = () => [
    { name: 'get_reservoir', annotations: { readOnlyHint: true },
      description: 'The house water reservoir (DESIGNED, simulated with typical values): water in the tank (litres of 1000), the mains, what feeds the house (set or bypass), the booster pump (off, on, tripped; flow; dry-run protection), the pressure, the valves (inlet, suction, outlet, bypass, drain cock), the sizing arithmetic (persons x litres per day x days) and the next step of the procedure. Operate the pump and the valves with set_device_state (res-pump: off, on; res-isolate-in, res-isolate-out, res-suction-valve, res-bypass-valve, res-drain-cock: open, closed); move the clock with run_reservoir.',
      inputSchema: obj({ procedure: { type: 'string', enum: ['service', 'bypass', 'mainsCut'] } }),
      execute: async a => { if (a && a.procedure) S.procedure = a.procedure; return JSON.parse(JSON.stringify({ ...state(), sizing: D.sizing, params: params(), steps: steps() })); } },
    { name: 'run_reservoir',
      description: 'Move the page clock on by some minutes (0 to 4320) so the reservoir model runs: it fills through the float valve while the mains are live, and falls by the house demand (500 l per day on average, 3 m3/h while a tap runs) while the mains are cut. Returns the state.',
      inputSchema: obj({ minutes: { type: 'number', minimum: 0, maximum: 4320 } }, ['minutes']),
      execute: async a => { run(a && a.minutes); return JSON.parse(JSON.stringify(state())); } },
  ];
  const params = () => ({ usableL: CAP, usableHeightM: SPAN, averageLPerHour: +AVG_LH.toFixed(2), peakM3h: PEAK_LH / 1000, floatInflowM3h: INFLOW_LH / 1000, ratedFlowM3h: RATED, cutInBar: CUT_IN, cutOutBar: CUT_OUT, dryRunTripS: D.pump.dryRunTripS, designed: true, valueSource: 'typical' });
  const api = { data: D, ids: ID, state, gauge, holds, suspend: on => { const was = S.susp; S.susp = !!on; return was; }, suspended: () => S.susp, step, run, advance, reset, setLevel, hint, steps, procedure: n => { if (n) S.procedure = n; return S.procedure; },
    demand: demandLh, params, webmcpTools, tapsOpen, mains, inService };
  app.reservoir = api;
  provide(); S.last = clockNow(); settle(false); pose();
  return api;
}
