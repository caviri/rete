// The hotbar and the handheld instruments of first person (walk.js).
//
// Nine square slots at the bottom of the 3D view, like a game's hotbar: 1 is the HAND (what first person always did: left click uses, right
// click is the context menu), 2 to 9 are instruments held in the right hand as a 3D model whose screen can be read; a second page (Tab) has
// the rest. The instruments read the page's own models (tool-samples.js says where each number comes from and which are simulated).
//
// Input (only in first person, never while typing in a field):
//   1-9        select the slot of the page shown            wheel, [ and ]   previous / next tool (the wheel is free in first person)
//   Tab        the other page of the hotbar                 click or tap on a slot (mouse free, touch) selects it
//   left click uses the tool (at the crosshair, or at the cursor with the mouse free); the value freezes with a tick, leaves a marker in the
//              world, goes to the log and to the Measurements list ("hand": as before)
//   right button HELD (more than 200 ms) zooms: the field of view eases from 70 to 28 degrees, the mouse slows down with it, the instrument moves
//              up and a reading appears at the crosshair; released: 70 exactly. The bare hand zooms the same way (no reading). A short right CLICK is still the context menu (contextmenu.js asks rightHold()).
//              Touch: the zoom button next to the hotbar, held.
//   R          the laser meter's function (length, continuous, area, height); with the wheel while zoomed
//   F          the flashlight toggles on click like the others.
// The held item is a small scene of its own drawn after the main one (own camera, depth cleared), so it never clips into a wall: costs one
// extra render call of about 8 draw calls, drawn in the same frame as the main scene and only then (a still view draws nothing).
//
// app.tools = { list(), select(idOrIndex), selected(), use(o?), zoom(bool), measurements(), clearMarkers(), register(def), setRadiationModel(fn),
//   setEnabled(b), enabled(), visible(), holding(), sample(id, o?), screen(), page(n?), panel(b?), laserMode(m?), clearMeasurements(), bounds(), ... }, event 'tool'.
// A tool definition: { id, labels: {en, es, de}, desc: () => text, icon: 'svg path', model: kind | (() => {group, screen, glow}), page?: 1|2, aim?: bool,
//   sample(ctx) -> reading, screen(reading, state, ctx) -> screen model, use(reading, state, ctx) -> {value, unit, text, ...} | {partial, note} | null }.
import * as THREE from 'three';
import { app } from './app.js';
import { t, L, lang, fmtNum } from './i18n.js';
import { ui, saveUi, rect3d } from './shared.js';
import { buildModel, drawScreen, screenText } from './tool-models.js';
import * as S from './tool-samples.js';
import * as PL from './placed-tools.js';
import * as TC from './thermalcam.js';
import { wheelIntent, pinchFov } from './mouse-look.js';   // a trackpad scroll or pinch is first person's (walk.js), not the hotbar's

const V3 = THREE.Vector3;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ease = k => k * k * (3 - 2 * k);
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const coarse = () => { try { return matchMedia('(pointer:coarse)').matches; } catch { return false; } };
const isTyping = () => { const a = document.activeElement; return !!(a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable)); };
const nf = (v, d = 1) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const FLASH_I = 6, HOLD_MS = 200, FOV_ZOOM = 28, FOV_WALK = 70, ZOOM_S = 0.18, RAISE_FILL = 0.82;

const icon = d => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  hand: '<path d="M8 12V5.5a1.5 1.5 0 0 1 3 0V11M11 10V4.5a1.5 1.5 0 0 1 3 0V11M14 10.5V6a1.5 1.5 0 0 1 3 0v7.5c0 4-2.5 6.5-6 6.5-2.5 0-4-1-5.2-3L4 13.5a1.5 1.5 0 0 1 2.4-1.7L8 13.5"/>',
  ir: '<path d="M3 9h12l3 2v3H8l-1 5H4l1-5H3z"/><path d="M19 7l2-2M20 11h2M19 15l2 2"/>',
  air: '<rect x="4" y="3" width="16" height="18" rx="2.5"/><path d="M8 8h8M8 12h5M8 16h8"/>',
  laser: '<path d="M3 12h12"/><path d="M15 9l6 3-6 3z"/><path d="M3 8v8M6 10v4"/>',
  lux: '<circle cx="12" cy="12" r="4"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>',
  multi: '<rect x="6" y="3" width="12" height="18" rx="2"/><circle cx="12" cy="14" r="3"/><path d="M9 7h6"/>',
  scan: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/><circle cx="16" cy="8" r="1.4"/>',
  geiger: '<rect x="4" y="9" width="12" height="10" rx="2"/><path d="M16 14h5M7 13l2 2 2-4 2 4"/>',
  flash: '<path d="M7 3h10l-2 6H9z"/><path d="M9 9h6v11a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1z"/><path d="M12 13v2"/>',
  anemo: '<path d="M12 12m-1.5 0a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0"/><path d="M12 10.5V3M13.3 12.8l6.5 3.7M10.7 12.8l-6.5 3.7"/>',
  level: '<rect x="2" y="9" width="20" height="6" rx="1.5"/><circle cx="12" cy="12" r="1.6"/><path d="M8 9v2M16 9v2"/>',
  clamp: '<path d="M8 21V10a4 4 0 1 1 8 0v11"/><path d="M8 14h8"/>',
  water: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  moisture: '<path d="M12 3s5 5.5 5 9.5a5 5 0 0 1-10 0C7 8.5 12 3 12 3z"/><path d="M12 21v-4"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  zoom: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M11 8v6M8 11h6"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  tcam: '<rect x="3" y="8" width="18" height="11" rx="2"/><circle cx="12" cy="13.5" r="3"/><path d="M8 8l1.2-2.5h5.6L16 8M18.5 11h.01M3 4l2 2M21 4l-2 2"/>',
};

// ---------- state ----------
const T = {
  enabled: ui.toolsOff !== true, tools: [], sel: 0, page: 1, zoomK: 0, zoomWant: false, rightDown: null, sound: false,
  hist: new Map(), last: null, lastKey: '', frozen: null, measurements: [], markers: [], laserMode: 'length',
  held: null, heldId: null, anim: null, bob: 0, amp: 0, sway: 0, lastPos: null, lastYaw: 0, ticking: false, flash: { on: false }, geigerOff: null, ready: false, panelOpen: false,
};
try { const s = sessionStorage.getItem('reteBuilding.tool'); if (s != null) T.sel = Math.max(0, +s | 0); } catch { /* no storage */ }
const st = id => { let s = T.st.get(id); if (!s) { s = {}; T.st.set(id, s); } return s; };
T.st = new Map();
const def = id => T.tools.find(x => x.id === id);
const name = d => L(d.labels);
const selDef = () => T.tools[T.sel] || T.tools[0];
const walking = () => app.mode === 'walk' && app.walk && app.walk.active;
const layoutSingle = () => !(app.viewport && app.viewport.getLayout && app.viewport.getLayout() === 'quad');
const visible = () => T.enabled && T.ready && walking() && layoutSingle();
const holding = () => visible() && selDef() && selDef().id !== 'hand';
const canZoom = () => visible();   // the held right button zooms with the bare hand too (a look closer), not only with an instrument

