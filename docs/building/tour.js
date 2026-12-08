// The guided tour: eight steps of the basics. The camera glides from one point of view to the next, the page is put in the state the step
// talks about (the evening sun, x-ray, a scenario, a ready query with its answer, rain, first person), the control that is the subject gets a
// soft ring, and a small card says it in one or two sentences. Loaded on first use (actions.js: app.tour is a stub that imports this module).
//
//   app.tour = { start(), stop(), next(), prev(), goTo(i), state() -> { active, step, steps, id } }     step is 0-based (-1 when not active)
//   event `tour` with state() on every change. The WebMCP tools are start_tour and get_tour; the command is tour.start.
//
// A step is the WHOLE state it needs (scene), not a change on the one before: what a step does not name is what the page was at the start.
// So going back and going on are the same operation (applyStep) and nothing piles up. start() takes a snapshot of what the tour touches (sun,
// states, x-ray, isolate, layers, scenario, weather what-if, selection, query text, panels, camera and mode); stop() puts every part back,
// then glides the camera home. Reset scopes are not used on purpose: they would also undo what the person had set before the tour.
// Panels (side, bottom tab) are opened only on a wide screen: under 900 px they are sheets that would cover the 3D view the step is about.
import { app } from './app.js';
import { t } from './i18n.js';
import { isNarrow, isMedium } from './shared.js';

const CSS = `
#tourCard{position:absolute;left:12px;top:46px;z-index:45;width:min(330px,calc(100% - 24px));box-sizing:border-box;padding:12px 14px 10px;border-radius:12px;
  background:var(--s3);border:1px solid var(--line2);color:var(--ink);font-size:var(--fs-sm);line-height:1.45;box-shadow:0 6px 24px rgba(0,0,0,.35)}
#tourCard .tr-n{font-size:var(--fs-xs);color:var(--ink2)}
#tourCard .tr-t{margin:2px 0 4px;font-size:var(--fs-sm);font-weight:600}
#tourCard .tr-x{margin:0 0 10px}
#tourCard .tr-b{display:flex;gap:6px;align-items:center}
#tourCard .tr-b .grow{flex:1}
#tourRings{position:fixed;left:0;top:0;width:0;height:0;z-index:44;pointer-events:none}
#tourRings i{position:fixed;box-sizing:border-box;border:2px solid var(--accent);border-radius:10px;box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 28%,transparent)}
@media (prefers-reduced-motion:no-preference){#tourRings i{animation:tourPulse 1.8s ease-in-out infinite}}
@keyframes tourPulse{50%{box-shadow:0 0 0 8px color-mix(in srgb,var(--accent) 12%,transparent)}}
@media (max-width:640px){#tourCard{position:fixed;left:8px;right:8px;top:auto;bottom:62px;width:auto}}`;

