// The garden weather station: what its parts do. The drawings are in fixtures-things.js, the supply logic (which reading is available) is the page's own supply mechanism
// (systems.js: rule-reading-available of the data = the blocking states of data-logger, sensor-connection, net-switch and router), the numbers come from the weather source.
// It is a VIRTUAL instrument: it has no data of its own, it shows the weather source's values for the site, wind corrected for height (data: services.weatherStation.wind,
// u(2.5 m) = u(10 m) x 0.761). The page says so wherever a reading is shown.
//   the cups spin at  omega = wind(2.5 m) / cupRadius x 0.3  (data: drawingHints.anemometer.spin), the vane turns to the direction the wind comes FROM (+ the site's north azimuth:
//   true north is 50 degrees from model +Y), both smoothly and only while the page animates (the scenery `animate` flag) and the wind is not zero; with no weather active they rest;
//   the rain gauge fills with the day's rain up to now (app.weather.day()), the logger's LED is green (all sensors connected and live), amber (a sensor is not) or off (no power);
//   each sensor connector has a plug that can be pulled out and put back (click, use key, context menu: the state `connected` / `disconnected`), with a short animation.
// app.station = { available(id), reading(id), wind(), heading(), spin(), rain(), plug(id) ... } ; the readings are registered with app.readings (cards and the inspector) and
// written into the station's state variables (ws-*) through app.statevars.
import { app } from './app.js';
import { t, lang } from './i18n.js';
import { poseDyn } from './fixtures-things.js';

const rad = d => d * Math.PI / 180, cl = (v, a, b) => Math.min(b, Math.max(a, v));
const GREEN = '#35e07a', AMBER = '#ffb020';
const VAR = { 'ws-temperature': 'ws-air-temperature', 'ws-humidity': 'ws-relative-humidity', 'ws-pressure': 'ws-air-pressure', 'ws-anemometer': 'ws-wind-speed', 'ws-vane': 'ws-wind-direction', 'ws-pyranometer': 'ws-global-irradiance', 'ws-rain-gauge': 'ws-precipitation-rate' };