// ---------- the tool definitions ----------
const first = r => (r && r.lines && r.lines[0]) || '';
function std(r, d, extra = {}) {
  const hist = T.hist.get(d.id) || [];
  return { title: name(d), big: r.big ?? '--', unit: r.unit || '', level: r.level, lines: (r.lines || []).slice(0, 2), status: r.status || '', tag: r.tag || '', spark: hist.length > 2 ? hist : null, ...extra };
}
const LASER_MODES = ['length', 'continuous', 'area', 'height'];
const laserModeName = m => ({ length: t('length'), continuous: t('continuous'), area: t('area'), height: t('height') })[m];
const dist3 = (a, b) => new V3(...a).distanceTo(new V3(...b));
const BUILTIN = [
  { id: 'hand', labels: { en: 'Hand', es: 'Mano', de: 'Hand' }, icon: ICONS.hand, model: null, desc: () => t('Interact: click uses what is under the crosshair, right click opens the context menu'), sample: () => null, screen: () => null, use: () => null },
  { id: 'ir', labels: { en: 'Infrared thermometer', es: 'Termómetro infrarrojo', de: 'Infrarotthermometer' }, icon: ICONS.ir, model: 'ir', aim: true, dot: true,
    desc: () => t('Surface temperature at the crosshair from the thermal model: room air, U value and surface resistances (EN ISO 6946); emissivity 0.95; a water heater reads its set point, the sky the outdoor air'),
    sample: S.SAMPLERS.ir, screen: (r, d) => std(r, d), use: r => (r.value != null ? { value: r.value, unit: r.unit, text: r.big + ' ' + r.unit } : null) },
  { id: 'air', labels: { en: 'Air quality meter', es: 'Medidor de calidad del aire', de: 'Luftqualitätsmesser' }, icon: ICONS.air, model: 'air',
    desc: () => t('Air temperature, humidity and CO₂ of the room you stand in, from its state variables; outdoors the weather and an assumed 420 ppm of CO₂'),
    sample: S.SAMPLERS.air, screen: (r, d) => ({ title: name(d), big: r.big ?? '--', unit: r.unit, rows: r.rows, status: r.status, tag: r.tag, level: r.level }), use: r => (r.value != null ? { value: r.value, unit: r.unit, text: (r.rows || []).map(x => x[0] + ' ' + x[1]).join(' · ') } : null) },
  { id: 'laser', labels: { en: 'Laser distance meter', es: 'Medidor láser de distancia', de: 'Laser-Entfernungsmesser' }, icon: ICONS.laser, model: 'laser', aim: true, line: true,
    desc: () => t('Distance to the surface at the crosshair, no reach limit. Click stores a point: two points give a length, three an area. R or the wheel while zoomed: length, continuous, area, height'),
    sample: S.SAMPLERS.laser, screen: laserScreen, use: laserUse },
  { id: 'lux', labels: { en: 'Lux meter', es: 'Luxómetro', de: 'Luxmeter' }, icon: ICONS.lux, model: 'lux',
    desc: () => t('Illuminance on a plane facing where you look, ESTIMATED from the sun and sky model, the daylight factor of the room and the lit lamps (100 lm/W)'),
    sample: S.SAMPLERS.lux, screen: (r, d) => std(r, d), use: r => (r.value != null ? { value: r.value, unit: 'lx', text: r.big + ' lx' } : null) },
  { id: 'multi', labels: { en: 'Multimeter', es: 'Multímetro', de: 'Multimeter' }, icon: ICONS.multi, model: 'multi', aim: true, dot: true,
    desc: () => t('Aim at a socket, switch, light, breaker or cable: 230 V when it is live in the supply logic, 0 V with the reason; the circuit, its breaker, the rated current; the PV strings in DC'),
    sample: S.SAMPLERS.multi, screen: (r, d) => std(r, d, { unit: r.unit }), use: r => (r.value != null || r.big !== '--' ? { value: r.value, unit: r.unit, text: r.big + (r.unit ? ' ' + r.unit : '') + (r.why ? ' (' + r.why + ')' : '') } : null) },
  { id: 'scan', labels: { en: 'Wall scanner', es: 'Detector de pared', de: 'Wandscanner' }, icon: ICONS.scan, model: 'scan', aim: true, ghost: true,
    desc: () => t('Shows what lies inside the wall, floor or ceiling around the aim point (radius 45 cm): cables (live in red), pipes (water blue), underfloor loops and structural members, on its screen and as a ghost in the world'),
    sample: S.SAMPLERS.scan, screen: (r, d) => ({ title: name(d), kind: 'scan', scan: r.scan, status: r.status, big: r.big, lines: r.lines, tag: r.tag }), use: r => (r.scan ? { value: r.value, unit: '', text: scanText(r) } : null) },
  { id: 'geiger', labels: { en: 'Geiger counter', es: 'Contador Geiger', de: 'Geigerzähler' }, icon: ICONS.geiger, model: 'geiger', continuous: true,
    desc: () => t('SIMULATED: the page has no radiation data. Natural background of about 0.1 µSv/h, higher on the ground floor and near masonry, with counting noise; a visual tick, sound optional (off)'),
    sample: S.SAMPLERS.geiger, screen: (r, d) => std(r, d, { bar: clamp(r.cpm / 40, 0, 1), dots: r.cpm ? 1 : 0 }), use: r => ({ value: r.value, unit: 'µSv/h', text: r.big + ' µSv/h · ' + r.cpm + ' cpm (' + t('simulated') + ')' }) },
  { id: 'flash', labels: { en: 'Flashlight', es: 'Linterna', de: 'Taschenlampe' }, icon: ICONS.flash, model: 'flash', noSample: true,
    desc: () => t('A spot light from the hand: click toggles it. Useful at night and in x-ray; the battery is not simulated'),
    sample: () => ({ ok: true, big: '', value: null }), screen: () => null, use: () => { setFlash(!T.flash.on); return { partial: true, note: T.flash.on ? t('Flashlight on') : t('Flashlight off') }; } },
  // the second page
  { id: 'anemo', page: 2, labels: { en: 'Anemometer', es: 'Anemómetro', de: 'Windmesser' }, icon: ICONS.anemo, model: 'anemo', desc: () => t('Wind speed and direction of the weather outdoors; indoors the air is taken as still'), sample: S.SAMPLERS.anemo, screen: (r, d) => std(r, d), use: r => (r.value != null ? { value: r.value, unit: 'm/s', text: r.big + ' m/s' } : null) },
  { id: 'level', page: 2, labels: { en: 'Laser level', es: 'Nivel láser', de: 'Laserwaage' }, icon: ICONS.level, model: 'level', aim: true, dot: true, desc: () => t('Out of plumb of a wall or out of level of a floor or ceiling, from the normal of the surface at the crosshair'), sample: S.SAMPLERS.level, screen: (r, d) => std(r, d), use: r => (r.value != null ? { value: r.value, unit: '°', text: r.big + ' °' } : null) },
  { id: 'clamp', page: 2, labels: { en: 'Clamp meter', es: 'Pinza amperimétrica', de: 'Zangenmessgerät' }, icon: ICONS.clamp, model: 'clamp', aim: true, dot: true, desc: () => t('Aim at a cable run: the rated current of the lit lights and appliance sockets downstream of it'), sample: S.SAMPLERS.clamp, screen: (r, d) => std(r, d), use: r => (r.value != null ? { value: r.value, unit: 'A', text: r.big + ' A' } : null) },
  { id: 'water', page: 2, labels: { en: 'Water gauge', es: 'Manómetro de agua', de: 'Wassermesser' }, icon: ICONS.water, model: 'water', aim: true, desc: () => t('Aim at a tap, valve or pipe: open or closed, whether water can flow. Pressure is not modelled'), sample: S.SAMPLERS.water, screen: (r, d) => std(r, d), use: r => (r.big !== '--' ? { value: r.value, unit: r.unit || '', text: r.unit ? r.big + ' ' + r.unit : r.big } : null) },   // a unit only where the sampler has one (the pool draining plant: m³/h, l)
  { id: 'moisture', page: 2, labels: { en: 'Moisture meter', es: 'Higrómetro de suelo', de: 'Feuchtemesser' }, icon: ICONS.moisture, model: 'moisture', desc: () => t('Ground wetness of the weather outdoors; indoors always dry (simulated)'), sample: S.SAMPLERS.moisture, screen: (r, d) => std(r, d), use: r => (r.big !== '--' ? { value: r.value, unit: r.unit, text: r.big + (r.unit ? ' ' + r.unit : '') } : null) },
  { id: 'thermalcam', page: 2, raise: true, labels: { en: 'Thermal camera', es: 'Cámara térmica', de: 'Wärmebildkamera' }, icon: ICONS.tcam, model: 'thermalcam',
    desc: () => t('A 160 × 120 false-colour picture of surface temperatures from the thermal model (30° × 23°), ESTIMATED, not measured: windows at their glass temperature, hot devices at their data or typical temperature, no sun boost outdoors. R palette, G lock the range, V full view, click freezes a snapshot'),
    sample: TC.sample, screen: (r, d) => TC.screenModel(r, d, name(d)), use: TC.use },
];
function scanText(r) { const s = r.scan; return t('{a} runs, {b} loops, {c} members', { a: s.runs.length, b: s.loops.length, c: s.members.length }) + (s.runs.length ? ': ' + s.runs.slice(0, 3).map(x => x.id).join(', ') : ''); }

// the laser meter: length, continuous, area, height
function laserScreen(r, d, ctx) {
  const s = st('laser'), pts = s.pts || [], m = T.laserMode, sm = std(r, d, { title: name(d) + ' · ' + laserModeName(m) });
  if (m === 'length' || m === 'area') {
    const done = pts.length, need = m === 'area' ? 3 : 2;
    sm.lines = [t('point {n} of {m}: aim and click', { n: Math.min(done + 1, need), m: need })];
    if (done >= 1 && r.point) sm.lines.push(t('from the last point {d}', { d: S.lengthParts.big(dist3(pts[done - 1], r.point)) + ' ' + S.lengthParts.unit() }));
  } else if (m === 'height') {
    const hw = S.heightWidth(ctx.eye, ctx.dir); s.hw = hw;
    sm.big = hw.height != null ? S.lengthParts.big(hw.height) : '--'; sm.lines = [hw.width != null ? t('width {w} · area {a}', { w: S.lengthParts.big(hw.width) + ' ' + S.lengthParts.unit(), a: nf(hw.height * hw.width, 1) + ' m²' }) : t('no walls in reach'), t('floor to ceiling through the eye')];
  } else sm.lines = [t('live: click logs the value')];
  return sm;
}
function laserUse(r, s, ctx) {
  const m = T.laserMode; s.pts = s.pts || [];
  if (m === 'continuous') return r.value != null ? { value: r.value, unit: 'm', text: r.big + ' ' + r.unit } : null;
  if (m === 'height') { const hw = S.heightWidth(ctx.eye, ctx.dir); if (hw.height == null) return null; return { value: hw.height, unit: 'm', text: t('height {h} · width {w}', { h: S.lengthParts.big(hw.height) + ' ' + S.lengthParts.unit(), w: hw.width != null ? S.lengthParts.big(hw.width) + ' ' + S.lengthParts.unit() : '--' }), extra: { width: hw.width, area: hw.width != null ? hw.height * hw.width : null } }; }
  if (!r.point) return null;
  s.pts.push(r.point); addMarker(r.point, null, '#ff3b30');
  const need = m === 'area' ? 3 : 2;
  if (s.pts.length < need) return { partial: true, note: t('Point {n} stored', { n: s.pts.length }) };
  const a = s.pts; s.pts = [];
  if (m === 'length') { const d = dist3(a[0], a[1]); return { value: d, unit: 'm', text: S.lengthParts.big(d) + ' ' + S.lengthParts.unit(), point: a[1] }; }
  const w = dist3(a[0], a[1]), h = dist3(a[1], a[2]);
  return { value: w * h, unit: 'm²', text: nf(w * h, 2) + ' m² (' + S.lengthParts.big(w) + ' × ' + S.lengthParts.big(h) + ' ' + S.lengthParts.unit() + ')', point: a[2], extra: { w, h } };
}

