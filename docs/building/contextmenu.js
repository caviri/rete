// The context menu of the 3D view: a right click (a long press on a touch screen) on what is under the pointer.
//
// API (app.contextMenu, event 'contextmenu' {open}):
//   open(x, y, target?)   show the menu at client point (x, y). target: an id (string), {id, ...} as pick() and walk.target() answer, or nothing
//                         for the empty view. Returns the items shown.
//   close()               close it;  isOpen()
//   itemsFor(target)      -> [{id, label, detail?, heading?, sep?, disabled?, run}] what the menu would show, without showing it. Ids: header,
//                         state:<value>, select, inspect, readings (only when the thing, or the room under a click on its floor, has readings: readings.js), focus, hide, isolate, showhidden, showclasses, trace, graph, copy; for an empty
//                         view: reset-view, layout, look, leave, showhidden, showclasses.
//   target(x, y)          what is under a client point, in the way the menu finds it (the walker's ray in first person, else viewport.pick)
// Who opens it. Orbit and the four views: the right button released within 5 px of where it went down (a longer drag is the pan);
// the 3D pane and the three drawings alike. First person with the mouse free: at the cursor. First person (or fly) with the pointer
// locked: at the crosshair, and the mouse is freed so the menu can be used; Esc gives it back, so does an action that changes the
// scene (open, close, hide...), while the ones that go to the interface (inspector, graph) leave it free. Touch: a press that does not
// move for 0.55 s. The browser's own menu is not shown on the 3D view.
// Keys: arrows, Home, End, Enter, Space, Esc, Tab. It closes on a click elsewhere, on a wheel or scroll, on a change of mode or layout
// and when the window loses focus. Roles: menu > menuitem. Every item calls an API of app or app.commands.run(id) when it exists;
// an item whose API is missing is left out, and nothing here throws.
import { app } from './app.js';
import { t } from './i18n.js';
import { actionsFor, stateMenuFor } from './thing-actions.js';
import { pretty, roomName, elemName } from './classes.js';
import { stateName } from './shared.js';
import { initReadings } from './readings.js';

let menu = null;   // {el, items, prev, fromLocked}
let rd = null, lp = null, at = null;   // at: where the menu was opened (the readings card opens next to it)
const cvOf = () => app.renderer && app.renderer.domElement;
const notify = msg => { try { app.notify && app.notify(msg, { ms: 2200 }); } catch { /* no status bar */ } };
const hasCmd = id => { try { return !!(app.commands && app.commands.list && app.commands.list().some(c => c.id === id)); } catch { return false; } };
const runCmd = id => { try { return app.commands.run(id); } catch (e) { notify(String(e && e.message || e)); } };
const guard = fn => () => { try { return fn(); } catch (e) { notify(String(e && e.message || e)); } };

// ---------- what is there ----------
export function target(x, y) {
  try {
    if (app.mode === 'walk' && app.walk && app.walk.target) return app.walk.target(x, y);
    if (x == null) { const r = cvOf().getBoundingClientRect(); x = r.left + r.width / 2; y = r.top + r.height / 2; }
    if (app.viewport && app.viewport.pick) return app.viewport.pick(x, y);
    if (app.pickAt) return app.pickAt(x, y);
  } catch { /* nothing */ }
  return null;
}
function describe(tg) {
  if (tg == null) return null;
  if (typeof tg === 'string') tg = { id: tg };
  const id = tg.id; if (!id) return null;
  const node = (app.nodeByGuid && app.nodeByGuid.get(id)) || null;
  const th = app.svc && app.svc.thingFor ? app.svc.thingFor(id) : null;
  let pick = null, pobj = null;
  if (app.pickables) for (const [o, p] of app.pickables) if (p.id === id) { pick = p; pobj = o; break; }
  const vals = app.states ? app.states(id) : [];
  if (!node && !th && !pick && !vals.length) return null;
  let name = String(id), type = '';
  if (node) { name = node.k === 'Space' ? roomName(node.n, node.l) : elemName(node); type = node.k === 'Space' ? t('Room') : pretty(node.c); }
  else if (th) { name = app.svc.names.thing(id); type = app.svc.names.type(th.d.type); }
  else if (pick) name = pick.meta.label || String(id);
  const cur = app.getState ? app.getState(id) : undefined;
  const obj = node ? app.meshByGuid.get(id) : th && th.obj ? th.obj : pobj;
  return { id, node, th, pick, name, type, cur, vals, obj, detail: [type, cur ? stateName(cur) : ''].filter(Boolean).join(' · ') };
}