// ---- the steps. `scene` names what the step needs; `cam` is a point of view relative to the default one (az in degrees to turn the default
// direction by, el the elevation in degrees (default: the default view's), k the distance as a share of the framing distance, tz the target's height).
// `ring`: selectors of the controls that are the subject, each a list of alternatives (the first that is on screen); `moves`: the camera goes somewhere new.
const STEPS = [
  { id: 'house', title: t('Around the house'), text: t('This is the FZK-Haus, the real sample model of KIT. Drag to turn around it, scroll or pinch to come closer.'),
    scene: { cam: { az: 0, k: 1 } }, ring: [] },
  { id: 'sun', title: t('Time of day'), text: t('Move the sun to the evening: the shadows get long and the lights come on. The Sun panel sets the date and the time.'),
    scene: { sun: 'evening', side: 'sun', cam: { az: -62, el: 15, k: 0.82 } }, ring: [['#rail-sun']], moves: true },
  { id: 'xray', title: t('Inside the walls'), text: t('X-ray makes the walls see-through so the cables and pipes show. These services are designed for this house; they are not in the KIT model.'),
    scene: { xray: true, layers: 'services', side: 'services', cam: { az: 28, el: 50, k: 0.62 } }, ring: [['#rail-services']], moves: true, needs: 'svc' },
  { id: 'scenario', title: t('A what-if'), text: t('RCD 1 trips. What it feeds loses power and is marked with a red X. The page follows the supply links to find it.'),
    scene: { xray: true, layers: 'services', scenario: 'trip-rcd-1', bottom: 'scenarios', cam: { az: 82, el: 32, k: 0.7 } }, ring: [['#tab-scenarios']], moves: true, needs: 'scenario' },
  { id: 'query', title: t('Ask a question'), text: t('The house is also a graph. A ready SPARQL query asks what the kitchen breaker feeds, and the answer lights up in 3D.'),
    scene: { xray: true, layers: 'services', query: 'electrical.kitchen-breaker', bottom: 'console', cam: { az: 128, el: 38, k: 0.75 } }, ring: [['#tab-console']], moves: true, needs: 'query' },
  { id: 'rain', title: t('Rain'), text: t('Rain on top of real weather data. The rain is simulated; the Weather panel has snow, fog, a heat wave and more.'),
    scene: { wx: 'rain', side: 'weather', cam: { az: -18, el: 11, k: 1.02 } }, ring: [['#rail-weather']], moves: true, needs: 'weather' },
  { id: 'inside', title: t('In the living room'), text: t('The living room in first person. Move with W, A, S, D and look with the mouse.'),
    scene: { walk: 'wohnen' }, ring: [], moves: true, needs: 'walk' },
  { id: 'end', title: t('Where to find things'), text: t('The menus on top, the Display panel on the left and the command palette (press /) reach everything. The building is the real KIT model; the services, the garden and the numbers are designed and simulated.'),
    scene: { side: 'display', cam: { az: 0, k: 1.05 } }, ring: [['[data-menu="about"]', '#menuAll'], ['#rail-display']], moves: true },
];

// ---- the session
let S = null;                 // { steps, i, gen, orig, ui, shown }
let api = null;
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const wide = () => !isNarrow() && !isMedium();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (m, d) => { try { app.log && app.log('info', 'app', m, d); } catch { /* the log is optional */ } };
const roomWohnen = () => { const m = app.roomByGuid; const all = m ? (m instanceof Map ? [...m.values()] : Object.values(m)) : []; return all.find(r => /wohnen/i.test(String(r.label || ''))) || null; };
const available = s => {
  switch (s.needs) {
    case 'svc': return !!app.svc;
    case 'scenario': return !!(app.svc && app.svc.scenarios && app.svc.scenarios.some(x => x.id === 'trip-rcd-1'));
    case 'query': return !!(app.console && app.console.loadExample && (app.examples || []).some(e => e.id === 'electrical.kitchen-breaker'));
    case 'weather': return !!(app.weather && app.weather.active && app.weather.active());
    case 'walk': return !!(app.walk && app.loadWalk && roomWohnen());
    default: return true;
  }
};

export function state() {
  return S ? { active: true, step: S.i, steps: S.steps.length, id: S.steps[S.i].id } : { active: false, step: -1, steps: 0, id: null };
}
const emit = () => { try { app.emit('tour', state()); } catch { /* a listener failed */ } };