// ---------- sampling ----------
function aimOpts() {   // the crosshair, or the cursor with the mouse free
  const w = app.walk && app.walk.state;
  if (w && w.free && w.ptr) { const r = rect3d(app.renderer.domElement); return { ndc: { x: ((w.ptr[0] - r.left) / r.width) * 2 - 1, y: -(((w.ptr[1] - r.top) / r.height) * 2 - 1) } }; }
  return null;
}
function makeCtx(d, o) {
  const r = S.ray(o || aimOpts() || {});
  const c = app.camera; c.updateMatrixWorld(true);
  const eye = o && o.origin ? new V3(...o.origin) : c.position.clone();
  const look = o && (o.dir || o.point || o.ndc) ? r.dir : c.getWorldDirection(new V3());
  return { ray: r, eye, dir: look, hit: d.aim ? S.cast(r.origin, r.dir, 80) : null, hand: true };
}
function sampleOf(d, o) {
  if (!d || d.id === 'hand') return null;
  const ctx = makeCtx(d, o); ctx.state = st(d.id);
  let r; try { r = d.sample(ctx); } catch (e) { r = { ok: false, big: '--', unit: '', lines: [String(e && e.message || e).slice(0, 40)], status: 'error', tag: '' }; console.warn('[tools]', d.id, e); }
  return { reading: r, ctx };
}
const needsThermal = new Set(['ir', 'air', 'lux', 'thermalcam']);

// ---------- the held item ----------
const heldScene = new THREE.Scene(), heldCam = new THREE.PerspectiveCamera(38, 1.6, 0.05, 5);
heldScene.add(new THREE.HemisphereLight(0xffffff, 0x556070, 1.6)); const heldSun = new THREE.DirectionalLight(0xffffff, 2.2); heldSun.position.set(-0.6, 1, 0.8); heldScene.add(heldSun);
const heldRoot = new THREE.Group(); heldScene.add(heldRoot);
const models = new Map();
function modelFor(d) {
  let m = models.get(d.id); if (m) return m;
  m = typeof d.model === 'function' ? d.model() : d.model ? buildModel(d.model) : null;
  if (m) { m.group.visible = false; heldRoot.add(m.group); }
  models.set(d.id, m || { group: null, screen: null }); return models.get(d.id);
}
function heldLight() {
  const sun = app.lastSun, day = sun ? sun.day : 1, k = 0.4 + 0.6 * day;
  heldScene.children[0].intensity = 1.6 * k; heldSun.intensity = 2.2 * k;
}
function poseHeld() {
  const d = selDef(), m = d && d.id !== 'hand' ? models.get(d.id) : null;
  heldRoot.children.forEach(c => { c.visible = false; });
  if (!m || !m.group || !visible()) { T.raiseK = 0; document.body.classList.remove('tool-raised'); return false; }
  const cv = app.renderer.domElement, aspect = cv.clientWidth / Math.max(1, cv.clientHeight);
  heldCam.aspect = aspect; heldCam.updateProjectionMatrix();
  const depth = 0.42, hh = Math.tan(heldCam.fov * Math.PI / 360) * depth, hw = hh * aspect;
  const sc = clamp(Math.min(1.1, hh / 0.15, hw / 0.25), 0.5, 1.1);
  const k = ease(T.zoomK), a = T.anim ? (T.anim.phase === 'lower' ? ease(clamp(T.anim.t, 0, 1)) : 1 - ease(clamp(T.anim.t, 0, 1))) : 0;
  const bob = reduced() ? 0 : T.amp, sx = Math.sin(T.bob) * 0.006 * bob, sy = Math.abs(Math.cos(T.bob)) * 0.008 * bob;
  const x = (hw * 0.45) * (1 - k * 0.4) + sx, y = -hh * (0.46 + 0.14 * k) + sy - a * 0.3;   // aiming: a little lower and nearer the middle, the reading is also at the crosshair
  m.group.visible = true; m.group.position.set(x, y, -depth); m.group.scale.setScalar(sc * (m.scale || 1));
  m.group.rotation.set((m.tilt ?? 0.95) + 0.05 * k, 0.1 * (1 - k) + T.sway * 0.5, -0.02 * (1 - k) + T.sway * 0.25);
  // raised to the face (a tool with `raise`, e.g. the camera): while the right button is held the body comes up to the eye, screen towards it, centred and large, in the
  // time of the zoom (T.zoomK), and goes back the same way. The scale makes the screen fill RAISE_FILL of the view height; the body's edges are around it.
  const kr = d.raise && m.raise ? ease(T.zoomK) : 0;
  T.raiseK = kr; document.body.classList.toggle('tool-raised', kr > 0.5);
  if (kr > 0) {
    const r = m.raise, dr = 0.16, hr = Math.tan(heldCam.fov * Math.PI / 360) * dr, s1 = clamp(RAISE_FILL * 2 * hr / r.h, 0.5, 4), s0 = m.group.scale.x, s = s0 + (s1 - s0) * kr;
    const g = m.group, p0 = g.position, rx = g.rotation.x + (Math.PI / 2 - g.rotation.x) * kr;
    g.rotation.set(rx, g.rotation.y * (1 - kr), g.rotation.z * (1 - kr)); g.scale.setScalar(s);
    // the screen's centre lands on the view axis: group origin = target - R * (s * c); R turns y into z (a quarter turn about x at kr = 1)
    const a = Math.PI / 2, c = r.c, qy = c[1] * Math.cos(a) - c[2] * Math.sin(a), qz = c[1] * Math.sin(a) + c[2] * Math.cos(a);
    const tx = -c[0] * s1, ty = -qy * s1, tz = -dr - qz * s1;
    g.position.set(p0.x + (tx - p0.x) * kr, p0.y + (ty - p0.y) * kr, p0.z + (tz - p0.z) * kr);
  }
  return true;
}
function drawHeld() {
  heldLight();
  if (!poseHeld()) return;
  const R = app.renderer, ac = R.autoClear, ar = R.info.autoReset, vp = R.getViewport(new THREE.Vector4()), sc = R.getScissorTest();
  R.autoClear = false; R.info.autoReset = false; R.setScissorTest(false); R.setViewport(0, 0, R.domElement.clientWidth, R.domElement.clientHeight);
  const c0 = R.info.render.calls, g0 = R.info.render.triangles; R.clearDepth(); R.render(heldScene, heldCam); T.heldCost = { calls: R.info.render.calls - c0, triangles: R.info.render.triangles - g0 };
  R.autoClear = ac; R.info.autoReset = ar; R.setViewport(vp); R.setScissorTest(sc);
}