// ---------- the items ----------
const VERB = { open: 'Open', closed: 'Close', tilted: 'Tilt', vent: 'Ventilate', on: 'Turn on', off: 'Turn off', connected: 'Connect', disconnected: 'Disconnect', lit: 'Light the fire', out: 'Put out', standby: 'Standby', aligned: 'Align', misaligned: 'Knock out of line', filter: 'Filter', backwash: 'Backwash', rinse: 'Rinse', waste: 'Empty to waste', recirculate: 'Recirculate' };   // pool.js: the positions of the multiport valve ('closed' above closes it)
const copy = text => {
  const done = () => notify(t('Copied: {id}', { id: text }));
  try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, () => legacyCopy(text, done)); return; } } catch { /* fall through */ }
  legacyCopy(text, done);
};
function legacyCopy(text, done) {
  const a = document.createElement('textarea'); a.value = text; a.style.cssText = 'position:fixed;left:-999px;top:0'; document.body.appendChild(a); a.select();
  try { if (document.execCommand('copy')) done(); } catch { /* not allowed */ } a.remove();
}
const openInspector = () => { try { app.shell && app.shell.openInspector && app.shell.openInspector(); } catch { /* no inspector */ } };
const classesIsolated = () => { try { return !!(app.isolatedClass && app.isolatedClass()); } catch { return false; } };