// ---- a point of view
function pose(p) {
  const V = app.camera.position.constructor, box = app.houseBox;
  const c = box && !box.isEmpty() ? box.getCenter(new V()) : (app.HOUSE_CENTER ? app.HOUSE_CENTER.clone() : new V(6, 5, 2.2));
  const size = box && !box.isEmpty() ? box.getSize(new V()) : new V(12, 10, 6);
  const cam = app.camera, asp = cam.aspect || 1.6;
  const dist0 = (Math.max(size.x, size.y, size.z) / 2) / Math.tan(cam.fov * Math.PI / 360) * 1.55 * (asp < 0.8 ? Math.pow(0.8 / asp, 1.4) : 1);
  const d = app.DEFAULT_VIEW_DIR || new V(-0.8, -0.55, 0.72).normalize();
  const az0 = Math.atan2(d.y, d.x), el0 = Math.asin(Math.max(-1, Math.min(1, d.z / (d.length() || 1))));
  const az = az0 + (p.az || 0) * Math.PI / 180, el = p.el != null ? p.el * Math.PI / 180 : el0, r = dist0 * (p.k || 1);
  const target = c.clone(); target.z += p.tz || 0;
  return { pos: new V(target.x + r * Math.cos(el) * Math.cos(az), target.y + r * Math.cos(el) * Math.sin(az), target.z + r * Math.sin(el)), target };
}
const glideTo = (p, ms = 2000) => { if (app.mode !== 'orbit' || !app.animateCam) return; const q = pose(p); app.animateCam(q.pos, q.target, ms); };

// ---- the snapshot, and putting it back
function snapshot() {
  const g = app.sun.get(), svc = app.svc, W = app.weather, sh = app.shell && app.shell.state ? app.shell.state() : null;
  const V = app.camera.position.constructor;
  return {
    sun: { date: g.date, time: g.time }, sunset: g.sunset, playing: !!(app.sun.isPlaying && app.sun.isPlaying()),
    states: app.allStates ? { ...app.allStates() } : {},
    xray: svc ? svc.isXray() : false, iso: svc ? svc.isolated : null,
    layers: svc ? Object.fromEntries(svc.layerState().map(l => [l.id, l.visible])) : null,
    wx: W && W.scenario ? { sc: { ...W.scenario() }, sim: W.simulated() } : null,
    sel: app.selectedInfo && app.selectedInfo() ? app.selectedInfo().id : null,
    text: app.console && app.console.getText ? app.console.getText() : null, hadResult: !!(app.lastQueryInfo && app.lastQueryInfo()),
    shell: sh ? { side: sh.side, bottom: sh.bottom, inspector: sh.inspector } : null,
    cam: { pos: app.camera.position.clone(), target: new V().copy(app.controls.target) },
    walk: null, quality: null,
  };
}
const camera = o => { if (app.mode !== 'orbit' || !app.animateCam) return; app.animateCam(o.pos.clone(), o.target.clone(), 1700); };
function setPanels(want) {
  const sh = app.shell; if (!sh || !want) return;
  const cur = sh.state();
  if (want.side !== undefined && cur.side !== want.side) { if (want.side) sh.openSide(want.side); else sh.closeSide(); }
  if (want.bottom !== undefined && cur.bottom !== want.bottom) { if (want.bottom) sh.openTab(want.bottom, { focus: false }); else sh.closeBottom(); }
  if (want.inspector === false && sh.state().inspector) sh.closeInspector();
}
function putStatesBack(orig) {
  const was = app.batchChanging; app.batchChanging = true;
  try { for (const [id, st] of Object.entries(orig.states)) { try { if (app.getState(id) !== st) app.setState(id, st); } catch { /* a state that cannot be set */ } } } finally { app.batchChanging = was; }
}