// ---------- the world: laser dot and line, scanner ghost, markers, flashlight ----------
const world = new THREE.Group(); world.name = 'toolsWorld';
const dotMat = new THREE.MeshBasicMaterial({ color: 0xff2a20, toneMapped: false }), lineMat = new THREE.MeshBasicMaterial({ color: 0xff2a20, transparent: true, opacity: 0.85, toneMapped: false });
const dot = new THREE.Mesh(new THREE.SphereGeometry(1, 10, 8), dotMat), beam = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 6, 1, true), lineMat);
dot.visible = beam.visible = false; dot.renderOrder = beam.renderOrder = 11; world.add(dot, beam);
const MAXG = 700;
const ghostMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 6, 1, true), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthTest: false, toneMapped: false }), MAXG);
ghostMesh.visible = false; ghostMesh.renderOrder = 12; ghostMesh.frustumCulled = false; ghostMesh.count = 0; ghostMesh.userData.ghost = true; world.add(ghostMesh);
const ring = new THREE.Mesh(new THREE.RingGeometry(S.SCAN_R - 0.005, S.SCAN_R, 64), new THREE.MeshBasicMaterial({ color: 0x7fe3ff, transparent: true, opacity: 0.8, depthTest: false, side: THREE.DoubleSide, toneMapped: false }));
ring.visible = false; ring.renderOrder = 12; world.add(ring);
const markerGroup = new THREE.Group(); markerGroup.name = 'toolMarkers'; world.add(markerGroup);
let spot = null;
const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _c = new THREE.Color();
function setBeam(from, to) {
  const d = to.clone().sub(from), len = d.length(); if (len < 1e-3) { beam.visible = false; return; }
  T.beamEnds = [from.toArray(), to.toArray()];
  beam.position.copy(from).addScaledVector(d, 0.5); beam.scale.set(0.0022, len, 0.0022); beam.quaternion.setFromUnitVectors(new V3(0, 1, 0), d.normalize()); beam.visible = true;
}
function updateGhost(r, hit) {
  const sc = r && r.scan; if (!sc) { ghostMesh.visible = false; ring.visible = false; return; }
  const key = sc.point.map(v => v.toFixed(2)).join() + '|' + sc.runs.map(x => x.id + x.live).join();
  if (ghostMesh.userData.key === key) return; ghostMesh.userData.key = key;
  const p = new V3(...sc.point); let n = 0;
  for (const run of sc.runs) {
    const col = S.SCAN_COLOR(run), rad = clamp(run.d * 0.55, 0.006, 0.02);
    for (let i = 0; i + 1 < run.pts.length; i++) {
      const a = run.pts[i], b = run.pts[i + 1], len = a.distanceTo(b), pieces = Math.max(1, Math.ceil(len / 0.1));
      for (let k = 0; k < pieces && n < MAXG; k++) {
        const q0 = a.clone().lerp(b, k / pieces), q1 = a.clone().lerp(b, (k + 1) / pieces), mid = q0.clone().lerp(q1, 0.5);
        if (mid.distanceTo(p) > S.SCAN_R) continue;
        const dir = q1.clone().sub(q0), l = dir.length(); if (l < 1e-4) continue;
        _q.setFromUnitVectors(new V3(0, 1, 0), dir.normalize()); _s.set(rad, l * 1.02, rad); _m.compose(mid, _q, _s); ghostMesh.setMatrixAt(n, _m); ghostMesh.setColorAt(n, _c.set(col)); n++;
      }
    }
  }
  ghostMesh.count = n; ghostMesh.instanceMatrix.needsUpdate = true; if (ghostMesh.instanceColor) ghostMesh.instanceColor.needsUpdate = true;
  ghostMesh.visible = n > 0;
  ring.position.copy(p).addScaledVector(new V3(...sc.normal), 0.01); ring.quaternion.setFromUnitVectors(new V3(0, 0, 1), new V3(...sc.normal)); ring.visible = true;
  T.ghostN = n;
}
function labelTexture(text) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 80; const g = c.getContext('2d');
  g.fillStyle = 'rgba(8,16,24,.88)'; g.strokeStyle = '#7fe3ff'; g.lineWidth = 3; g.beginPath(); g.roundRect ? g.roundRect(3, 3, 250, 74, 14) : g.rect(3, 3, 250, 74); g.fill(); g.stroke();
  g.fillStyle = '#eaf6ff'; g.textAlign = 'center'; g.textBaseline = 'middle'; let s = 34; g.font = `700 ${s}px system-ui,sans-serif`; while (g.measureText(text).width > 232 && s > 12) { s -= 2; g.font = `700 ${s}px system-ui,sans-serif`; }
  g.fillText(text, 128, 42); const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; return tx;
}
function addMarker(point, text, color = '#7fe3ff') {
  const g = new THREE.Group(), p = new V3(...point);
  const d = new THREE.Mesh(new THREE.SphereGeometry(0.012, 10, 8), new THREE.MeshBasicMaterial({ color, toneMapped: false })); g.add(d);
  if (text) { const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: labelTexture(text), depthTest: false, transparent: true, toneMapped: false })); sp.scale.set(0.42, 0.131, 1); sp.position.set(0, 0, 0.1); sp.renderOrder = 13; g.add(sp); }
  g.position.copy(p); markerGroup.add(g); T.markers.push({ g, text, point, color });
  while (T.markers.length > 80) { const o = T.markers.shift(); markerGroup.remove(o.g); o.g.traverse(x => { if (x.material) { if (x.material.map) x.material.map.dispose(); x.material.dispose(); } if (x.geometry) x.geometry.dispose(); }); }
  app.requestRender();
}
export function clearMarkers() { for (const o of T.markers) { markerGroup.remove(o.g); o.g.traverse(x => { if (x.material) { if (x.material.map) x.material.map.dispose(); x.material.dispose(); } if (x.geometry) x.geometry.dispose(); }); } T.markers.length = 0; for (const s of T.st.values()) if (s.pts) s.pts = []; app.requestRender(); return 0; }
// The spot light is made when the flashlight is first held: a new light changes the shader programs of every material (scene.js keeps its lights fixed so that they stay the same), so it is not paid by a page that never takes the flashlight out.
function ensureSpot() { if (!spot) { spot = app.scene.userData.flashSpot || null; if (!spot) { spot = new THREE.SpotLight(0xfff1d0, 0, 20, 0.42, 0.6, 2); spot.castShadow = false; app.scene.add(spot, spot.target); } } return spot; }   // scene.js made it with the other lights
function setFlash(on) {
  if (on) ensureSpot();
  T.flash.on = !!on; if (spot) spot.intensity = on && selDef().id === 'flash' && visible() ? FLASH_I : 0;
  const m = models.get('flash'); if (m && m.glow) m.glow.material.color.set(on ? 0xfff4c8 : 0x6a6a55);
  app.requestRender(); app.emit('tool', { selected: selDef().id, flash: T.flash.on });
}
// The emitter of the held instrument in the world of the main scene: the lens of the model (held scene, own camera) is projected to the
// screen and taken back at 0.35 m in front of the main camera, so the beam leaves the lens as the user sees it and converges on the crosshair.
const _rc = new THREE.Raycaster();
function lensWorld(d) {
  const m = models.get(d.id); if (!m || !m.group || !poseHeld()) return null;
  m.group.updateMatrixWorld(true); heldCam.updateMatrixWorld(true);
  const p = m.group.localToWorld(new V3(...(m.lens || [0, 0, -0.09]))).project(heldCam);
  const c = app.camera; c.updateMatrixWorld(true); _rc.setFromCamera(new THREE.Vector2(p.x, p.y), c);
  const dir = _rc.ray.direction, fwd = c.getWorldDirection(new V3());
  return c.position.clone().addScaledVector(dir, 0.35 / Math.max(0.2, dir.dot(fwd)));
}
function updateWorld(d, rd, ctx) {
  const dotOn = visible() && d && (d.dot || d.line || d.ghost) && rd && rd.point;
  if (dotOn && !(d.ghost)) {
    const p = new V3(...rd.point), dist = Math.max(0.3, p.distanceTo(app.camera.position));
    dot.position.copy(p); dot.scale.setScalar(0.006 + 0.0035 * dist); dot.visible = true;
    if (d.line) { const from = lensWorld(d); if (from) setBeam(from, p); else beam.visible = false; } else beam.visible = false;
    T.pointer = { tool: d.id, point: p.toArray(), from: d.line ? beam.visible : false };
  } else if (visible() && d && d.line && ctx && ctx.ray) {   // nothing hit: the beam runs on along the aim ray, no dot
    const from = lensWorld(d); dot.visible = false;
    if (from) { setBeam(from, ctx.ray.origin.clone().addScaledVector(ctx.ray.dir, 60)); T.pointer = { tool: d.id, point: null, far: true }; } else beam.visible = false;
  } else { dot.visible = false; beam.visible = false; T.pointer = null; }
  if (d && d.ghost && visible()) updateGhost(rd, ctx && ctx.hit); else { ghostMesh.visible = false; ring.visible = false; ghostMesh.userData.key = ''; }
  if (spot) {
    const c = app.camera, on = T.flash.on && visible() && d && d.id === 'flash';
    if (on) { const right = new V3().setFromMatrixColumn(c.matrixWorld, 0), up = new V3().setFromMatrixColumn(c.matrixWorld, 1), fwd = c.getWorldDirection(new V3()); spot.position.copy(c.position).addScaledVector(right, 0.12).addScaledVector(up, -0.1); spot.target.position.copy(c.position).addScaledVector(fwd, 8); spot.target.updateMatrixWorld(); }
    const want = on ? FLASH_I : 0; if (spot.intensity !== want) spot.intensity = want;
  }
}