export function itemsFor(tg) {
  const items = [], d = describe(tg), item = (id, label, run, o = {}) => items.push({ id, label, run: guard(run), ...o });
  const sep = () => { if (items.length && !items[items.length - 1].sep) items.push({ id: 'sep' + items.length, sep: true }); };
  const walking = app.mode === 'walk', flying = app.mode === 'fly';
  if (d) {
    items.push({ id: 'header', heading: true, label: d.name, detail: d.detail });
    if (d.vals.length > 1 && app.setState) {
      const offered = stateMenuFor(d.id, d.vals, d.cur);   // a module may leave out what its drive cannot do now (thing-actions.js); it offers that as its own verbs
      for (const v of offered) if (v !== d.cur) item('state:' + v, VERB[v] ? t(VERB[v]) : t('Set to {state}', { state: stateName(v) }), () => app.setState(d.id, v), { recapture: true });
      if (offered.some(v => v !== d.cur)) sep();
    }
    if (app.tv && app.tv.actions) { const tx = app.tv.actions(d.id); if (tx.length) { for (const x of tx) item('tv:' + x.id, x.label, x.run, { recapture: true }); sep(); } }   // the television's remote (tv-live.js)
    { const gx = actionsFor(d.id); if (gx.length) { for (const x of gx) item('act:' + x.id, x.label, x.run, { recapture: true }); sep(); } }   // what a module adds to a thing: the gas cylinder's exchange, the detector's test ... (thing-actions.js)
    if (app.select) {
      item('select', t('Select'), () => app.select(d.id, { focus: false }), { disabled: app.selectedInfo && app.selectedInfo() && app.selectedInfo().id === d.id ? t('already selected') : false });
      item('inspect', t('Show in inspector'), () => { app.select(d.id, { focus: false }); openInspector(); });
    }
    if (app.clearSelection && app.selectedInfo && app.selectedInfo()) item('unselect', t('Unselect'), () => app.clearSelection(), { recapture: true });
    const rid = app.readings ? app.readings.resolve(tg) : null;   // the thing itself, or the room under a click on its floor
    if (rid) item('readings', rid === d.id ? t('Show readings') : t('Show readings of {name}', { name: app.readings.name(rid) }), () => app.readings.open(rid, at || {}));
    if (app.focus && d.obj && !walking && !flying) item('focus', t('Focus the camera on it'), () => app.focus(d.obj));
    if (d.node && app.hideElement) { sep(); item('hide', t('Hide this element'), () => app.hideElement(d.id), { recapture: true }); }
    if (d.node && app.isolateClass) item('isolate', t('Show only {class}', { class: pretty(d.node.c) }), () => app.isolateClass(d.node.c), { recapture: true });
    if (d.th && app.svc && app.svc.showTrace) { sep(); item('trace', t('Trace supply'), () => app.svc.showTrace(d.id), { recapture: true }); }
    if (app.graphTab && ((app.shell && app.shell.openTab) || hasCmd('tab.graph')) && app.select) {
      item('graph', t('Show in graph'), () => { app.select(d.id, { focus: false }); if (hasCmd('tab.graph')) runCmd('tab.graph'); else app.shell.openTab('graph'); });
    }
    sep(); item('copy', t('Copy id'), () => copy(d.id), { recapture: true });
  } else {
    items.push({ id: 'header', heading: true, label: t('View'), detail: '' });
    if (walking && app.walk && app.walk.mouseFree) item('look', t('Look around'), () => app.walk.captureMouse());
    else if (flying && app.fly && app.fly.mouseFree) item('look', t('Look around'), () => app.fly.captureMouse());
    if (app.clearSelection && app.selectedInfo && app.selectedInfo()) item('unselect', t('Unselect'), () => app.clearSelection(), { recapture: true });
    if (app.readings && app.readings.has && app.readings.has('weather')) item('weather', t('Show the weather'), () => app.readings.open('weather', at || {}));
    if (hasCmd('view.reset') || app.reset) item('reset-view', t('Reset the view'), () => (hasCmd('view.reset') ? runCmd('view.reset') : app.reset('view')), { recapture: true });
    if (app.viewport && app.viewport.setLayout) {
      const quad = app.viewport.getLayout() === 'quad';
      item('layout', quad ? t('Single view') : t('Four views'), () => (hasCmd(quad ? 'layout.single' : 'layout.quad') ? runCmd(quad ? 'layout.single' : 'layout.quad') : app.viewport.setLayout(quad ? 'single' : 'quad')));
    }
    if (walking && app.walk) item('leave', t('Leave first person'), () => app.walk.leave());
    else if (flying && app.fly) item('leave', t('Leave fly mode'), () => app.fly.leave());
  }
  const hid = app.hiddenElements ? app.hiddenElements().length : 0;
  if (hid && app.showHiddenElements) { sep(); item('showhidden', t('Show {n} hidden elements', { n: hid }), () => app.showHiddenElements(), { recapture: true }); }
  if (app.setAllClasses && classesIsolated()) { if (!hid) sep(); item('showclasses', t('Show all classes'), () => app.setAllClasses(true), { recapture: true }); }
  while (items.length && items[items.length - 1].sep) items.pop();
  return items;
}

