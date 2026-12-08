// The Pool section of the Services panel (it appears when the data has a pool, no rail entry, no tab) and the readings of the pool for the readings cards.
// Everything it shows is SIMULATED (pool.js): a simple model on the weather graph with typical parameters, not a measurement. Text through t(), names from the data.
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import { esc } from './shared.js';

const f1 = v => fmtNum(+v.toFixed(1)), f2 = v => fmtNum(+v.toFixed(2));
export function initPoolUi(model) {
  const { P, p } = model; if (!P) return null;
  const host = document.getElementById('svcView'); if (!host || document.getElementById('poolSec')) return null;
  const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'poolSec';
  const opt = (v, label, cur) => `<option value="${v}"${cur === v ? ' selected' : ''}>${esc(t(label))}</option>`;
  const row = (label, body) => `<div class="row"><span>${esc(label)}</span>${body}</div>`;
  sec.innerHTML = `<summary>${esc(t('Swimming pool'))}</summary><div class="sec-b" id="poolBody"></div>`;
  host.insertAdjacentElement('afterend', sec);
  const body = sec.querySelector('#poolBody');
  let cmp = null;
  function draw() {
    const s = model.state(), set = model.settings(), P_ = model.p;
    if (!s) { body.innerHTML = `<p class="note">${esc(t('The pool model needs a weather source: choose one in the Weather panel.'))}</p>`; return; }
    const tgt = model.filtrationHours(+s.date.slice(5, 7)), td = s.today;
    body.innerHTML = `
      <p class="note">${esc(t('Simulated: a simple heat balance on the weather graph with typical parameters, not a measurement.'))}</p>
      <div class="pool-read" id="poolRead">
        ${row(t('Water temperature'), `<b>${f1(s.waterC)} °C</b>`)}
        ${row(t('Water level'), `<b>${s.levelCm >= 0 ? '+' : ''}${f1(s.levelCm)} cm</b>`)}
        ${row('pH / ' + t('redox'), `<b>${f2(s.ph)} / ${Math.round(s.redoxMv)} mV</b>`)}
        ${row(t('Filter pressure'), `<b>${f2(s.filterBar)} bar</b>${s.filterBar >= P_.dirtyBar ? ' <span class="chip bad">' + esc(t('backwash needed')) + '</span>' : ''}`)}
        ${row(t('Circulation today'), `<b>${f1(td.circH)} h</b> / ${tgt} h · ${f1(s.turnovers)} ${esc(t('turnovers'))}`)}
        ${row(t('Electricity today'), `<b>${f2(td.elPump + td.elHp + td.elDosing + td.elControl + td.elLights + td.elCover)} kWh</b> (${esc(t('heat pump'))} ${f2(td.elHp)})`)}
        ${row(t('Evaporation today'), `<b>${f1(td.evapMm)} mm</b> · ${Math.round(td.evapL)} l`)}
        ${row(t('Make-up water'), `<b>${f2(td.fillM3)} m³</b> (${esc(t('total'))} ${f2(s.fillTotalM3)} m³)`)}
        ${s.backwash ? `<p class="note">${esc(t('Backwash running: {phase}', { phase: t(s.backwash.phase) }))}</p>` : ''}${s.filling ? `<p class="note">${esc(t('The auto-fill valve is open'))}</p>` : ''}
      </div>
      <div class="pool-ctl">
        ${row(t('Pump'), `<select id="poolPump" aria-label="${esc(t('Pump'))}">${opt('auto', 'auto', set.pump)}${opt('on', 'on', set.pump)}${opt('off', 'off', set.pump)}</select>`)}
        ${row(t('Heat pump'), `<select id="poolHp" aria-label="${esc(t('Heat pump'))}">${opt('auto', 'auto', set.heatPump)}${opt('on', 'on', set.heatPump)}${opt('off', 'off', set.heatPump)}</select>`)}
        ${row(t('Set point'), `<input id="poolSp" type="number" min="15" max="32" step="0.5" value="${set.setPoint}" style="width:4.5em"> °C`)}
        ${row(t('Cover'), `<select id="poolCover" aria-label="${esc(t('Cover'))}">${opt('auto', 'auto', set.cover)}${opt('open', 'open', set.cover)}${opt('closed', 'closed', set.cover)}</select>`)}
        ${row(t('Valve position'), `<select id="poolValve" aria-label="${esc(t('Valve position'))}">${['filter', 'backwash', 'rinse', 'waste', 'recirculate', 'closed'].map(v => opt(v, v, s.valve)).join('')}</select>`)}
        ${row(t('Lights'), `<select id="poolLights" aria-label="${esc(t('Lights'))}">${opt('auto', 'auto', set.lights)}${opt('on', 'on', set.lights)}${opt('off', 'off', set.lights)}</select>`)}
        ${row(t('Pool season'), `<select id="poolSeason" aria-label="${esc(t('Pool season'))}">${opt('season', 'May to September', set.season)}${opt('all', 'all year', set.season)}${opt('off', 'off', set.season)}</select>`)}
        <div class="bar"><button class="btn sm" type="button" id="poolRd">${esc(t('Readings'))}</button><button class="btn sm" type="button" id="poolBw">${esc(t('Backwash now'))}</button><button class="btn sm" type="button" id="poolFill">${esc(t('Fill the pool'))}</button>
          <label><input type="checkbox" id="poolAuto"${set.autoFill !== false ? ' checked' : ''}> ${esc(t('Auto-fill'))}</label></div>
      </div>
      <div class="pool-cmp"><div class="bar"><button class="btn sm" type="button" id="poolCmp">${esc(t('Cover: open against closed overnight'))}</button></div>
        ${cmp ? `<table class="tbl"><tr><th></th><th>${esc(t('open'))}</th><th>${esc(t('closed'))}</th></tr><tr><td>${esc(t('Water temperature change'))}</td><td>${f1(cmp.open.dT)} K</td><td>${f1(cmp.closed.dT)} K</td></tr><tr><td>${esc(t('Evaporation'))}</td><td>${f1(cmp.open.evapMm)} mm</td><td>${f1(cmp.closed.evapMm)} mm</td></tr></table><p class="note">${esc(t('From 18:00 to 08:00, no heating, from the day of the clock; simulated.'))}</p>` : ''}</div>`;
    if (app.poolDrain) { body.insertAdjacentHTML('beforeend', app.poolDrain.sectionHtml()); app.poolDrain.bindSection(body); }   // emptying the pool: levels, valves, pump and the next step (pool-drain.js)
    const on = (id, ev, fn) => { const el = body.querySelector('#' + id); if (el) el.addEventListener(ev, fn); };
    const setv = k => e => { try { model.set({ [k]: e.target.value }); } catch (er) { app.log && app.log('warn', 'pool', er.message); } };
    on('poolPump', 'change', setv('pump')); on('poolHp', 'change', setv('heatPump')); on('poolCover', 'change', setv('cover')); on('poolValve', 'change', setv('valve')); on('poolLights', 'change', setv('lights')); on('poolSeason', 'change', setv('season'));
    on('poolSp', 'change', e => { try { model.set({ setPoint: +e.target.value }); } catch (er) { app.log && app.log('warn', 'pool', er.message); } });
    on('poolAuto', 'change', e => model.set({ autoFill: e.target.checked })); on('poolRd', 'click', () => { if (app.readings && app.readings.open) app.readings.open('pool'); }); on('poolBw', 'click', () => { try { model.backwash(); } catch (er) { app.log && app.log('warn', 'pool', er.message); } }); on('poolFill', 'click', () => model.set({ fill: true }));
    on('poolCmp', 'click', () => { cmp = model.coverComparison(); draw(); });
  }
  let busy = false, tm = 0;
  const later = () => { if (!sec.open || busy) return; clearTimeout(tm); tm = setTimeout(() => { if (body.contains(document.activeElement) && /SELECT|INPUT/.test(document.activeElement.tagName)) return; busy = true; try { draw(); } finally { busy = false; } }, 150); };
  sec.addEventListener('toggle', () => { if (sec.open) draw(); });
  app.on('pool', later); app.on('time', later); app.on('pooldrain', later);
  // the readings: the pool as a whole (the variables of the water, the filter and the flow switch already have their gauges from the data's state variables)
  if (app.readings && app.readings.register) {
    const chip = (key, label, get) => ({ kind: 'chip', key, label, get });
    app.readings.register({ id: 'pool', type: 'device', name: () => t('Swimming pool'), series: () => {
      const s = model.state(), out = [chip('sim|pool', t('Source'), () => ({ text: t('Simulated (heat balance on the weather graph)'), tone: 'off' }))], sv = app.statevars;
      if (sv && s) for (const [vid, tid] of [['pool-water-temperature', 'pool-water'], ['pool-water-level', 'pool-water'], ['pool-ph', 'pool-water'], ['pool-redox', 'pool-water'], ['pool-filter-pressure', 'pool-filter'], ['pool-flow', 'pool-flow-switch']]) { try { const vr = sv.variable(vid); out.push({ kind: 'gauge', key: 'v|' + vid + '|' + tid, vid, tid, v: vr, temp: vr.unit === 'DEG_C', label: sv.names.variable(vid), primary: vid === 'pool-water-temperature', room: null, get: () => sv.getValue(vid, tid) }); } catch { /* the variable is absent */ } }
      if (!s) { out.push(chip('nowx|pool', t('Reading'), () => ({ text: t('No weather source is active'), tone: 'off' }))); return out; }
      out.push(chip('state|pool', t('Today'), () => { const x = model.state(); if (!x) return { text: '-', tone: 'off' }; const td = x.today; return { text: f2(td.elPump + td.elHp + td.elDosing + td.elControl + td.elLights + td.elCover) + ' kWh · ' + f1(td.evapMm) + ' mm ' + t('evaporation'), tone: 'on' }; }));
      out.push(chip('mode|pool', t('Operation'), () => { const x = model.state(); return x ? { text: t('Cover') + ' ' + t(x.cover) + ' · ' + t('heat pump') + ' ' + (x.hpRunning ? t('running') : t('idle')) + ' · ' + t(x.valve), tone: 'on' } : { text: '-', tone: 'off' }; }));
      return out;
    } });
  }
  return { draw, section: sec };
}