// ---------- the screen ----------
function histPush(id, v) { if (!Number.isFinite(v)) return; let h = T.hist.get(id); if (!h) { h = []; T.hist.set(id, h); } if (h[h.length - 1] !== v) { h.push(v); if (h.length > 28) h.shift(); } }
function currentScreen(d, r, ctx) {
  if (!d || !r) return null;
  const fr = T.frozen && performance.now() < T.frozen.until ? T.frozen : null;
  const sm = d.screen(fr ? fr.reading : r, d, ctx); if (!sm) return null;
  sm.frozen = !!fr; sm.title = sm.title || name(d);
  if (fr && fr.note) { sm.lines = [fr.note, ...(sm.lines || [])].slice(0, 2); }
  return sm;
}
function refresh(force) {
  const d = selDef(); if (!d || d.id === 'hand' || !visible()) { T.last = null; return null; }
  const m = modelFor(d), sres = d.noSample ? { reading: d.sample(), ctx: makeCtx(d) } : sampleOf(d);
  if (!sres) return null;
  const { reading: r, ctx } = sres; if (r && r.value != null) histPush(d.id, r.value);
  T.reading = r; T.ctx = ctx;
  updateWorld(d, r, ctx);
  if (d.id === 'flash') { if (m && m.glow) m.glow.material.color.set(T.flash.on ? 0xfff4c8 : 0x6a6a55); return r; }
  const sm = currentScreen(d, r, ctx);
  T.sm = sm;
  if (m && m.screen && sm) {
    const key = JSON.stringify([screenText(sm), sm.rev || 0, sm.bar != null ? Math.round(sm.bar * 20) : 0, sm.scan ? sm.scan.runs.map(x => x.id + x.live + x.dist.toFixed(2)).join() + (sm.scan.point ? sm.scan.point.map(v => v.toFixed(2)).join() : '') : '', sm.spark ? sm.spark.length + ':' + sm.spark[sm.spark.length - 1] : '', sm.dots, d.id]);
    if (force || key !== m.screen.key) { m.screen.key = key; drawScreen(m.screen, sm); m.screen.tex.needsUpdate = true; T.redraws = (T.redraws || 0) + 1; }
  }
  updateReticle(sm);
  return r;
}
function updateReticle(sm) {
  if (!ui$.reticle) return;
  const on = visible() && T.zoomK > 0.5 && sm && selDef().id !== 'hand' && selDef().id !== 'flash';
  ui$.reticle.hidden = !on; if (on) { const txt = (sm.big ?? '') + (sm.unit ? ' ' + sm.unit : ''); if (ui$.reticle.textContent !== txt) ui$.reticle.textContent = txt; }
}

// ---------- selection, use, zoom ----------
function persistSel() { try { sessionStorage.setItem('reteBuilding.tool', String(T.sel)); } catch { /* no storage */ } }
export function select(x) {
  const i = typeof x === 'number' ? x : T.tools.findIndex(d => d.id === x);
  if (i < 0 || i >= T.tools.length) throw new Error('No tool "' + x + '". Tools: ' + T.tools.map(d => d.id).join(', ') + '.');
  if (i === T.sel) { return selDef().id; }
  const prev = selDef(); T.sel = i; T.page = selDef().page || 1; persistSel();
  zoomTo(false, true); T.frozen = null;
  if (prev.id === 'flash' && spot) spot.intensity = 0;
  if (prev.id === 'thermalcam') TC.setOverlay(false);
  const d = selDef();
  if (d.id === 'flash') ensureSpot();
  if (d.id !== 'hand' && visible() && !reduced()) { T.anim = { phase: 'raise', t: 0 }; kick(); }
  if (needsThermal.has(d.id) && !(app.thermal && app.thermal.last && app.thermal.last())) S.ensureThermal().then(() => { if (selDef() === d) { refresh(true); app.requestRender(); } });
  syncBar(); flashName(); startGeiger(); refresh(true); app.requestRender();
  app.emit('tool', { selected: d.id, index: i });
  return d.id;
}
function cycle(n) { const l = T.tools.length; select((T.sel + n + l) % l); }
export function use(o) {
  const d = selDef();
  if (!d || d.id === 'hand' || !visible()) return null;
  if (PL.placing()) { const r = PL.confirm(); syncBar(); return r; }
  const sres = d.noSample ? { reading: d.sample(), ctx: makeCtx(d) } : sampleOf(d, o); if (!sres) return null;
  const { reading: r, ctx } = sres; ctx.state = st(d.id);
  const res = d.use(r, st(d.id), ctx); T.reading = r;
  if (!res) { app.notify && app.notify(t('Nothing to measure here'), { ms: 1400 }); return null; }
  if (res.partial) { T.frozen = { until: performance.now() + 1500, reading: r, note: res.note }; later(1550); refresh(true); app.requestRender(); app.emit('tool', { selected: d.id, used: true, partial: true }); return { tool: d.id, partial: true, note: res.note }; }
  const tg = r.target || {}, p = res.point || r.point || null, rec = {
    n: T.measurements.length + 1, t: Date.now(), time: new Date().toLocaleTimeString(app.i18n.locale), tool: d.id, toolName: name(d), value: res.value, unit: res.unit, text: res.text, point: p, thing: tg.id || null, where: tg.name || '', room: tg.room || '', tag: r.tag || '', extra: res.extra || null, note: r.note || '',
  };
  T.measurements.push(rec); if (T.measurements.length > 500) T.measurements.shift();
  if (p) addMarker(p, rec.text);
  try { app.log && app.log('info', 'tool', `${rec.toolName}: ${rec.text}` + (rec.where ? ' · ' + rec.where : '') + (rec.room ? ' (' + rec.room + ')' : ''), { tool: d.id, value: rec.value, unit: rec.unit, point: p ? p.map(v => +v.toFixed(3)) : null, thing: rec.thing, room: rec.room, tag: rec.tag }); } catch { /* no log */ }
  T.frozen = { until: performance.now() + 1500, reading: r }; later(1550);
  refresh(true); renderPanel(); app.requestRender(); app.emit('tool', { selected: d.id, used: true, measurement: rec });
  return rec;
}
export function record(rec) { const r = { n: T.measurements.length + 1, t: Date.now(), time: new Date().toLocaleTimeString(app.i18n.locale), thing: null, extra: null, note: '', ...rec }; T.measurements.push(r); if (r.point) addMarker(r.point, r.text); renderPanel(); app.emit('tool', { measurement: r }); return r; }
let laterT = 0; const later = ms => { clearTimeout(laterT); laterT = setTimeout(() => { refresh(true); app.requestRender(); }, ms); };
// zoom: the field of view eases between the walking one and 28 degrees; `instant` for a change of tool
let zoomOff = null;
// the field of view: the walking one, narrowed by a trackpad pinch (mouse-look.js view.k), then eased towards the zoom's 28 degrees by the held zoom
function applyFov() {
  const b = pinchFov(FOV_WALK), c = app.camera;
  c.fov = T.zoomK <= 0 ? b : b + (FOV_ZOOM - b) * ease(T.zoomK); c.updateProjectionMatrix();
}
export function zoomTo(on, instant) {
  on = !!on && canZoom(); T.zoomWant = on;
  const apply = applyFov;
  if (instant) { T.zoomK = on ? 1 : 0; if (walking() && !(app.walk.state && app.walk.state.gliding)) apply(); app.requestRender(); return T.zoomWant; }
  if (reduced()) { T.zoomK = on ? 1 : 0; apply(); app.requestRender(); return on; }
  if (zoomOff) return on;
  zoomOff = app.addTicker(dt => {
    const goal = T.zoomWant ? 1 : 0, step = dt / ZOOM_S;
    T.zoomK = goal > T.zoomK ? Math.min(goal, T.zoomK + step) : Math.max(goal, T.zoomK - step);
    if (walking()) apply();
    if (T.zoomK === goal) { zoomOff = null; app.requestRender(); return false; }
  }, { scope: '3d' });
  return on;
}
// the mouse sensitivity follows the field of view (walk.js asks)
export const sensitivity = () => clamp(app.camera.fov / FOV_WALK, 0.2, 1);

// ---------- animation of the held item (bob while walking, sway when turning, raise when switching) ----------
function kick() {
  if (T.ticking) return; T.ticking = true;
  app.addTicker(dt => {
    let go = false;
    if (T.anim) { T.anim.t += dt / (T.anim.phase === 'lower' ? 0.1 : 0.2); if (T.anim.t >= 1) T.anim = null; else go = true; }
    T.sway *= Math.exp(-dt * 9); if (Math.abs(T.sway) < 0.002) T.sway = 0; else go = true;
    if (T.moving) { T.bob += dt * 9; T.amp = Math.min(1, T.amp + dt * 6); go = true; } else { T.amp = Math.max(0, T.amp - dt * 5); if (T.amp > 0) { T.bob += dt * 9; go = true; } }
    if (reduced()) { T.amp = 0; T.sway = 0; }
    if (!go || !visible()) { T.ticking = false; return false; }
  }, { scope: '3d' });
}
function motion() {   // runs before each render: did the walker move or turn?
  const w = app.walk && app.walk.state; if (!w) return;
  const x = w.x, y = w.y, yaw = w.yaw;
  if (T.lastPos) {
    const d = Math.hypot(x - T.lastPos[0], y - T.lastPos[1]); T.moving = d > 0.002;
    const dy = Math.atan2(Math.sin(yaw - T.lastYaw), Math.cos(yaw - T.lastYaw));
    if (Math.abs(dy) > 1e-4 && !reduced()) T.sway = clamp(T.sway + dy * -2.5, -0.35, 0.35);
    if ((T.moving || T.sway) && !reduced()) kick();
  }
  T.lastPos = [x, y]; T.lastYaw = yaw;
}