// ---- one step, as the whole state it needs
async function applyStep(i) {
  const s = S, gen = ++s.gen, st = s.steps[i], sc = st.scene || {}, o = s.orig, svc = app.svc, W = app.weather;
  const live = () => S === s && s.gen === gen;
  const anim = !reduced();

  // first person: leave it for every step but the one that is in it; enter it for that one
  if (!sc.walk && app.mode === 'walk') { await app.walk.leave({ animate: anim }); if (anim) await sleep(1050); if (!live()) return; }
  if (sc.walk) {
    if (app.mode !== 'walk') {
      const r = roomWohnen(); if (!r) return;
      await app.loadWalk(); if (!live()) return;
      const [x, y] = await app.walk.findFree(r.center.x, r.center.y, r.storey); if (!live()) return;
      await app.walk.enter({ x, y, storey: r.storey, yaw: 0, lock: false, animate: anim });
    }
  }

  // the services: a scenario, x-ray, layers
  if (svc) {
    if (svc.isolated) svc.isolate(null);
    const wantScen = sc.scenario || null, active = svc.activeScenario;
    if (active && active.id !== wantScen) svc.resetStates({ openings: false });
    if (wantScen && !(svc.activeScenario && svc.activeScenario.id === wantScen)) { try { svc.applyScenario(wantScen); } catch (e) { log(t('Tour: the scenario failed: {error}', { error: e.message || e })); } }
    const wantLayers = sc.layers === 'services' ? Object.fromEntries(svc.layerState().map(l => [l.id, l.id !== 'structure'])) : o.layers;
    if (wantLayers) for (const l of svc.layerState()) if (l.id in wantLayers && l.visible !== wantLayers[l.id]) { try { svc.setLayer(l.id, wantLayers[l.id]); } catch { /* a layer that went */ } }
    const wantX = !!sc.xray; if (svc.isXray() !== wantX) svc.setXray(wantX);
  }
  // the sun
  if (app.sun.isPlaying && app.sun.isPlaying()) app.sun.playDay(false);
  {
    const want = sc.sun === 'evening' ? { date: o.sun.date, time: Math.min(23.5, (o.sunset != null ? o.sunset : 20) + 0.75) } : o.sun, g = app.sun.get();
    if (g.date !== want.date || Math.abs(g.time - want.time) > 1e-6) app.sun.set(want);
  }
  // the weather what-if
  if (W && o.wx) {
    if (sc.wx) { if (W.scenario().preset !== sc.wx) W.setScenario(sc.wx); }
    else if (JSON.stringify(W.scenario()) !== JSON.stringify(o.wx.sc)) { if (o.wx.sim) W.setScenario({ ...o.wx.sc }); else W.resetScenario(); }
  }
  // no selection while the tour talks (the person's is back at the end)
  if (app.selectedInfo && app.selectedInfo()) app.clearSelection();
  // panels, only where they do not cover the view
  if (wide()) setPanels({ side: sc.side || (o.shell && o.shell.side) || null, bottom: sc.bottom || (o.shell && o.shell.bottom) || null, inspector: false });
  // the camera
  if (sc.cam && app.mode === 'orbit') glideTo(sc.cam, i === 0 ? 1500 : 2000);
  placeRings(st);
  // a ready query and its answer
  if (sc.query) {
    if (s.queryId !== sc.query) {
      const k = (app.examples || []).findIndex(e => e.id === sc.query);
      if (k >= 0) {
        try { s.touched = true; app.console.loadExample(k); s.queryId = sc.query; if (live()) { s.ran = true; await app.console.run(); } } catch (e) { log(t('Tour: the query failed: {error}', { error: e.message || e })); }
        // the answer came after the person went on or closed the tour: it does not belong on the screen any more
        if (!live() && s.ran && !(S === s && (s.steps[s.i].scene || {}).query === sc.query)) { s.ran = false; s.queryId = null; if (app.clearResult && !o.hadResult) app.clearResult(); }
      }
    }
  } else if (s.queryId) { s.queryId = null; s.ran = false; if (app.clearResult) app.clearResult(); }
  if (live()) placeRings(st);
}