export function initStation(svc, data) {
  const S = data.services && data.services.weatherStation; if (!S) return null;
  const th = id => svc.thingFor(id), dyn = id => (th(id) ? th(id).dyn : {});
  const hf = S.wind ? S.wind.factorFrom10mTo2_5m : 0.761, hfUp = S.wind ? S.wind.factorFrom2_5mTo10m : 1.313;
  const cupR = (S.drawingHints && S.drawingHints.anemometer && S.drawingHints.anemometer.cupRadiusM) || 0.1;
  const north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
  const W = () => app.weather;
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate && !sc.still) && !red && !document.hidden; };
  const now = () => { const w = W(); if (!w || !w.active || !w.active()) return null; try { return w.now(); } catch { return null; } };

  // ---------- what the station would see ----------
  const sensors = S.sensors.map(s => s.id);
  if (app.modelStates) app.modelStates.push(id => sensors.includes(id));   // the reading flags (yes/no) follow the supply of each sensor: the station sets them, nobody else
  const available = id => { const x = th(id); return !!(x && x.live); };
  const why = id => {
    const x = th(id), c = S.sensors.find(s => s.id === id), conn = c && c.connector && th(c.connector);
    if (conn && app.getState(conn.id) === 'disconnected') return t('No signal: {name} is not connected', { name: svc.names.thing(id) });
    const w = svc.names.why(id); return w ? t('No signal: {why}', { why: w.text }) : t('No signal');
  };
  // the value each sensor would read now (null: no weather source active)
  function values() {
    const w = now(); if (!w) return null;
    return { 'ws-temperature': w.T, 'ws-humidity': w.RH, 'ws-pressure': w.pressure, 'ws-anemometer': w.wind * hf, 'ws-vane': w.windDir, 'ws-pyranometer': w.GHI, 'ws-rain-gauge': w.precip || 0 };
  }
  // rain collected from midnight to now (mm): the day's precipitation (mm per hour, 15-minute steps) up to the page's time
  function rain() {
    const w = W(); if (!w || !w.active || !w.active() || !app.sun) return 0;
    const g = app.sun.get(); let d; try { d = w.day(g.date, { stepMinutes: 15 }); } catch { return 0; }
    let mm = 0, prev = 0; for (const p of d) { if (p.h > g.time + 1e-6) break; mm += (p.precip || 0) * 0.25; prev = p.h; }
    return +mm.toFixed(2);
  }
  let spinNow = 0, heading = 0, target = 0, rotA = 0;
  const speed = () => { const w = now(); return w ? w.wind * hf : 0; };
  const omega = () => speed() / cupR * 0.3;   // rad/s
  const bearing = () => { const w = now(); return w ? rad(w.windDir + north()) : null; };   // the model bearing the wind comes from, clockwise from +Y
  const headingOf = b => -b;                                                                  // rotation.z of the vane part in its node's frame (node frame: +x = model +y)

  // ---------- the moving parts ----------
  const anem = () => dyn('ws-anemometer').rotor, vane = () => dyn('ws-vane').rotor;
  let off = null, last = 0;
  function step(dt) {
    const a = anem(), v = vane(); let moving = false;
    const om = omega(), w = animOk() ? om : 0; spinNow = w;
    if (a && w > 1e-3) { a.rotation.z = (a.rotation.z + w * dt) % (Math.PI * 2); poseDyn(a); moving = true; }
    const b = bearing();
    if (v && b != null) { target = headingOf(b); let d = target - v.rotation.z; d = Math.atan2(Math.sin(d), Math.cos(d)); if (Math.abs(d) > 5e-4) { v.rotation.z += d * (1 - Math.exp(-dt * 3.5)); poseDyn(v); moving = true; } }
    if (moving) app.requestRender();
    return moving;
  }
  function settle() {   // not animating: the vane stands at the wind, the rotor where it is
    const v = vane(), b = bearing(); if (v && b != null) { const z = headingOf(b); if (Math.abs(v.rotation.z - z) > 1e-4) { v.rotation.z = z; poseDyn(v); app.requestRender(); } }
  }
  function sync() {
    if (animOk() && now() && !off) off = app.addTicker(dt => { const m = step(Math.max(0, dt)); if (!m || !animOk() || !now()) { off = null; return false; } }, { fps: 20 });
    else if (!animOk()) settle();
  }
  // the rain gauge: the water in its tube (0..20 mm)
  function gauge() { const m = dyn('ws-rain-gauge').water; if (!m) return; const h = cl(rain() / 20, 0.001, 1) * 0.12; if (Math.abs(m.scale.z - h) > 1e-4) { m.scale.z = h; poseDyn(m); app.requestRender(); } }

  // ---------- the sensor connectors: plug in, pull out ----------
  const plugs = new Map();   // connector id -> {u, to, off}
  function poseConn(id, u) {
    const d = dyn(id), p = d.plug, tl = d.tail; if (!p || !tl) return;
    const L = 0.16 * u, th = 0.3 * u * (id.length % 2 ? 1 : -1);
    p.position.set(0, -Math.sin(th) * L, -Math.cos(th) * L + 0.003 * (1 - u)); p.rotation.set(Math.PI * u + th * 0, 0, 0);
    tl.visible = u > 0.02; tl.position.set(0, 0, -0.04 * (1 - u)); tl.scale.set(1, 1, Math.max(0.001, L)); tl.rotation.set(th, 0, 0);
    poseDyn(p); poseDyn(tl);
  }
  function plugTo(id, free, instant) {
    let r = plugs.get(id); if (!r) plugs.set(id, r = { u: free ? 1 : 0, off: null });
    const to = free ? 1 : 0;
    if (instant) { r.u = to; poseConn(id, to); app.requestRender(); return; }
    if (r.off) { r.off(); r.off = null; }
    r.off = app.addTicker(dt => { const d = to - r.u; r.u += Math.sign(d) * Math.min(Math.abs(d), Math.max(0, dt) / 0.5); poseConn(id, r.u); if (Math.abs(to - r.u) < 1e-4) { r.off = null; return false; } }, { fps: 30 });
  }
  const connectors = S.connectors.map(c => c.id);
  connectors.forEach(id => { const free = app.getState(id) === "disconnected"; plugs.set(id, { u: free ? 1 : 0, off: null }); poseConn(id, free ? 1 : 0); });
  app.on('state', e => { if (connectors.includes(e.id)) { plugTo(e.id, e.state === 'disconnected', false); } });
  app.on('interact', e => { const x = th(e.id); if (x && x.d.type === 'sensor-connection') app.toggleState(e.id); });

  // ---------- availability -> the sensors' own state (reading-available), the logger's LED ----------
  let busy = false;
  function syncSensors() {
    if (busy) return; busy = true;
    try { for (const id of sensors) { const x = th(id); if (x && x.hasState) { const want = x.live ? 'yes' : 'no'; if (app.getState(id) !== want && app.states(id).includes(want)) app.setState(id, want); } } } finally { busy = false; }
    const lg = th(S.logger), lamp = lg && lg.dyn.lamp;
    if (lamp) { const all = sensors.filter(id => id !== 'ws-pressure').every(id => available(id)), c = all ? GREEN : AMBER, pr = lamp.userData.mats; if (pr.glowColor !== c) { pr.glowColor = c; if (lamp.userData.glow > 0) svc.refresh(lg); } }
  }

  // ---------- numbers into the state variables, readings ----------
  const SV = () => app.statevars;
  function publish() {
    const v = values(), sv = SV(); if (!sv || !v) return;
    for (const id of sensors) { const vid = VAR[id]; if (!vid || !available(id)) continue; let x = v[id]; if (id === 'ws-anemometer') x = x * hfUp; try { sv.writeSim(vid, [[id, x]]); } catch { /* the variable may be absent in older data */ } }
  }
  const labelOf = id => svc.names.thing(id);
  const VIRTUAL = () => t('Virtual instrument: the values of the weather source for the site (wind corrected for height), not a measurement');
  const fmtV = (id, x) => { const sv = S.sensors.find(s => s.id === id), u = { 'ws-temperature': '°C', 'ws-humidity': '%', 'ws-pressure': 'hPa', 'ws-anemometer': 'm/s', 'ws-vane': '°', 'ws-pyranometer': 'W/m²', 'ws-rain-gauge': 'mm/h' }[id]; const d = id === 'ws-vane' || id === 'ws-pyranometer' || id === 'ws-humidity' ? 0 : 1; return Number(x).toFixed(d) + ' ' + u; };
  const chip = (key, label, get) => ({ kind: 'chip', key, label, get });
  const seriesFor = id => {
    const out = [], v = values(), sv = SV(), vid = VAR[id];
    out.push(chip('virtual|' + id, t('Source'), () => ({ text: VIRTUAL(), tone: 'off' })));
    if (!v) { out.push(chip('nosrc|' + id, t('Reading'), () => ({ text: t('No weather source is active'), tone: 'off' }))); return out; }
    if (!available(id)) { out.push(chip('avail|' + id, t('Reading'), () => ({ text: why(id), tone: 'bad' }))); return out; }
    if (sv && vid) { try { const vr = sv.variable(vid); out.push({ kind: 'gauge', key: 'v|' + vid + '|' + id, vid, tid: id, v: vr, temp: vr.unit === 'DEG_C', label: sv.names.variable(vid), primary: false, room: null, get: () => sv.getValue(vid, id) }); } catch { /* none */ } }
    if (id === 'ws-anemometer') out.push(chip('h|' + id, t('Measured at 2.5 m'), () => ({ text: fmtV(id, speed()), tone: 'on' })));
    if (id === 'ws-rain-gauge') out.push(chip('rain|' + id, t('Collected today'), () => ({ text: rain().toFixed(1) + ' mm', tone: 'on' })));
    return out;
  };
  function provide() {
    if (!app.readings || !app.readings.register) return;
    for (const id of sensors) app.readings.register({ id, type: 'device', name: () => labelOf(id), series: () => seriesFor(id) });
    app.readings.register({ id: 'ws-station', type: 'device', name: () => t('Weather station'), series: () => {
      const v = values(), out = [chip('virtual|ws', t('Source'), () => ({ text: VIRTUAL(), tone: 'off' }))];
      for (const id of sensors) out.push(chip('st|' + id, labelOf(id), () => { const vv = values(); return !vv ? { text: t('No weather source is active'), tone: 'off' } : available(id) ? { text: fmtV(id, id === 'ws-anemometer' ? speed() : vv[id]), tone: 'on' } : { text: why(id), tone: 'bad' }; }));
      return out; } });
  }
  if (app.readings && app.readings.register) provide(); else app.on('readings-ready', provide);

  // ---------- events ----------
  const onWx = () => { sync(); gauge(); publish(); };
  for (const ev of ['weather', 'time', 'site', 'scenery', 'ready']) app.on(ev, onWx);
  app.on('svclive', () => { syncSensors(); publish(); });
  document.addEventListener('visibilitychange', sync);
  syncSensors(); settle(); gauge();
  app.station = {
    data: S, factor: hf, available, why, values, speed, rain, omega, bearing,
    heading: () => { const v = vane(); return v ? v.rotation.z : 0; },
    // the compass heading (clockwise from model +Y) the vane head points to, read from the pose: what the check compares with the wind's direction
    vaneBearing: () => { const v = vane(); return v ? ((-v.rotation.z) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) : 0; },
    rotor: () => { const a = anem(); return a ? a.rotation.z : 0; }, spinning: () => spinNow > 1e-3 && !!off,
    plug: id => { const r = plugs.get(id); return r ? { u: r.u, free: r.u > 0.5, moving: !!r.off } : null; },
    sensors: () => sensors.map(id => ({ id, available: available(id), reason: available(id) ? null : why(id), value: (values() || {})[id] ?? null })),
    virtual: true, heightFactor: h => Math.log(h / 0.03) / Math.log(10 / 0.03),
    sync: onWx,
  };
  return app.station;
}