// ---------- the Geiger counter's clock (a simulated instrument: its reading changes with time) ----------
let audio = null;
function startGeiger() {
  if (T.geigerOff) { T.geigerOff(); T.geigerOff = null; }
  if (selDef().id !== 'geiger' || reduced()) return;
  T.geigerOff = app.addTicker(() => {
    if (selDef().id !== 'geiger' || !visible()) { T.geigerOff = null; return false; }
    if (T.sound && T.reading && T.reading.cpm) clicks(T.reading.cpm / 60 * 0.5);
  }, { fps: 2, scope: '3d' });
}
function clicks(n) {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume();
    const k = Math.round(n + Math.random() - 0.5);
    for (let i = 0; i < k; i++) { const at = audio.currentTime + Math.random() * 0.5, o = audio.createOscillator(), g = audio.createGain(); o.frequency.value = 2200; g.gain.setValueAtTime(0.04, at); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.012); o.connect(g).connect(audio.destination); o.start(at); o.stop(at + 0.02); }
  } catch { /* no audio */ }
}

// ---------- the hotbar ----------
const ui$ = {};
const CSS = `#toolbar{position:absolute;left:50%;bottom:48px;transform:translateX(-50%);z-index:10;display:none;flex-direction:column;align-items:center;gap:5px;pointer-events:none;--ts:46px}
body.walking #toolbar:not([hidden]){display:flex} #toolbar[hidden]{display:none!important}
#toolbar .tb-name{background:var(--overlay);border:1px solid var(--line);border-radius:8px;padding:2px 10px;font-size:13px;font-weight:600;opacity:0;transition:opacity .25s;white-space:nowrap;max-width:92vw;overflow:hidden;text-overflow:ellipsis}
#toolbar .tb-name.on{opacity:1}
#toolbar .tb-row{display:flex;gap:3px;align-items:center;pointer-events:none}
#toolbar button{pointer-events:auto;position:relative;width:var(--ts);height:var(--ts);padding:0;border-radius:6px;border:2px solid var(--line2);background:var(--overlay);color:var(--ink);cursor:pointer;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(6px)}
#toolbar button svg{width:calc(var(--ts) * .5);height:calc(var(--ts) * .5)}
#toolbar button:disabled{opacity:.35;cursor:default}
#toolbar button.sel{border-color:#fff;box-shadow:0 0 0 2px var(--accent,#4aa3ff),0 0 10px rgba(0,0,0,.5);background:var(--accent-weak,rgba(74,163,255,.25))}
#toolbar button:focus-visible{outline:2px solid var(--accent,#4aa3ff);outline-offset:2px}
#toolbar .tb-n{position:absolute;left:3px;top:1px;font-size:10px;font-weight:700;color:var(--ink2)}
#toolbar .tb-pager{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--ink2);background:var(--overlay);border:1px solid var(--line);border-radius:8px;padding:1px 9px;white-space:nowrap;pointer-events:none}
#toolbar .tb-dots{display:flex;gap:3px}#toolbar .tb-dots i{width:6px;height:6px;border-radius:50%;background:var(--line2)}#toolbar .tb-dots i.on{background:var(--accent,#4aa3ff)}#toolbar .tb-pn{font-weight:700}#toolbar .tb-place{color:var(--accent,#4aa3ff);font-weight:600}#toolbar .tb-place:empty{display:none}#toolbar .tb-place.bad{color:var(--bad,#ff6b6b)}
@media (pointer:coarse){#toolbar .tb-tab{display:none}}
#toolbar .tb-side{width:calc(var(--ts) * .62);height:calc(var(--ts) * .62);margin-left:3px}
body.tool-raised #walkUi .wk-cross{opacity:0}
#toolbar .tb-zoom{display:none}
@media (pointer:coarse){#toolbar .tb-zoom{display:flex}}
@media (max-width:640px){#toolbar{--ts:34px}}
@media (max-width:420px){#toolbar{--ts:29px} #toolbar .tb-row{gap:2px} #toolbar .tb-n{font-size:8px;left:2px}}
#toolReticle{position:absolute;left:50%;top:50%;transform:translate(22px,10px);z-index:10;pointer-events:none;background:rgba(7,18,26,.82);color:#eaf6ff;border:1px solid #7fe3ff;border-radius:6px;padding:2px 8px;font:700 15px system-ui,sans-serif;white-space:nowrap}
#toolPanel{position:absolute;right:10px;top:56px;width:min(360px,calc(100% - 20px));max-height:60%;overflow:auto;z-index:11;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);color:var(--ink);font-size:12px;padding:8px}
#toolPanel[hidden]{display:none} #toolPanel h4{margin:0 0 6px;font-size:13px;display:flex;justify-content:space-between;align-items:center;gap:6px}
#toolPanel table{width:100%;border-collapse:collapse} #toolPanel td,#toolPanel th{padding:2px 4px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top} #toolPanel td.v{font-weight:700;white-space:nowrap}
#toolPanel .acts{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}`;
function slotsOf(page) { return T.tools.filter(d => d.id === 'hand' || (d.page || 1) === page); }
function syncBar() {
  if (!ui$.root) return;
  const list = slotsOf(T.page);
  ui$.slots.forEach((b, i) => {
    const d = list[i]; b.disabled = !d; b.classList.toggle('sel', !!d && d === selDef()); b.setAttribute('aria-pressed', d && d === selDef() ? 'true' : 'false');
    b.innerHTML = `<span class="tb-n">${i + 1}</span>${d ? icon(d.icon) : ''}`; b.title = d ? `${i + 1} · ${name(d)}${d.id === 'hand' ? '' : ' — ' + d.desc()}` : ''; b.setAttribute('aria-label', d ? name(d) : ''); b._tool = d || null;
  });
  const more = ui$.more; more.title = t('Other tools (Tab)'); more.setAttribute('aria-label', t('Other tools (Tab)')); more.querySelector('.tb-pg') && (more.querySelector('.tb-pg').textContent = String(T.page));
  if (ui$.pager) { const N = pageCount(); ui$.pager.querySelector('.tb-dots').innerHTML = Array.from({ length: N }, (_, i) => `<i class="${i + 1 === T.page ? 'on' : ''}"></i>`).join(''); ui$.pager.querySelector('.tb-pn').textContent = T.page + '/' + N; ui$.pager.querySelector('.tb-tab').textContent = t('Tab: more tools'); if (!PL.placing()) setPlaceHint(PL.hint(selDef()), true); }
  const on = visible(); ui$.root.hidden = !on; layout();
}
let nameT = 0;
function flashName() {
  if (!ui$.name) return; const d = selDef(); ui$.name.textContent = name(d); ui$.name.classList.add('on'); clearTimeout(nameT); nameT = setTimeout(() => ui$.name.classList.remove('on'), 1100);
}
function layout() {   // above the help text, the "Look around" pill and anything else at the bottom that the bar would cover
  if (!ui$.root || ui$.root.hidden) return;
  const stage = document.getElementById('stage'); if (!stage) return;
  const sr = stage.getBoundingClientRect(), root = ui$.root; root.style.bottom = '8px';
  root.style.setProperty('--ts', Math.max(26, Math.min(46, Math.floor((sr.width - 20 - 36) / 10.9))) + 'px');   // nine slots and the side buttons fit the view
  const hb = root.getBoundingClientRect(); let need = 8;
  const obs = ['#walkUi .wk-help', '#walkUi .wk-capture', '#minimap', '#clock', '#compass', '#legend', '#statusbar'];
  for (const sel of obs) {
    const e = document.querySelector(sel); if (!e) continue; const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || e.hidden) continue;
    const r = e.getBoundingClientRect(); if (!r.width || r.bottom < sr.top || r.top > sr.bottom) continue;
    if (r.top > sr.top + sr.height * 0.45 && r.right > hb.left && r.left < hb.right && r.top < sr.bottom && sel !== '#statusbar') need = Math.max(need, sr.bottom - r.top + 6);
  }
  if (coarse() && app.walk && app.walk.state) need = Math.max(need, 190);
  root.style.bottom = Math.round(need) + 'px';
}
function buildBar() {
  const stage = document.getElementById('stage'); if (!stage || ui$.root) return;
  const st0 = document.createElement('style'); st0.id = 'toolsStyle'; st0.textContent = CSS; document.head.appendChild(st0);
  const root = document.createElement('div'); root.id = 'toolbar'; root.hidden = true; root.setAttribute('role', 'toolbar'); root.setAttribute('aria-label', t('Hotbar and handheld tools'));
  root.innerHTML = `<div class="tb-name" aria-live="polite"></div><div class="tb-row">${Array.from({ length: 9 }, (_, i) => `<button type="button" class="tb-slot" data-i="${i}"></button>`).join('')}
    <button type="button" class="tb-side tb-more" ><span class="tb-pg"></span>${icon(ICONS.more)}</button><button type="button" class="tb-side tb-list" title="${t('Measurements')}" aria-label="${t('Measurements')}">${icon(ICONS.list)}</button>
    <button type="button" class="tb-side tb-zoom" title="${t('Zoom (hold)')}" aria-label="${t('Zoom (hold)')}">${icon(ICONS.zoom)}</button></div><div class="tb-pager"><span class="tb-dots" aria-hidden="true"></span><span class="tb-pn"></span><span class="tb-tab"></span><span class="tb-place"></span></div>`;
  stage.appendChild(root);
  const ret = document.createElement('div'); ret.id = 'toolReticle'; ret.hidden = true; stage.appendChild(ret);
  const panel = document.createElement('div'); panel.id = 'toolPanel'; panel.hidden = true; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', t('Measurements')); stage.appendChild(panel);
  Object.assign(ui$, { root, name: root.querySelector('.tb-name'), slots: [...root.querySelectorAll('.tb-slot')], more: root.querySelector('.tb-more'), list: root.querySelector('.tb-list'), zoom: root.querySelector('.tb-zoom'), pager: root.querySelector('.tb-pager'), reticle: ret, panel });
  ui$.slots.forEach(b => { b.addEventListener('click', e => { e.stopPropagation(); if (b._tool) { select(b._tool.id); } }); b.addEventListener('pointerdown', e => e.stopPropagation()); });
  ui$.more.addEventListener('click', e => { e.stopPropagation(); setPage(T.page + 1); });
  ui$.list.addEventListener('click', e => { e.stopPropagation(); panelToggle(); });
  ui$.zoom.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); zoomTo(true); try { ui$.zoom.setPointerCapture(e.pointerId); } catch { /* ignore */ } });
  const rel = e => { e.stopPropagation(); zoomTo(false); }; ui$.zoom.addEventListener('pointerup', rel); ui$.zoom.addEventListener('pointercancel', rel);
  panel.addEventListener('pointerdown', e => e.stopPropagation());
  const mo = new MutationObserver(() => layout()); const h = document.querySelector('#walkUi .wk-help'); if (h) mo.observe(h, { childList: true, characterData: true, subtree: true });
  addEventListener('resize', () => { layout(); });
}
// Slot 1 is the hand on every page; the tool in the hand stays selected when the page flips (it is highlighted only on its own page); keys 1-9 refer to the visible page.
const pageCount = () => Math.max(2, ...T.tools.map(d => d.page || 1));
function setPlaceHint(text, ok) { const e = ui$.pager && ui$.pager.querySelector('.tb-place'); if (e) { if (e.textContent !== (text || '')) e.textContent = text || ''; e.classList.toggle('bad', ok === false); } }
function setPage(n) { const N = pageCount(); T.page = ((((n | 0) - 1) % N) + N) % N + 1; syncBar(); if (ui$.name) { ui$.name.textContent = t('Page {n}', { n: T.page }) + ' · ' + slotsOf(T.page).slice(1).map(name).join(', '); ui$.name.classList.add('on'); clearTimeout(nameT); nameT = setTimeout(() => ui$.name.classList.remove('on'), 1400); } app.emit('tool', { page: T.page }); return T.page; }