// ---------- the menu ----------
function css() {
  if (document.getElementById('cmenuStyle')) return;
  const st = document.createElement('style'); st.id = 'cmenuStyle';
  st.textContent = `.cmenu{position:fixed;z-index:80;min-width:210px;max-width:min(340px,92vw);max-height:min(76vh,640px);overflow:auto;padding:4px;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);color:var(--ink);font-family:var(--font);-webkit-touch-callout:none;user-select:none}
.cmenu .mi{padding-left:var(--sp-3);cursor:pointer}
.cmenu .ch{padding:6px var(--sp-3) 6px;margin-bottom:4px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
.cmenu .ch b{display:block;font-size:var(--fs-md);font-weight:600}
.cmenu .ch span{display:block;font-size:var(--fs-xs);color:var(--dim)}`;
  document.head.appendChild(st);
}
function recapture() {
  try { if (app.mode === 'walk' && app.walk && app.walk.captureMouse) app.walk.captureMouse(); else if (app.mode === 'fly' && app.fly && app.fly.captureMouse) app.fly.captureMouse(); } catch { /* the browser said no */ }
}
export function close(restore = true) {
  if (!menu) return;
  const m = menu; menu = null; m.el.remove();
  if (restore && m.prev && m.prev.isConnected && m.prev.focus) { try { m.prev.focus({ preventScroll: true }); } catch { /* gone */ } }
  app.emit('contextmenu', { open: false });
}
export const isOpen = () => !!menu;
export function open(x, y, tg, o = {}) {
  close(false); css(); at = { x, y };
  const items = (app.contextMenu && app.contextMenu.itemsFor ? app.contextMenu.itemsFor : itemsFor)(tg), el = document.createElement('div');
  el.className = 'cmenu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', (items[0] && items[0].label) || t('Menu'));
  for (const it of items) {
    if (it.sep) { const s = document.createElement('div'); s.className = 'msep'; s.setAttribute('role', 'separator'); el.append(s); continue; }
    if (it.heading) {
      const h = document.createElement('div'); h.className = 'ch'; h.setAttribute('role', 'presentation');
      const b = document.createElement('b'); b.textContent = it.label; h.append(b);
      if (it.detail) { const s = document.createElement('span'); s.textContent = it.detail; h.append(s); }
      el.append(h); continue;
    }
    const b = document.createElement('button'); b.type = 'button'; b.className = 'mi'; b.setAttribute('role', 'menuitem'); b.tabIndex = -1; b.dataset.id = it.id; b.textContent = it.label;
    if (it.disabled) { b.setAttribute('aria-disabled', 'true'); b.title = typeof it.disabled === 'string' ? it.disabled : ''; }
    b._it = it; el.append(b);
  }
  document.body.append(el);
  const w = el.offsetWidth, h = el.offsetHeight;
  if (o.touch) y += 28;   // below the finger, not under it
  let px = Math.max(4, Math.min(x, innerWidth - w - 4)), py = y + h > innerHeight - 4 ? Math.max(4, y - h - (o.touch ? 56 : 0)) : y;
  if (py + h > innerHeight - 4) py = 4;
  el.style.left = px + 'px'; el.style.top = py + 'px';
  menu = { el, items, prev: document.activeElement, fromLocked: !!o.fromLocked, at: performance.now(), holding: !!o.touch, released: 0, size: [innerWidth, innerHeight] };
  const live = () => [...el.querySelectorAll('.mi')], enabled = () => live().filter(b => b.getAttribute('aria-disabled') !== 'true');
  const focusAt = (list, i) => {   // the page must not scroll: only the menu, when it is taller than the screen
    if (!list.length) return; const b = list[(i + list.length) % list.length]; b.focus({ preventScroll: true });
    if (b.offsetTop < el.scrollTop) el.scrollTop = b.offsetTop - 4; else if (b.offsetTop + b.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = b.offsetTop + b.offsetHeight - el.clientHeight + 4;
  };
  const activate = b => {
    const it = b && b._it; if (!it || b.getAttribute('aria-disabled') === 'true') return;
    const m = menu; close(true);
    try { it.run(); } catch { /* guarded */ }
    if (m && m.fromLocked && it.recapture) recapture();
  };
  el.addEventListener('click', e => {
    if (menu && (menu.holding || performance.now() - menu.released < 450)) return;   // the release of the press that opened it is not a choice
    const b = e.target.closest && e.target.closest('.mi'); if (b) activate(b);
  });
  el.addEventListener('keydown', e => {
    const l = enabled(), i = l.indexOf(document.activeElement), k = e.key;
    if (k === 'ArrowDown') { e.preventDefault(); focusAt(l, i < 0 ? 0 : i + 1); }
    else if (k === 'ArrowUp') { e.preventDefault(); focusAt(l, i < 0 ? -1 : i - 1); }
    else if (k === 'Home') { e.preventDefault(); focusAt(l, 0); }
    else if (k === 'End') { e.preventDefault(); focusAt(l, l.length - 1); }
    else if ((k === 'Enter' || k === ' ') && i >= 0) { e.preventDefault(); activate(l[i]); }
    else if (k === 'Escape') { e.preventDefault(); const m = menu; close(true); if (m && m.fromLocked) recapture(); }
    else if (k === 'Tab') { e.preventDefault(); focusAt(l, i + (e.shiftKey ? -1 : 1)); }
    e.stopPropagation();   // the keys of the menu are not the walker's (E, Space, F, W A S D)
  });
  focusAt(enabled(), 0);
  app.emit('contextmenu', { open: true, items: items.map(i => i.id) });
  return items;
}

