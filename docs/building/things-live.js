// What the things of the 2026-11-30 data do while the page runs (their drawings are in fixtures-things.js; the weather station's own behaviour is in station.js):
//   the DC isolator turns its handle a quarter, the flue damper and the backflow valve move their lever, the dish swings out of line when it is `misaligned`;
//   the wood stove, when `lit`: its glass glows, a warm point light lights the room and flickers (only while the page animates), the chimney above the roof is a shading
//   obstacle for the PV model (registered as soon as the energy module is loaded); the television, when `on`: an emissive screen under the programme of tv-live.js (the old
//   colour wash is gone; `running` of tvWash is always false), `standby`: a small red LED; the dial of a water meter shows water-meter-reading in m3.
// app.things = { stoveLight(id), tvWash(id), dial(id), chimneyObstacle(), dish(), use(id) }
import * as THREE from 'three';
import { app } from './app.js';
import { poseDyn, drawDial, meterText, INFO } from './fixtures-things.js';
import { dynGas } from './fixtures-gas.js';
import { initTv } from './tv-live.js';

const rad = d => d * Math.PI / 180;
const USE = new Set(['wood-stove', 'stove-door', 'tv-set', 'dc-isolator']);   // a click or "use" on these changes their state

export function dynExtra(t, s, { refresh }) {
  const type = t.d.type, d = t.dyn;
  dynGas(t, s, { refresh });   // the propane installation, the extract hood's parts, the rainwater things (fixtures-gas.js)
  if (type === 'dc-isolator' && d.rot) { const a = s === 'open' ? Math.PI / 2 : 0; if (Math.abs(d.rot.rotation.x - a) > 1e-4) { d.rot.rotation.x = a; poseDyn(d.rot); app.requestRender(); } }
  if ((type === 'flue-damper' || type === 'backflow-valve') && d.lever) { /* the generic lever code of systems.js moves it */ }
  if (type === 'stove-door' && d.door) { const a = s === 'open' ? -Math.PI * 100 / 180 : 0; if (Math.abs(d.door.rotation.z - a) > 1e-4) { d.door.rotation.z = a; poseDyn(d.door); if (d.pane) { d.pane.rotation.z = a; poseDyn(d.pane); } app.requestRender(); } }   // the stove's glass door swings about its left edge
  if (type === 'tv-dish' && d.dish) { const a = s === 'misaligned' ? rad(14) : 0; if (Math.abs(d.dish.rotation.z - a) > 1e-4) { d.dish.rotation.z = a; d.rim.rotation.z = a; poseDyn(d.dish); poseDyn(d.rim); app.requestRender(); } }
  if (type === 'tv-set' && d.led) { const v = s === 'standby' ? 2 : 0; if (d.led.userData.glow !== v) { d.led.userData.glow = v; refresh(t); } }
}