// ---------- the Measurements panel ----------
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function renderPanel() {
  if (!ui$.panel || ui$.panel.hidden) return;
  const rows = T.measurements.slice().reverse().map(m => `<tr><td>${esc(m.time)}</td><td>${esc(m.toolName)}</td><td class="v">${esc(m.text)}${m.extra && m.extra.thumb ? `<br><img src="${m.extra.thumb}" width="120" height="90" alt="${esc(t('Thermal snapshot'))}"> <a download="thermal-${m.n}.png" href="${m.extra.thumb}">PNG</a>` : ''}${m.tag ? ' <i>(' + esc(m.tag === 'simulated' ? t('simulated') : t('estimated')) + ')</i>' : ''}</td><td>${esc(m.where)}${m.room ? '<br><small>' + esc(m.room) + '</small>' : ''}</td></tr>`).join('');
  ui$.panel.innerHTML = `<h4><span>${t('Measurements')} (${T.measurements.length})</span><button type="button" class="btn" data-a="close" aria-label="${t('Close')}">×</button></h4>
    ${rows ? `<table><thead><tr><th>${t('Time')}</th><th>${t('Tool')}</th><th>${t('Value')}</th><th>${t('Where')}</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="note">${t('No measurements yet: aim a tool and click')}</p>`}
    <div class="acts"><label>${t('Place:')} <select data-a="ptool">${T.tools.filter(x => PL.placeable(x.id)).map(x => `<option value="${x.id}"${x.id === T.placeSel ? ' selected' : ''}>${esc(name(x))}</option>`).join('')}</select></label><button type="button" class="btn" data-a="place">${t('then click a surface')}</button>${PL.placed().length ? `<button type="button" class="btn" data-a="clearplaced">${t('Remove all placed instruments')} (${PL.placed().length})</button>` : ''}</div>
    <div class="acts"><button type="button" class="btn" data-a="markers">${t('Clear markers')}</button><button type="button" class="btn" data-a="list">${t('Clear list')}</button><label><input type="checkbox" data-a="sound"${T.sound ? ' checked' : ''}> ${t('Geiger sound')}</label></div>`;
  ui$.panel.querySelectorAll('[data-a]').forEach(b => { const a = b.dataset.a; if (a === 'ptool') b.onchange = () => { T.placeSel = b.value; }; else if (a === 'place') b.onclick = () => { const sel = ui$.panel.querySelector('[data-a=ptool]'); PL.startPlacing(sel ? sel.value : T.placeSel, app.mode !== 'walk'); if (app.mode !== 'walk') app.notify && app.notify(t('Click a surface to stick it'), { ms: 2500 }); }; else if (a === 'clearplaced') b.onclick = () => { PL.clearPlaced(); renderPanel(); }; else if (a === 'sound') b.onchange = () => { T.sound = b.checked; if (T.sound && reduced()) T.sound = false; }; else b.onclick = () => { if (a === 'close') panelToggle(false); else if (a === 'markers') clearMarkers(); else clearMeasurements(); }; });
}
export function panelToggle(on) { if (!ui$.panel) return false; const want = on == null ? ui$.panel.hidden : !!on; ui$.panel.hidden = !want; T.panelOpen = want; if (want) renderPanel(); return want; }
export function clearMeasurements() { T.measurements.length = 0; renderPanel(); return 0; }

// ---------- input ----------
// In first person Tab always flips the page of the hotbar and never moves focus, except where Tab has its own meaning: a text field (isTyping, the terminal and
// the search box are inputs), an open context menu, a modal dialog. A readings card or the inspector holding focus does not keep it.
function tabOwned() {
  if (app.contextMenu && app.contextMenu.isOpen && app.contextMenu.isOpen()) return true;
  const a = document.activeElement;
  return !!(a && a.closest && a.closest('[aria-modal="true"], .tm, [role="menu"], [role="listbox"]'));
}
function onKey(e) {
  if (!visible() || isTyping() || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (/^[1-9]$/.test(k)) { const d = slotsOf(T.page)[+k - 1]; e.preventDefault(); e.stopImmediatePropagation(); if (d && !e.repeat) select(d.id); return; }
  if (k === 'Tab') { if (tabOwned()) return; e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); if (!e.repeat) setPage(T.page + (e.shiftKey ? -1 : 1)); return; }
  if ((k === 't' || k === 'T') && !e.repeat) { if (PL.onPlaceKey(selDef().id)) { e.preventDefault(); e.stopImmediatePropagation(); syncBar(); app.requestRender(); } return; }
  if (k === 'Escape' && PL.onEscape()) { e.stopImmediatePropagation(); syncBar(); return; }
  if (k === '[' || k === ']') { e.preventDefault(); if (!e.repeat) cycle(k === ']' ? 1 : -1); return; }
  if ((k === 'r' || k === 'R') && selDef().id === 'laser') { e.preventDefault(); if (!e.repeat) laserMode(); }
  if (selDef().id === 'thermalcam' && /^[rRgGvV]$/.test(k)) { e.preventDefault(); e.stopImmediatePropagation(); if (e.repeat) return; if (/[rR]/.test(k)) TC.cyclePalette(); else if (/[gG]/.test(k)) TC.lockRange(st('thermalcam')); else TC.setOverlay(!TC.overlayOn()); refresh(true); app.requestRender(); }
}
export function laserMode(m) { T.laserMode = m && LASER_MODES.includes(m) ? m : LASER_MODES[(LASER_MODES.indexOf(T.laserMode) + 1) % LASER_MODES.length]; st('laser').pts = []; refresh(true); app.requestRender(); return T.laserMode; }
let wheelAcc = 0, wheelAt = 0;
function onWheel(e) {
  if (!visible() || e.target !== app.renderer.domElement) return;
  if (app.contextMenu && app.contextMenu.isOpen && app.contextMenu.isOpen()) return;
  e.preventDefault(); e.stopPropagation();
  if (wheelIntent(e) !== 'wheel') return;   // a trackpad scroll looks around and a pinch zooms the view: walk.js handles both, the hotbar stays
  if (T.zoomWant && selDef().id === 'laser') { if (performance.now() - wheelAt > 160) { wheelAt = performance.now(); laserMode(LASER_MODES[(LASER_MODES.indexOf(T.laserMode) + (e.deltaY > 0 ? 1 : -1) + 4) % 4]); } return; }
  wheelAcc += e.deltaY; if (Math.abs(wheelAcc) < 50 || performance.now() - wheelAt < 90) return;
  wheelAt = performance.now(); cycle(wheelAcc > 0 ? 1 : -1); wheelAcc = 0;
}
function onDown(e) {
  if (e.button !== 2 || !canZoom() || e.target !== app.renderer.domElement) return;
  const rec = { t0: performance.now(), id: e.pointerId }; T.rightDown = rec;
  rec.timer = setTimeout(() => { if (T.rightDown === rec && canZoom()) zoomTo(true); }, HOLD_MS);
}
function onUp(e) {
  const r = T.rightDown; if (!r || e.button !== 2) return;
  clearTimeout(r.timer);
  setTimeout(() => { if (T.rightDown === r) T.rightDown = null; }, 0);   // contextmenu.js reads rightHold() in its own pointerup first
  if (T.zoomWant) zoomTo(false);
}
// a press of more than HOLD_MS was a zoom (with a tool or the bare hand): the context menu must not open on its release
export const rightHold = () => !!(T.rightDown && performance.now() - T.rightDown.t0 > HOLD_MS && canZoom());