// ---- the rings round the controls
function visibleEl(sels) {
  for (const q of sels) { const el = document.querySelector(q); if (!el) continue; const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') return el; }
  return null;
}
function placeRings(st) {
  if (!S || !S.ui) return;
  const box = S.ui.rings; box.textContent = '';
  for (const sels of (st || S.steps[S.i]).ring) {
    const el = visibleEl(sels); if (!el) continue;
    const r = el.getBoundingClientRect(), pad = 3, i = document.createElement('i');
    i.style.cssText = `left:${Math.round(r.left - pad)}px;top:${Math.round(r.top - pad)}px;width:${Math.round(r.width + 2 * pad)}px;height:${Math.round(r.height + 2 * pad)}px`;
    box.appendChild(i);
  }
}

// ---- the card
function drawCard() {
  const u = S.ui, st = S.steps[S.i], last = S.i === S.steps.length - 1;
  u.n.textContent = t('Step {n} of {total}', { n: S.i + 1, total: S.steps.length });
  u.title.textContent = st.title; u.text.textContent = st.text;
  u.prev.disabled = S.i === 0; u.next.textContent = last ? t('Finish') : t('Next');
}
function buildUi() {
  if (!document.getElementById('tourCss')) { const style = document.createElement('style'); style.id = 'tourCss'; style.textContent = CSS; document.head.appendChild(style); }
  const card = document.createElement('div'); card.id = 'tourCard'; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', t('Guided tour'));
  const n = document.createElement('div'); n.className = 'tr-n'; n.setAttribute('aria-live', 'polite');
  const title = document.createElement('div'); title.className = 'tr-t';
  const text = document.createElement('p'); text.className = 'tr-x';
  const b = document.createElement('div'); b.className = 'tr-b';
  const mk = (label, fn, cls) => { const x = document.createElement('button'); x.type = 'button'; x.className = 'btn' + (cls ? ' ' + cls : ''); x.textContent = label; x.addEventListener('click', fn); return x; };
  const close = mk(t('Close'), () => stop()), grow = document.createElement('span'); grow.className = 'grow';
  const prev = mk(t('Back'), () => prev_()), next = mk(t('Next'), () => next_(), 'primary');
  b.append(close, grow, prev, next); card.append(n, title, text, b);
  (document.getElementById('stage') || document.body).appendChild(card);
  const rings = document.createElement('div'); rings.id = 'tourRings'; rings.setAttribute('aria-hidden', 'true'); document.body.appendChild(rings);
  const again = () => { if (S) placeRings(); };
  const offs = [app.on('shell', again), app.on('panel', again), app.on('tab', again), app.on('shellresize', again)];
  addEventListener('resize', again);
  const key = e => {
    if (!S || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const tg = e.target, inCard = card.contains(tg);
    const other = tg && tg.closest && tg.closest('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"],[role="listbox"],dialog');
    if (e.key === 'Escape') { if (other && other !== card) return; e.preventDefault(); e.stopImmediatePropagation(); stop(); return; }
    // the arrows and Enter work where the page itself has no use for them: on the page, in the 3D view and on the card; in first person the walker has them
    if (app.mode === 'walk') return;
    const stage = document.getElementById('stage'), plain = !tg || tg === document.body || tg === document.documentElement || inCard || (stage && stage.contains(tg));
    if (!plain) return;
    if (e.key === 'ArrowRight' || (e.key === 'Enter' && !(tg && tg.tagName === 'BUTTON'))) { e.preventDefault(); e.stopImmediatePropagation(); next_(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopImmediatePropagation(); prev_(); }
  };
  addEventListener('keydown', key, true);
  return { card, n, title, text, prev, next, rings, off() { offs.forEach(f => { try { f && f(); } catch { /* gone */ } }); removeEventListener('resize', again); removeEventListener('keydown', key, true); card.remove(); rings.remove(); } };
}

// ---- the calls
async function goTo(i) {
  if (!S) return state();
  i = Math.max(0, Math.min(S.steps.length - 1, Math.floor(+i) || 0));
  S.i = i; drawCard(); emit(); log(t('Tour: step {n} of {total} ({id})', { n: i + 1, total: S.steps.length, id: S.steps[i].id }));
  const s = S;
  setTimeout(() => { if (S === s) placeRings(); }, 250); setTimeout(() => { if (S === s) placeRings(); }, 800);
  try { await applyStep(i); } catch (e) { log(t('Tour: step {n} failed: {error}', { n: i + 1, error: e.message || e })); console.warn('[building] tour step failed', e); }
  return state();
}
const next_ = () => (S ? (S.i >= S.steps.length - 1 ? stop() : goTo(S.i + 1)) : Promise.resolve(state()));
const prev_ = () => (S ? goTo(S.i - 1) : Promise.resolve(state()));

async function start() {
  if (S) return state();
  if (!app.ready && app.whenReady) await app.whenReady();
  if (S) return state();
  const orig = snapshot();
  const steps = STEPS.filter(available);
  S = { steps, i: 0, gen: 0, orig, ui: null, queryId: null };
  const s = S;
  // from first person or flight the tour starts in orbit; the walker comes back at the end
  if (app.mode === 'walk') { try { orig.walk = app.walk.info(); await app.walk.leave({ animate: false }); } catch { /* ignore */ } }
  else if (app.mode !== 'orbit' && app.camera.setMode) { try { app.camera.setMode('orbit'); } catch { /* ignore */ } }
  if (S !== s) return state();
  const V = app.camera.position.constructor;
  orig.cam = { pos: app.camera.position.clone(), target: new V().copy(app.controls.target) };
  s.ui = buildUi(); s.ui.next.focus({ preventScroll: true });
  log(t('Tour started'));
  return goTo(0);
}

async function stop() {
  if (!S) return state();
  const s = S, o = s.orig, svc = app.svc, W = app.weather; S = null; s.gen++;
  s.ui.off();
  try {
    if (app.mode === 'walk') await app.walk.leave({ animate: false });
    if (svc && svc.activeScenario) svc.resetStates({ openings: false });
    if (W && o.wx) { if (JSON.stringify(W.scenario()) !== JSON.stringify(o.wx.sc)) { if (o.wx.sim) W.setScenario({ ...o.wx.sc }); else W.resetScenario(); } }
    if (app.sun.isPlaying && app.sun.isPlaying()) app.sun.playDay(false);
    { const g = app.sun.get(); if (g.date !== o.sun.date || Math.abs(g.time - o.sun.time) > 1e-6) app.sun.set(o.sun); }
    if (svc) {
      if (svc.isolated) svc.isolate(null);
      if (o.layers) for (const l of svc.layerState()) if (l.id in o.layers && l.visible !== o.layers[l.id]) { try { svc.setLayer(l.id, o.layers[l.id]); } catch { /* gone */ } }
      if (o.iso) svc.isolate(o.iso);
      if (svc.isXray() !== o.xray) svc.setXray(o.xray);
    }
    putStatesBack(o);
    if (app.sun.isPlaying && o.playing) app.sun.playDay(true);
    if (s.ran && app.clearResult && !o.hadResult) app.clearResult();
    if (s.touched && app.console && app.console.setText && o.text != null) app.console.setText(o.text);
    if (app.selectedInfo && app.selectedInfo()) app.clearSelection();
    if (o.sel) { try { app.select(o.sel, { focus: false }); } catch { /* it is gone */ } }
    if (wide() || o.shell) setPanels({ ...(o.shell || {}), inspector: o.shell ? o.shell.inspector : false });
    if (o.walk && typeof o.walk.x === 'number') { await app.walk.enter({ x: o.walk.x, y: o.walk.y, storey: o.walk.storey, yaw: o.walk.yaw, lock: false, animate: false }); }
    else camera(o.cam);
    app.requestRender && app.requestRender();
  } catch (e) { log(t('Tour: closing failed: {error}', { error: e.message || e })); console.warn('[building] tour stop failed', e); }
  log(t('Tour closed')); emit();
  return state();
}

export function initTour() {
  if (api) return api;
  api = { start, stop, next: next_, prev: prev_, goTo, state, real: true, steps: () => STEPS.filter(available).map(s => ({ id: s.id, title: s.title, text: s.text })) };
  app.tour = api;
  return api;
}