// ---------- who opens it ----------
function openFromPointer(x, y, touch) {
  const cv = cvOf(); if (!cv) return;
  const locked = document.pointerLockElement === cv && (app.mode === 'walk' || app.mode === 'fly');
  if (locked) {   // the crosshair is the aim: free the mouse so the menu can be used, and open it there
    const r = cv.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const tg = app.mode === 'walk' ? target() : target(cx, cy);
    try { (app.mode === 'walk' ? app.walk : app.fly).freeMouse(); } catch { /* ignore */ }
    open(cx + 10, cy + 10, tg, { fromLocked: true }); return;
  }
  open(x, y, target(x, y), { touch });
}
function inWalkStick(e) {
  if (app.mode !== 'walk' && app.mode !== 'fly') return false;
  const r = cvOf().getBoundingClientRect(); return e.clientX - r.left < r.width * 0.4;   // the left of a touch screen is the stick
}
const cancelLP = () => { if (lp) { clearTimeout(lp.timer); lp = null; } };

export function initContextMenu() {
  if (app.contextMenu) return app.contextMenu;
  const cv = cvOf(); if (!cv) return null;
  cv.style.webkitTouchCallout = 'none';
  addEventListener('pointerdown', e => {
    if (menu && !menu.el.contains(e.target)) {   // a click elsewhere closes it; on the 3D view that click is only for closing
      close(false);
      if (e.button === 0 && e.target === cv) { e.stopPropagation(); e.preventDefault(); return; }
    }
    if (lp && e.pointerId !== lp.id) cancelLP();
    if (e.target !== cv) { rd = null; return; }
    if (e.pointerType === 'touch') { if (e.isPrimary && !inWalkStick(e)) { cancelLP(); lp = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: setTimeout(() => { const p = lp; lp = null; if (p) { try { navigator.vibrate && navigator.vibrate(8); } catch { /* none */ } openFromPointer(p.x, p.y, true); } }, 550) }; } return; }
    if (e.button === 2) rd = { x: e.clientX, y: e.clientY, id: e.pointerId };
  }, true);
  addEventListener('pointermove', e => { if (lp && lp.id === e.pointerId && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) cancelLP(); }, true);
  addEventListener('pointerup', e => {
    if (menu && menu.holding) { menu.holding = false; menu.released = performance.now(); }
    if (lp && lp.id === e.pointerId) cancelLP();
    if (e.button !== 2 || !rd || rd.id !== e.pointerId) return;
    const moved = Math.hypot(e.clientX - rd.x, e.clientY - rd.y); rd = null;
    // a drag is the pan; with a tool in the hand a press held more than 200 ms was the zoom (tools.js), only a short click is the menu
    if (moved <= 5 && !(app.tools && app.tools.rightHold && app.tools.rightHold())) openFromPointer(e.clientX, e.clientY);
  }, true);
  addEventListener('pointercancel', e => { if (lp && lp.id === e.pointerId) cancelLP(); if (rd && rd.id === e.pointerId) rd = null; }, true);
  addEventListener('contextmenu', e => { if (e.target === cv || (menu && menu.el.contains(e.target))) e.preventDefault(); }, true);
  addEventListener('wheel', e => { if (menu && !menu.el.contains(e.target)) close(false); }, { capture: true, passive: true });
  addEventListener('scroll', e => { if (menu && !menu.el.contains(e.target) && performance.now() - menu.at > 400) close(false); }, true);
  addEventListener('blur', () => close(false));
  addEventListener('resize', () => { if (menu && (innerWidth !== menu.size[0] || Math.abs(innerHeight - menu.size[1]) > 150)) close(false); });   // a phone's address bar resizes the view a little
  for (const ev of ['mode', 'layout']) app.on(ev, () => close(false));
  app.on('walk', e => { if (menu && e && e.mouse === 'captured') close(false); });
  app.contextMenu = { open, close, isOpen, itemsFor, target };
  try { initReadings(); } catch (e) { console.warn('[building] readings did not start', e); }   // starts the recorder of the readings (readings.js)
  return app.contextMenu;
}