// ---------- the API ----------
export function register(d) {
  if (!d || !d.id || !d.labels || typeof d.sample !== 'function') throw new Error('A tool needs {id, labels, sample(ctx), screen(reading), use(reading)}.');
  if (T.tools.some(x => x.id === d.id)) throw new Error('Tool "' + d.id + '" is already registered.');
  const full = { screen: () => null, use: () => null, desc: () => '', icon: ICONS.level, model: null, ...d }; if (typeof d.desc === 'string') { const s = d.desc; full.desc = () => s; }
  T.tools.push(full); syncBar(); return full.id;
}
export function list() { return T.tools.map((d, i) => ({ index: i, id: d.id, name: name(d), description: d.desc(), page: d.page || 1, slot: slotsOf(d.page || 1).indexOf(d) + 1, simulated: d.id === 'geiger', selected: d === selDef() })); }
export function setEnabled(on) {
  T.enabled = !!on; ui.toolsOff = !on; saveUi();
  if (!on) { zoomTo(false, true); if (T.sel) { T.sel = 0; persistSel(); } if (spot) spot.intensity = 0; dot.visible = beam.visible = ghostMesh.visible = ring.visible = false; }
  if (!on) TC.setOverlay(false);
  syncBar(); app.requestRender(); app.emit('tool', { enabled: T.enabled }); return T.enabled;
}
function onRender() {
  TC.afterMain();   // the full thermal view ends before the held instrument is drawn
  if (!visible()) return;
  const gd = selDef(); if (gd && gd.grab && gd.id !== 'hand') { try { gd.grab(app.renderer.domElement, T.raiseK || 0); } catch { /* the grab is a convenience */ } }   // the instrument's own screen reads the finished main view, before the held scene is drawn over it
  drawHeld();
}
function beforeRender() {
  if (!visible()) { if (ui$.root && !ui$.root.hidden) syncBar(); return; }
  if (ui$.root && ui$.root.hidden) syncBar();
  motion();
  const d = selDef(); if (d && d.id !== 'hand') { modelFor(d); refresh(); } else { updateWorld(null); T.sm = null; updateReticle(null); }
  if (d && d.id === 'thermalcam' && TC.overlayOn()) TC.beforeMain();   // the main view in false colour: the same material as the camera's picture, only while the full view is on
}
function onMode() { zoomTo(false, true); syncBar(); if (!walking()) TC.setOverlay(false); if (walking()) { if (T.sel && !selDef()) T.sel = 0; startGeiger(); } else { T.rightDown = null; dot.visible = beam.visible = false; ghostMesh.visible = ring.visible = false; if (spot) spot.intensity = 0; } app.requestRender(); }

export function initTools() {
  if (T.ready || !app.renderer) return app.tools;
  for (const d of BUILTIN) T.tools.push({ ...d, desc: d.desc });
  if (T.sel >= T.tools.length) T.sel = 0;
  T.page = selDef().page || 1;
  buildBar(); app.scene.add(world);
  T.ready = true; if (selDef().id === 'flash') ensureSpot();
  addEventListener('keydown', onKey, true);
  addEventListener('pointerdown', onDown, true); addEventListener('pointerup', onUp, true); addEventListener('pointercancel', onUp, true);
  addEventListener('wheel', onWheel, { capture: true, passive: false });
  app.renderer.domElement.addEventListener('pointermove', () => { if (holding() && app.walk.state && app.walk.state.free) app.requestRender('3d'); });
  app.addBeforeRender(beforeRender); app.on('render', onRender);
  for (const ev of ['mode', 'layout']) app.on(ev, onMode);
  for (const ev of ['time', 'weather', 'svclive', 'statevalues', 'value', 'units', 'lights', 'state']) app.on(ev, () => { if (holding()) app.requestRender(); });
  app.on('thermal', () => { if (holding()) app.requestRender(); });
  app.tools = {
    list, select, selected: () => selDef().id, use, zoom: v => zoomTo(v), zoomed: () => T.zoomK, refreshFov: () => { if (walking() && !(app.walk.state && app.walk.state.gliding)) { applyFov(); app.requestRender(); } }, raised: () => T.raiseK || 0, heldPose: () => { const d = selDef(), m = d && models.get(d.id); return m && m.group ? { id: d.id, visible: m.group.visible, position: m.group.position.toArray(), rotation: [m.group.rotation.x, m.group.rotation.y, m.group.rotation.z], scale: m.group.scale.x, raise: T.raiseK || 0, screen: m.raise ? m.raise : null, viewfinder: d.viewfinder ? d.viewfinder() : (m.screen ? m.screen.canvas : null) } : null; }, measurements: () => T.measurements.map(m => ({ ...m })), clearMarkers, clearMeasurements, register, setRadiationModel: S.setRadiationModel,
    setEnabled, enabled: () => T.enabled, visible, holding, panel: panelToggle, page: n => (n ? setPage(n) : T.page), laserMode, rightHold, sensitivity, markers: () => T.markers.map(m => ({ text: m.text, point: m.point })),
    sample: (id, o) => { const d = def(id); if (!d) throw new Error('No tool "' + id + '".'); const r = d.noSample ? d.sample() : sampleOf(d, o); return r ? r.reading : null; },
    screen: () => (T.sm ? { tool: selDef().id, text: screenText(T.sm), model: T.sm } : null), screenFor: (id, o) => { const d = def(id), s = sampleOf(d, o); if (!s) return null; const sm = d.screen(s.reading, d, s.ctx); return sm ? { tool: id, text: screenText(sm), model: sm } : null; },
    pointer: () => ({ tool: selDef().id, dot: dot.visible ? dot.position.toArray() : null, beam: beam.visible ? T.beamEnds : null, ring: ring.visible ? ring.position.toArray() : null }),
    redraws: () => T.redraws || 0, heldCost: () => T.heldCost || null, flashOn: () => T.flash.on, flash: setFlash, ghost: () => ({ count: ghostMesh.visible ? ghostMesh.count : 0, ring: ring.visible }), spot: () => (spot ? { intensity: spot.intensity } : null),
    bounds: () => (ui$.root && !ui$.root.hidden ? ui$.root.getBoundingClientRect().toJSON() : null), slots: () => ui$.slots.filter(b => !b.disabled).length, slotCount: () => ui$.slots.length, state: () => T, held: () => ({ visible: poseHeld(), tool: selDef().id }),
    thermalCam: { info: TC.info, passes: TC.passes, setPalette: TC.setPalette, cyclePalette: TC.cyclePalette, lockRange: on => TC.lockRange(st('thermalcam'), on), setOverlay: TC.setOverlay, overlay: TC.overlayOn, temperatureOf: TC.temperatureOf, devices: TC.devicesNow, debug: TC.debug, debugOutdoor: TC.debugOutdoor, probe: TC.probe, palettes: () => TC.PAL_ORDER.slice() },
    screenImage: () => { const m = models.get(selDef().id); return m && m.screen ? m.screen.canvas.toDataURL('image/png') : null; },
    samples: S, lang, defOf: id => def(id) || null, setPlaceHint, record,
    place: (id, pose) => PL.place(id, pose), placed: PL.placed, pickUp: PL.pickUp, clearPlaced: PL.clearPlaced, onPlaced: PL.onPlaced, renamePlaced: PL.rename, placedReading: PL.placedReading, placedHistory: PL.placedHistory, setThreshold: PL.setThreshold, goTo: PL.goTo, toggleLamp: PL.toggleLamp, lamps: PL.lamps,
    pickPlace: id => PL.startPlacing(id, true), startPlacing: id => PL.startPlacing(id, false), stopPlacing: PL.stopPlacing, placing: PL.placing, placeable: PL.placeable, placedCap: PL.cap, aimRay: () => S.ray(aimOpts() || {}),
  };
  syncBar(); PL.initPlaced();
  return app.tools;
}