export function initThings(svc, data) {
  const nodes = svc.nodes, byType = ty => nodes.filter(t => t.d.type === ty);
  const clock = { t: 0 };
  // the stove's fire and the television are switched on by the person, so they move at every quality level (the still level stops only what moves by itself outside)
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate) && !red && !document.hidden; };
  // ---- the stove ----
  const lights = new THREE.Group(); lights.name = 'svcThingLights'; app.scene.add(lights);
  const stoves = byType('wood-stove').map(t => {
    const dir = t.d.dir ? new THREE.Vector3(t.d.dir[0], t.d.dir[1], 0).normalize() : new THREE.Vector3(0, 1, 0);
    const pl = new THREE.PointLight(0xff8a3a, 0, 7, 1.6); pl.position.copy(t.obj.position).addScaledVector(dir, 0.55); pl.position.z += 0.1; lights.add(pl); return { t, pl, base: 7 };
  });
  const stoveLit = o => o.t.live && app.getState(o.t.id) === 'lit';
  let stoveOff = null, flick = 0;
  function syncStove() {
    let any = false;
    for (const o of stoves) { const on = stoveLit(o); any = any || on; const v = on ? o.base * (stoveOff ? 0.82 + 0.18 * Math.sin(flick * 7.3) * Math.sin(flick * 3.1 + 1) : 1) : 0; if (Math.abs(o.pl.intensity - v) > 1e-3) { o.pl.intensity = v; app.requestRender(); } }
    if (any && animOk() && !stoveOff) stoveOff = app.addTicker(dt => { flick += Math.max(0, dt); syncStove(); if (!(stoves.some(stoveLit) && animOk())) { stoveOff = null; syncStove(); return false; } }, { fps: 20 });
  }
  // ---- the television ----
  try { initTv(svc, { animOk }); } catch (e) { console.warn('[building] the television picture did not start', e); }   // tv-live.js: the programme on the screen while the set is on and powered (no colour wash here any more: the picture is the light)
  const tvOn = t => t.live && app.getState(t.id) === 'on';
  // ---- the dials of the water meters ----
  const SV = () => app.statevars;
  const meters = byType('water-meter').filter(t => t.dyn.dial);
  const val = t => { try { const v = SV() && SV().getValue('water-meter-reading', t.id); return typeof v === 'number' ? v : 0; } catch { return 0; } };
  function dials() { for (const t of meters) { const m = t.dyn.dial, txt = meterText(val(t)); if (m.userData.text !== txt) { m.userData.text = txt; drawDial(m.userData.canvas, val(t)); m.userData.tex.needsUpdate = true; app.requestRender(); } } }
  // ---- the chimney above the roof shades the PV modules ----
  let obstacleId = null;
  const fl = data.services && data.services.flue && data.services.flue.chimney;
  function obstacle() {
    if (obstacleId || !fl || !app.energy || !app.energy.addObstacle) return;
    const r = (fl.outerDiameterM || 0.23) / 2, [x, y] = fl.axis;
    try { obstacleId = app.energy.addObstacle({ type: 'box', min: [x - r, y - r, fl.roofSurfaceZ], max: [x + r, y + r, fl.capZ] }, 'Chimney'); } catch (e) { console.warn('[building] chimney obstacle', e.message); }
  }
  // ---- use: a click or the use key ----
  app.on('interact', e => { const t = svc.thingFor(e.id); if (t && USE.has(t.d.type) && t.hasState) app.toggleState(t.id); });
  for (const ev of ['state', 'svclive', 'scenery']) app.on(ev, () => { syncStove(); });
  app.on('value', dials); app.on('values', dials); app.on('energy', obstacle); app.on('ready', obstacle);
  document.addEventListener('visibilitychange', () => { syncStove(); });
  dials(); obstacle(); syncStove();
  app.things = {
    stoveLight: id => { const o = stoves.find(x => x.t.id === id); return o ? { intensity: o.pl.intensity, lit: stoveLit(o), flickering: !!stoveOff } : null; },
    tvWash: id => { const t = svc.thingFor(id); return t && t.dyn.lamp ? { on: tvOn(t), running: false, glow: t.dyn.lamp.userData.glow || 0, led: t.dyn.led ? t.dyn.led.userData.glow || 0 : 0 } : null; },
    dial: id => { const t = svc.thingFor(id); return t && t.dyn.dial ? { text: t.dyn.dial.userData.text || meterText(val(t)), value: val(t) } : null; },
    chimneyObstacle: () => ({ id: obstacleId, registered: !!obstacleId, box: fl ? { axis: fl.axis, roofZ: fl.roofSurfaceZ, topZ: fl.capZ } : null, reRegister: () => { obstacleId = null; obstacle(); return obstacleId; }, forget: () => { obstacleId = null; } }),
    dish: () => INFO.dish || null,
    use: id => { const t = svc.thingFor(id); if (t && USE.has(t.d.type) && t.hasState) return app.toggleState(t.id); return null; },
  };
}
