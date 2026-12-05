// The Gases section of the Services panel (a section of its own, no rail entry, like the swimming pool): CO₂ in every room with the colour scale and the thresholds of the data's
// state variable room-co2, the CO₂ sources that act now, the air changes, the ventilation unit and the hood, the wind the model uses, the reset the model offers, and what the page
// knows about the propane installation (gas-live.js). Everything is SIMULATED (air.js, gas-live.js). It reads app.air and app.gas only; the old block in the Thermal panel stays.
// air.js keeps no history of the concentrations, so there is no sparkline. It draws only while open and redraws on the models' own events 'air' and 'gas'.
import { app } from './app.js';
import { t, L, dl, fmtNum } from './i18n.js';
import { esc } from './shared.js';

export function initAirUi(api) {
  const host = document.getElementById('scenSec') || document.getElementById('svcView');
  if (!api || !host || document.getElementById('gasesSec')) return null;
  const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'gasesSec';
  sec.innerHTML = `<summary>${esc(t('Gases'))}</summary><div class="sec-b" id="gasesBody"></div>`;
  host.insertAdjacentElement(host.id === 'scenSec' ? 'beforebegin' : 'afterend', sec);
  const body = sec.querySelector('#gasesBody');
  const sv = () => app.statevars, st = id => { try { return app.getState(id); } catch { return undefined; } };
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const nameOf = id => { try { return app.svc.names.thing(id); } catch { return id; } };
  const opn = new Map(((app.systems.air && app.systems.air.openings) || []).map(o => [o.guid, o])), openName = x => { const o = opn.get(x.id); return o ? L(o, x.label) : nameOf(x.id); };
  const live = id => { try { return app.svc ? app.svc.isLive(id) : true; } catch { return true; } };
  const levels = () => { try { return (sv().variable('room-co2').levels || []).slice().sort((a, b) => a.order - b.order); } catch { return []; } };
  const levelName = lv => { try { return sv().names.level('room-co2', lv.id); } catch { return lv.label; } };
  const range = (lv, i, n) => (i === 0 ? t('below {b} ppm', { b: fmtNum(lv.max) }) : i === n - 1 ? t('above {a} ppm', { a: fmtNum(lv.min) }) : t('{a} to {b} ppm', { a: fmtNum(lv.min), b: fmtNum(lv.max) }));
  const colouring = () => { try { return sv().colouring() === 'room-co2'; } catch { return false; } };
  const select = g => { try { app.select(g); if (app.focus && app.mode === 'orbit') { const m = app.meshByGuid && app.meshByGuid.get(g); if (m) app.focus(m); } } catch { /* none */ } };

  function gasBlock() {
    const g = app.gas; if (!g) return '';
    let s, cyl, bur, k; try { s = g.state(); cyl = g.cylinders(); bur = g.burners(); k = g.kitchen(); } catch { return ''; }
    const row = (a, b) => `<div class="row"><span>${esc(a)}</span><span>${b}</span></div>`;
    const lit = bur.filter(b => b.lit);
    const alarm = s.detector === 'alarm';
    return `<h4 style="margin:12px 0 4px">${esc(t('Propane service'))}</h4>
      <p class="note">${esc(t('Simulated: the propane installation of the kitchen (two cylinders, no gas meter in the data).'))}</p>
      ${row(t('Appliances burning'), lit.length ? `<b data-lit>${esc(lit.map(b => t('burner {n}', { n: b.n }) + ' ' + dl('stateValues', b.state, b.state)).join(', '))}</b>` : `<b data-lit>${esc(t('none'))}</b>`)}
      ${row(t('Heat input'), `<b>${fmtNum(+s.powerKw.toFixed(2))} kW</b> · ${fmtNum(+s.kgPerHour.toFixed(3))} kg/h`)}
      ${row(t('Cylinders'), cyl.map(c => `${esc(nameOf(c.id))} ${fmtNum(+c.contentKg.toFixed(1))} kg (${esc(dl('stateValues', c.state, c.state))})`).join(' · '))}
      ${row(t('Solenoid valve'), `<b>${esc(dl('stateValues', s.solenoid, s.solenoid || '-'))}</b>`)}
      ${row(t('Gas detector'), `<b${alarm ? ' style="color:var(--bad)"' : ''}>${esc(dl('stateValues', s.detector, s.detector || '-'))}</b> · ${fmtNum(+s.lelPct.toFixed(1))} % ${esc(t('of the lower explosion limit'))}`)}
      ${s.leakKgH > 0 ? row(t('Leak'), `<b style="color:var(--bad)">${fmtNum(+s.leakKgH.toFixed(3))} kg/h</b>`) : ''}
      ${alarm ? `<p class="note" style="color:var(--bad)">${esc(t('Gas alarm: the solenoid valve is closed and the burners are out. Open a window.'))}</p>` : ''}
      ${row(t('Propane today'), `<b>${fmtNum(+s.today.kg.toFixed(2))} kg</b>`)}`;
  }

  function draw() {
    let s, w, fl; try { s = api.state(); w = api.wind(); fl = api.flows().filter(x => x.kind === 'opening' && x.state !== 'closed'); } catch { body.innerHTML = ''; return; }
    const lv = levels(), rms = api.rooms(), hrvThing = app.svc && app.svc.nodeById && app.svc.nodeById.has('hrv-unit');
    const rows = rms.map(rm => {
      const x = s.rooms[rm.guid]; let l = null, wd = '', col = '#888';
      try { l = sv().levelOf('room-co2', rm.guid, x.co2Ppm); if (l) { wd = levelName(l); col = l.color || col; } } catch { /* no levels */ }
      const pct = clamp((x.co2Ppm - 400) / 1600, 0, 1) * 100, so = x.sources, parts = [];
      if (so.persons > 0) parts.push(t('{n} persons', { n: fmtNum(so.persons) }));
      if (so.hobCo2M3h > 0) parts.push(t('gas hob'));
      if (so.stoveCo2M3h > 0) parts.push(t('wood stove with its door open') + ' (' + fmtNum(+so.stoveCo2M3h.toFixed(3)) + ' m³/h CO₂)');
      return `<div class="row" data-g="${esc(rm.guid)}" style="cursor:pointer"><span>${esc(x.name)}</span><span><span style="display:inline-block;width:56px;height:6px;border-radius:3px;background:rgba(128,128,128,.28);vertical-align:middle;margin-right:6px"><i style="display:block;height:100%;width:${pct.toFixed(0)}%;border-radius:3px;background:${esc(col)}"></i></span><b data-ppm>${Math.round(x.co2Ppm)} ppm</b> ${esc(wd)} · ${esc(t('{n} air changes per hour', { n: fmtNum(+x.airChangePerHour.toFixed(2)) }))}</span></div>${parts.length ? `<div class="note" style="margin:0 0 4px 8px">${esc(t('CO₂ sources: {list}', { list: parts.join(', ') }))}</div>` : ''}`;
    }).join('');
    const active = rms.flatMap(rm => { const x = s.rooms[rm.guid].sources, o = []; if (x.persons > 0) o.push(t('{n} persons', { n: fmtNum(x.persons) }) + ' (' + s.rooms[rm.guid].name + ')'); if (x.hobCo2M3h > 0) o.push(t('gas hob') + ' (' + s.rooms[rm.guid].name + ')'); if (x.stoveCo2M3h > 0) o.push(t('wood stove with its door open') + ' (' + s.rooms[rm.guid].name + ')'); return o; });
    const hrvOn = hrvThing ? live('hrv-unit') && st('hrv-unit') !== 'off' : true;
    const hood = app.hood && app.hood.running && app.hood.running() ? t('hood: {stage}', { stage: dl('stateValues', app.hood.stage(), app.hood.stage()) }) : null;
    const windText = w.weatherActive ? t('Wind from {deg}° at {speed} m/s, outdoors {temp} °C', { deg: w.fromDeg, speed: fmtNum(w.speed), temp: fmtNum(w.outdoorC) }) : t('No weather source: no wind, outdoors {temp} °C', { temp: fmtNum(w.outdoorC) });
    const openText = fl.length ? t('Open to the outside: {list}', { list: fl.map(x => openName(x) + ' (' + dl('stateValues', x.state, x.state) + ')').join(', ') }) : t('Nothing to the outside is open.');
    const legend = lv.map((l, i) => `<div class="row"><span><i style="display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;background:${esc(l.color)}"></i>${esc(levelName(l))}</span><span>${esc(range(l, i, lv.length))}</span></div>`).join('');
    body.innerHTML = `<p class="note">${esc(t('Simulated: a simple zone model of the air (CO₂ per room, wind and stack through the open windows and doors), not a measurement and not a flow simulation.'))}</p>
      <label class="opt"><input type="checkbox" id="gasColour"${colouring() ? ' checked' : ''}${lv.length ? '' : ' disabled'}>${esc(t('Colour the rooms by CO₂'))}</label>
      <div id="gasLegend">${legend}</div>
      ${rows}
      <p class="note" id="gasActive">${esc(active.length ? t('CO₂ sources now: {list}', { list: active.join(', ') }) : t('No CO₂ source is active now.'))}</p>
      <p class="note" id="gasVent">${esc(t('Ventilation unit: {state}', { state: hrvOn ? t('running') : t('off') }))}${hood ? ' · ' + esc(hood) : ''}</p>
      <p class="note">${esc(windText)}</p><p class="note">${esc(openText)}</p>
      ${s.stove.active ? `<p class="note">${esc(t('The wood stove is lit and the flue is cold or the room is pulled below the draught: flue gas can spill into the room (rule-stove-flue-spillage). The page adds no CO₂ for it: the data gives no spill fraction.'))}</p>` : ''}
      <div class="bar"><button class="btn sm" type="button" id="gasReset">${esc(t('Reset the air'))}</button></div>
      ${gasBlock()}`;
    body.querySelectorAll('[data-g]').forEach(el => { el.onclick = () => select(el.dataset.g); });
    const cb = body.querySelector('#gasColour'); if (cb) cb.onchange = () => { try { sv().colourBy(cb.checked ? 'room-co2' : null); } catch (er) { app.log && app.log('warn', 'air', er.message); } };
    const rb = body.querySelector('#gasReset'); if (rb) rb.onclick = () => { api.reset(); };
  }
  let tm = 0;
  const later = () => { if (!sec.open) return; clearTimeout(tm); tm = setTimeout(() => { if (sec.open) draw(); }, 150); };
  sec.addEventListener('toggle', () => { if (sec.open) draw(); });
  app.on('air', later); app.on('gas', later); app.on('colour', later);
  const ui = { section: sec, draw, open: () => { if (app.shell && app.shell.openSide) app.shell.openSide('services'); requestAnimationFrame(() => { sec.open = true; sec.scrollIntoView({ block: 'start' }); }); } };
  app.airUi = ui;
  return ui;
}
