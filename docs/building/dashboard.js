// The application shell: the rail, the side panel, the inspector, the bottom panel and their sizes, the top-right
// controls, theme and density, resizing the renderer. The markup is in building.html; this module wires it.
// app.shell = { openSide(id), closeSide(), toggleSide(), openInspector(), closeInspector(), openTab(id), closeBottom(),
//               toggleBottom(), maximiseBottom(on), setDock('bottom'|'right'), toggleZen(on), state(), onTab(id, fn), setTheme(t), setDensity(d), setUnits(u) }
// The bottom panel sits under the viewport (dock 'bottom') or is a column of the workspace on its right (dock 'right', only above 900 px:
// under that the saved choice is kept and the panel is at the bottom). With the dock on the right the inspector floats over the viewport
// when the three columns would leave the viewport under 420 px.
import { app } from './app.js';
import { icon } from './icons.js';
import { $, ui, saveUi, isNarrow, isMedium, has, esc, nf } from './shared.js';
import { t, lang, LANGS, setLang } from './i18n.js';
import { showMenu } from './menus.js';
import { runCommand } from './commands.js';
import { setTrackpadMode } from './mouse-look.js';

const RAIL = [['explore', t('Explore'), 'explore', t('Explore')], ['display', t('Display'), 'eye', lang === 'en' ? 'Display' : t('Display (rail)')], ['services', t('Services'), 'services', lang === 'en' ? 'Services' : t('Services (rail)')], ['sun', t('Sun and look'), 'sun', t('Sun')], ['thermal', t('Thermal'), 'thermal', t('Thermal')], ['weather', t('Weather'), 'cloud', t('Weather')], ['states', t('States'), 'states', t('States')], ['materials', t('Materials'), 'swatch', t('Materials')],
  // the analysis panes (README "Analysis panes"): structure-ui.js, bridges-ui.js, wind-ui.js, equations-ui.js fill them when they open
  ['structure', t('Structure (FEA)'), 'structure', t('Structure')], ['bridges', t('Thermal bridges'), 'bridge', t('Bridges')], ['wind', t('Wind'), 'wind', t('Wind')], ['equations', t('Equations'), 'sigma', t('Equations')],
  ['query', t('Queries'), 'query', t('Queries')]];
const TABS = [['console', 'SPARQL'], ['terminal', t('Terminal')], ['results', t('Results')], ['validate', t('Validate')], ['graph', t('Graph')], ['thermal', t('Thermal')], ['energy', t('Energy')], ['weather', t('Weather')], ['scenarios', t('Scenarios')], ['materials', t('Materials')], ['logs', t('Logs')]];
const hooks = {}, sideHooks = {};   // id -> [fn]
const root = document.documentElement;
let tabEls = {}, railEls = {};

// ---------- sizes and the renderer ----------
let rzT = 0;
export function notifyResize() {
  clearTimeout(rzT);
  rzT = setTimeout(() => {
    dispatchEvent(new Event('resize'));
    if (app.viewport && app.viewport.resize) { try { app.viewport.resize(); } catch { /* the other module */ } }
    if (app.graphView && app.graphView.resize) app.graphView.resize();
    app.requestRender && app.requestRender();
    app.emit('shellresize', { w: $('stage').clientWidth, h: $('stage').clientHeight });
  }, 60);
}
const dockRight = () => ui.dock === 'right' && !isMedium();
const dockPx = () => (dockRight() ? (ui.botOpen ? ui.dockW : 34) : 0);   // a closed right dock is a 34 px strip
const inspFloats = () => !isMedium() && dockRight() && !!ui.insp && innerWidth - 48 - (ui.side ? ui.sideW : 0) - ui.inspW - dockPx() < 420;
const maxSide = () => Math.max(220, innerWidth - 48 - (ui.insp && !isMedium() && !inspFloats() ? ui.inspW : 0) - dockPx() - 320);
const maxInsp = () => Math.max(240, innerWidth - 48 - (ui.side ? ui.sideW : 0) - dockPx() - 320);
// the fixed rows of the page (the running line, the top bar, the status bar) as the stylesheet sets them: a row added there needs no change here
const rowsPx = () => { const s = getComputedStyle(document.documentElement); return ['--mq-h', '--bar-h', '--status-h'].reduce((a, k) => a + (parseFloat(s.getPropertyValue(k)) || 0), 0); };
const maxBot = () => Math.max(140, innerHeight - rowsPx() - 200);
const maxDock = () => Math.max(280, innerWidth - 48 - (ui.side ? ui.sideW : 0) - 320);
function placeBottom(right) {   // the bottom panel is one element: a row of the page, or the last column of the workspace
  const b = $('bottom'), w = $('work'), a = $('app');
  if (right) { if (b.parentElement !== w) w.append(b); } else if (b.parentElement !== a) a.insertBefore(b, $('statusbar'));
}
let btKey = '';
function applySizes() {
  const narrow = isNarrow(), right = dockRight();
  if (narrow) { if (ui.botOpen) { ui.side = null; ui.insp = false; } else if (ui.insp) ui.side = null; for (const [k, b] of Object.entries(railEls)) b.setAttribute('aria-selected', String(k === ui.side)); }
  root.dataset.dock = right ? 'right' : 'bottom'; placeBottom(right);
  ui.dockW = Math.min(Math.max(ui.dockW, 280), maxDock());
  const fl = inspFloats(); root.toggleAttribute('data-insp-float', fl); root.toggleAttribute('data-zen', !!ui.zen);
  ui.sideW = Math.min(Math.max(ui.sideW, 220), maxSide()); ui.inspW = Math.min(Math.max(ui.inspW, 240), maxInsp()); ui.botH = Math.min(Math.max(ui.botH, 120), maxBot());
  root.style.setProperty('--side-w', ui.side && !narrow ? ui.sideW + 'px' : '0px');
  root.style.setProperty('--insp-w', ui.insp && !isMedium() && !fl ? ui.inspW + 'px' : '0px');
  root.style.setProperty('--bot-h', ui.botH + 'px');
  root.style.setProperty('--dock-w', dockPx() + 'px');
  $('side').hidden = !ui.side; $('inspector').hidden = !ui.insp;
  $('rzSide').hidden = !ui.side || narrow; $('rzInsp').hidden = !ui.insp || isMedium() || fl;
  const b = $('bottom'); b.classList.toggle('closed', !ui.botOpen); b.classList.toggle('max', !!(ui.botMax && ui.botOpen));
  const rz = $('rzBot'); rz.hidden = !ui.botOpen || ui.botMax || narrow;
  rz.setAttribute('aria-orientation', right ? 'vertical' : 'horizontal'); rz.dataset.dir = right ? '-' : '+';
  // the handles that bring the collapsed panels back, and the way out of "focus the viewport"
  const hs = $('hSide'), hi = $('hInsp'), ze = $('zenExit'), zb = $('zenBtn');
  if (hs) { hs.hidden = !!ui.side || narrow || !!ui.zen; hi.hidden = !!ui.insp || narrow || !!ui.zen; ze.hidden = !ui.zen; }
  if (zb) zb.setAttribute('aria-pressed', String(!!ui.zen));
  const key = [right, ui.botOpen, ui.botMax, isMedium()].join(); if (key !== btKey) { btKey = key; syncBotButtons(); }
}
function layoutChanged() { applySizes(); saveUi(); notifyResize(); app.emit('shell', state()); }

// ---------- side panel ----------
export function openSide(id) {
  if (!RAIL.some(r => r[0] === id)) throw new Error('No side panel "' + id + '". Panels: ' + RAIL.map(r => r[0]).join(', ') + '.');
  ui.zen = null;
  if (isNarrow()) { ui.insp = false; ui.botOpen = false; } else if (isMedium()) ui.insp = false;
  ui.side = id; document.querySelectorAll('#side .pane').forEach(p => { p.hidden = p.dataset.pane !== id; });
  for (const [k, b] of Object.entries(railEls)) { b.setAttribute('aria-selected', String(k === id)); b.tabIndex = k === id ? 0 : -1; }
  if (railEls[id] && railEls[id].scrollIntoView) railEls[id].scrollIntoView({ block: 'nearest', inline: 'nearest' });   // the rail scrolls (thirteen entries): keep the open one in view
  layoutChanged(); (sideHooks[id] || []).forEach(f => { try { f(); } catch (e) { console.error('[building] panel hook failed', e); } });
  app.emit('panel', { side: id });
}
export function closeSide() { if (ui.side) ui.lastSide = ui.side; ui.side = null; for (const b of Object.values(railEls)) b.setAttribute('aria-selected', 'false'); layoutChanged(); app.emit('panel', { side: null }); }
export const toggleSide = () => (ui.side ? closeSide() : openSide(ui.lastSide || 'explore'));
// ---------- inspector ----------
export function openInspector(opts = {}) {
  ui.zen = null;
  if (isNarrow()) { ui.side = ui.side && opts.keepSide ? ui.side : null; ui.botOpen = false; if (!ui.side) for (const b of Object.values(railEls)) b.setAttribute('aria-selected', 'false'); }
  if (isMedium() && !isNarrow() && ui.side) { ui.lastSide = ui.side; ui.side = null; for (const b of Object.values(railEls)) b.setAttribute('aria-selected', 'false'); }
  ui.insp = true; if (!opts.auto) ui.inspClosed = false; layoutChanged(); app.emit('panel', { inspector: true });
}
export function closeInspector(auto) { ui.insp = false; if (!auto) ui.inspClosed = true; layoutChanged(); app.emit('panel', { inspector: false }); }
export const toggleInspector = () => (ui.insp ? closeInspector() : openInspector());

// ---------- bottom panel ----------
export function openTab(id, opts = {}) {
  if (!TABS.some(t => t[0] === id)) throw new Error('No tab "' + id + '". Tabs: ' + TABS.map(t => t[0]).join(', ') + '.');
  ui.zen = null;
  if (isNarrow()) { ui.side = null; ui.insp = false; for (const b of Object.values(railEls)) b.setAttribute('aria-selected', 'false'); }
  ui.botTab = id; ui.botOpen = true;
  document.querySelectorAll('#btBody .tp').forEach(p => p.classList.toggle('on', p.dataset.tab === id));
  for (const [k, b] of Object.entries(tabEls)) { b.setAttribute('aria-selected', String(k === id)); b.tabIndex = k === id ? 0 : -1; }
  layoutChanged(); revealTab(id);
  (hooks[id] || []).forEach(f => { try { f(opts); } catch (e) { console.error('[building] tab hook failed', e); } });
  setBadge(id, null);
  app.emit('tab', { tab: id });
}
export function closeBottom() { ui.botOpen = false; ui.botMax = false; syncBotButtons(); layoutChanged(); app.emit('tab', { tab: null }); }
export const toggleBottom = () => (ui.botOpen ? closeBottom() : openTab(ui.botTab || 'console'));
export function maximiseBottom(on) { ui.botMax = on == null ? !ui.botMax : !!on; if (ui.botMax && !ui.botOpen) ui.botOpen = true; syncBotButtons(); layoutChanged(); }
function syncBotButtons() {
  const mx = $('btMax'), cl = $('btClose'), dk = $('btDock'); if (!mx) return;
  const right = dockRight();
  mx.setAttribute('aria-pressed', String(!!ui.botMax)); mx.innerHTML = icon(ui.botMax ? 'minimise' : 'maximise'); mx.title = ui.botMax ? t('Restore the panel size') : t('Maximise the panel'); mx.setAttribute('aria-label', mx.title);
  cl.innerHTML = icon(right ? (ui.botOpen ? 'chevronRight' : 'chevronLeft') : (ui.botOpen ? 'chevronDown' : 'chevronUp')); cl.title = ui.botOpen ? t('Collapse the panel') : t('Open the panel'); cl.setAttribute('aria-label', cl.title);
  cl.setAttribute('aria-expanded', String(!!ui.botOpen));
  dk.hidden = isMedium(); dk.innerHTML = icon(right ? 'panelBottom' : 'panelRight'); dk.title = right ? t('Dock bottom') : t('Dock right'); dk.setAttribute('aria-label', dk.title);
}
// the tab strip scrolls when the tabs do not fit (a narrow right dock): keep the selected one in view
function revealTab(id) {
  const b = tabEls[id], c = $('btTabs'); if (!b || !c || c.scrollWidth <= c.clientWidth) return;
  const l = b.getBoundingClientRect().left - c.getBoundingClientRect().left + c.scrollLeft, r = l + b.offsetWidth;
  if (l < c.scrollLeft + 36) c.scrollLeft = Math.max(0, l - 36); else if (r > c.scrollLeft + c.clientWidth - 36) c.scrollLeft = r - c.clientWidth + 36;   // 36 px: the scroll buttons sit over the ends
}
export function setDock(pos) {
  if (pos !== 'bottom' && pos !== 'right') throw new Error('dock must be "bottom" or "right".');
  ui.dock = pos;
  if (pos === 'right' && isMedium()) { layoutChanged(); app.notify(t('The right dock needs a wider window: the panel stays at the bottom here.')); app.emit('dock', { dock: 'bottom', saved: pos }); return 'bottom'; }
  if (!ui.botOpen && !isNarrow()) openTab(ui.botTab || 'console'); else layoutChanged();
  revealTab(ui.botTab);
  app.emit('dock', { dock: dockRight() ? 'right' : 'bottom', saved: pos }); return dockRight() ? 'right' : 'bottom';
}
// "Focus the viewport": collapse both sidebars and the bottom panel, and bring them back as they were
export function toggleZen(on) {
  const want = on == null ? !ui.zen : !!on;
  if (want === !!ui.zen) return !!ui.zen;
  if (want) {
    ui.zen = { side: ui.side, insp: !!ui.insp, bot: !!ui.botOpen };
    if (ui.side) ui.lastSide = ui.side;
    ui.side = null; ui.insp = false; ui.botOpen = false; ui.botMax = false;
    for (const b of Object.values(railEls)) b.setAttribute('aria-selected', 'false');
    layoutChanged(); app.emit('panel', { side: null }); app.emit('panel', { inspector: false }); app.emit('tab', { tab: null });
    app.notify(t('Focus on the viewport. Press Z to bring the panels back.'));
  } else {
    const z = ui.zen; ui.zen = null;
    if (z.side) openSide(z.side);
    if (z.insp) openInspector({ auto: true });
    if (z.bot) openTab(ui.botTab || 'console'); else layoutChanged();
    app.notify('');
  }
  return !!ui.zen;
}
const badges = {};
export function setBadge(tab, text, hot) {
  const b = tabEls[tab]; if (!b) return; let s = b.querySelector('.badge');
  if (text == null || text === '') { if (s) s.remove(); return; }
  if (!s) { s = document.createElement('span'); s.className = 'badge'; b.append(s); }
  s.textContent = text; s.classList.toggle('hot', !!hot); badges[tab] = text;
}
export const onTab = (id, fn) => { (hooks[id] = hooks[id] || []).push(fn); };
export const onSide = (id, fn) => { (sideHooks[id] = sideHooks[id] || []).push(fn); };

// ---------- resizers ----------
function dragger(el, axisOf, get, set) {
  const axisNow = () => (typeof axisOf === 'function' ? axisOf() : axisOf);
  el.addEventListener('pointerdown', e => {
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add('drag');
    const x0 = e.clientX, y0 = e.clientY, v0 = get(), axis = axisNow();
    const mv = ev => { set(v0 + (axis === 'x' ? ev.clientX - x0 : y0 - ev.clientY) * (el.dataset.dir === '-' ? -1 : 1)); applySizes(); };
    const up = () => { el.classList.remove('drag'); el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); saveUi(); notifyResize(); };
    el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  });
  el.addEventListener('keydown', e => {   // the separator is a keyboard control too
    const step = e.shiftKey ? 40 : 12; let d = 0; const axis = axisNow();
    if (axis === 'x') d = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0; else d = e.key === 'ArrowUp' ? step : e.key === 'ArrowDown' ? -step : 0;
    if (!d) return; e.preventDefault(); set(get() + d * (el.dataset.dir === '-' ? -1 : 1)); layoutChanged();
  });
}

// ---------- the top-right controls ----------
const CAMERA = [['orbit', t('Orbit'), 'orbit'], ['walk', t('First person'), 'walk'], ['fly', t('Fly'), 'fly']];
const LAYOUT = [['single', t('Single view'), 'single'], ['quad', t('Four views'), 'quad']];
function setCameraMode(m) {
  if (has('camera.setMode')) return app.camera.setMode(m);
  if (m === 'walk') { return app.walk.active ? app.walk.leave({ animate: true }) : app.walk.enter({ animate: true }); }
  if (m === 'orbit' && app.mode === 'walk') return app.walk.leave();
  if (m === 'orbit') return;
  app.notify(t('Fly mode is not available yet.'));
}
function buildTopRight() {
  const box = $('topright');
  box.innerHTML = `<div class="seg" id="camSeg" role="group" aria-label="${t('Camera mode')}">${CAMERA.map(([id, nm, ic]) => `<button class="segb" type="button" data-cam="${id}" ${id === 'walk' ? 'id="walkBtn"' : ''} title="${nm}${id === 'walk' ? ' (F)' : id === 'orbit' ? ' (O)' : ' (Shift+F)'}" aria-label="${nm}" aria-pressed="false">${icon(ic)}<span class="hide-md">${nm}</span></button>`).join('')}</div>
    <div class="seg hide-sm" id="layoutSeg" role="group" aria-label="${t('Layout')}">${LAYOUT.map(([id, nm, ic]) => `<button class="segb" type="button" data-lay="${id}" title="${nm}" aria-label="${nm}" aria-pressed="false">${icon(ic)}</button>`).join('')}</div>
    <button class="qchip" type="button" id="qChip" aria-haspopup="menu" aria-label="${t('Quality')}"><span id="qChipT">…</span></button>
    <span class="sepv hide-sm"></span>
    <button class="btn sm" type="button" id="resetBtn" aria-haspopup="menu" title="${t('Reset')}">${icon('reset')}<span class="hide-md">${t('Reset')}</span></button>
    <button class="ibtn hide-sm" type="button" id="settingsBtn" title="${t('Settings')}" aria-label="${t('Settings')}">${icon('settings')}</button>
    <button class="ibtn hide-sm" type="button" id="langBtn" aria-haspopup="menu" title="${t('Language')}" aria-label="${t('Language')}" style="font-size:var(--fs-xs);font-weight:600;letter-spacing:.04em">${lang.toUpperCase()}</button>
    <button class="ibtn hide-sm" type="button" id="zenBtn" title="${t('Focus the viewport')} (Z)" aria-label="${t('Focus the viewport')}" aria-pressed="false">${icon('single')}</button>
    <button class="ibtn hide-sm" type="button" id="fullBtn" title="${t('Full screen')}" aria-label="${t('Full screen')}">${icon('fullscreen')}</button>`;
  box.querySelectorAll('[data-cam]').forEach(b => b.addEventListener('click', () => setCameraMode(b.dataset.cam)));
  box.querySelectorAll('[data-lay]').forEach(b => b.addEventListener('click', () => { if (has('viewport.setLayout')) app.viewport.setLayout(b.dataset.lay); }));
  $('langBtn').onclick = e => showMenu(e.currentTarget, LANGS.map(([code, name]) => ({ label: name, radio: () => code === lang, run: () => changeLang(code) })), { label: t('Language') });
  $('zenBtn').onclick = () => runCommand('view.zen');
  $('fullBtn').onclick = () => { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen && document.documentElement.requestFullscreen().catch(() => app.notify(t('Full screen is not allowed here.'))); };
  syncTop();
}
export function syncTop() {
  const mode = app.mode || 'orbit', cm = has('camera.getMode') ? app.camera.getMode() : mode;
  document.querySelectorAll('[data-cam]').forEach(b => {
    const id = b.dataset.cam, off = id === 'fly' && !has('camera.setMode');
    b.setAttribute('aria-pressed', String(id === cm)); b.classList.toggle('on', id === cm);
    if (off) { b.setAttribute('aria-disabled', 'true'); b.title = t('Fly mode: not available yet'); } else b.removeAttribute('aria-disabled');
  });
  const lay = has('viewport.getLayout') ? app.viewport.getLayout() : (app.viewport && app.viewport.layout) || 'single';
  document.querySelectorAll('[data-lay]').forEach(b => {
    const off = !has('viewport.setLayout'); b.setAttribute('aria-pressed', String(b.dataset.lay === lay)); b.classList.toggle('on', b.dataset.lay === lay);
    if (off) { b.setAttribute('aria-disabled', 'true'); b.title = t('{name}: not available yet', { name: b.dataset.lay === 'quad' ? t('Four views') : t('Single view') }); } else b.removeAttribute('aria-disabled');
  });
  const q = $('qChipT'); if (q) { const fm = app.perf && app.perf.renderMs; const qn = (app.getQuality ? app.getQuality() : '').replace(/^./, c => c.toUpperCase()); q.textContent = (lang === 'en' ? qn : t(qn)) + (fm ? ' · ' + nf(fm, 0) + ' ms' : ''); }
}

// ---------- theme, density, units ----------
export function setTheme(t) { ui.theme = t === 'light' ? 'light' : 'dark'; root.dataset.theme = ui.theme; saveUi(); app.emit('theme', { theme: ui.theme }); app.requestRender(); }
export function setDensity(d) { ui.density = d === 'comfortable' ? 'comfortable' : 'compact'; root.dataset.density = ui.density; saveUi(); layoutChanged(); }
export function setUnits(u) { ui.units = u === 'imperial' ? 'imperial' : 'metric'; saveUi(); app.emit('units', { units: ui.units }); app.refreshInfo && app.refreshInfo(); }
// trackpad in first person and flight (mouse-look.js): 'auto' tells a two-finger scroll from a mouse wheel, 'on' lets every wheel look around, 'off' keeps the wheel for the instruments
export function setTrackpad(m) { ui.trackpad = setTrackpadMode(m); saveUi(); return ui.trackpad; }
// the stair in first person: by hand (default) or the scripted climb on E and when walking into it (walk.js reads ui.stairsAuto)
export function setStairsAuto(v) { ui.stairsAuto = v === true || v === 'on'; saveUi(); if (app.walk && app.walk.setStairsAuto) app.walk.setStairsAuto(ui.stairsAuto); return ui.stairsAuto; }
// switch the language: the page reloads, in the same view (the shareable link carries it)
export function changeLang(l, quiet) {
  const to = LANGS.find(x => x[0] === l); if (!to || l === lang) return false;
  let url; try { url = app.link && app.link.url ? app.link.url() : undefined; } catch { url = undefined; }
  if (app.log && !quiet) app.log('info', 'user', t('Language: {name}', { name: to[1] }), { language: l });
  return setLang(l, url);
}
export function openSettings() {
  const d = document.createElement('div'); d.className = 'dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', t('Settings'));
  const row = (label, key, opts, cur = ui[key]) => `<div class="row"><span>${label}</span><div class="seg" role="group" aria-label="${label}">${opts.map(([v, nm]) => `<button class="segb" type="button" data-k="${key}" data-v="${v}" aria-pressed="${cur === v}">${nm}</button>`).join('')}</div></div>`;
  d.innerHTML = `<div class="dlg-card" style="width:min(380px,94vw)"><div class="dlg-head"><h2>${t('Settings')}</h2><button class="ibtn" type="button" data-x aria-label="${t('Close')}">${icon('close')}</button></div><div class="settings">${row(t('Theme'), 'theme', [['dark', t('Dark')], ['light', t('Light')]])}${row(t('Density'), 'density', [['compact', t('Compact')], ['comfortable', t('Comfortable')]])}${row(t('Units'), 'units', [['metric', t('Metric')], ['imperial', t('Imperial')]])}<p class="note">${t('Units change how the inspector shows lengths and areas. The data stays metric.')}</p>${row(t('Language'), 'lang', LANGS, lang)}${row(t('Trackpad: scroll looks around'), 'trackpad', [['auto', t('Auto')], ['on', t('On')], ['off', t('Off')]], ui.trackpad || 'auto')}<p class="note">${t('In first person and flight. Auto looks around with a two-finger scroll and keeps the mouse wheel for the instruments; a pinch zooms.')}</p>${row(t('Stairs: climb automatically'), 'stairs', [['off', t('Off')], ['on', t('On')]], ui.stairsAuto ? 'on' : 'off')}<p class="note">${t('Off: you walk onto the stair and climb it step by step. On: E, a click or walking into the stair climbs it for you.')}</p>${row(t('Vision: scanlines and vignette'), 'visionfx', [['off', t('Off')], ['on', t('On')]], app.vision && app.vision.fx().scan ? 'on' : 'off')}<p class="note">${t('A light overlay on the vision modes (B). It is off when the system asks for less motion.')}</p></div></div>`;
  document.body.append(d);
  const close = () => { d.remove(); $('settingsBtn') && $('settingsBtn').focus(); };
  d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-x]')) close(); const b = e.target.closest('[data-k]'); if (!b) return; ({ theme: setTheme, density: setDensity, units: setUnits, lang: changeLang, trackpad: setTrackpad, stairs: setStairsAuto, visionfx: v => app.vision && app.vision.setFx({ scan: v === 'on' }) })[b.dataset.k](b.dataset.v); d.querySelectorAll(`[data-k="${b.dataset.k}"]`).forEach(x => x.setAttribute('aria-pressed', String(x === b))); });
  d.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
  const f = d.querySelector('button[aria-pressed="true"]'); f && f.focus();
}

// ---------- the keyboard side of the rail and the tabs ----------
function tabKeys(container, sel, vertical) {
  container.addEventListener('keydown', e => {
    const bs = [...container.querySelectorAll(sel)], i = bs.indexOf(document.activeElement); if (i < 0) return;
    const nx = vertical ? 'ArrowDown' : 'ArrowRight', pv = vertical ? 'ArrowUp' : 'ArrowLeft';
    let j = -1; if (e.key === nx) j = (i + 1) % bs.length; else if (e.key === pv) j = (i - 1 + bs.length) % bs.length; else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = bs.length - 1;
    if (j < 0) return; e.preventDefault(); bs[j].focus(); bs[j].click();
  });
}

// The tab strip scrolls when the tabs do not fit (a narrow window, a narrow right dock): arrow buttons at the ends, shown only when there is more
// on that side, and a fade at the edge; the selected tab is kept in view (revealTab). The wheel and touch drag scroll it too.
function tabStripScroll(tb) {
  const wrap = document.createElement('div'); wrap.className = 'tabs-wrap'; tb.parentElement.insertBefore(wrap, tb);
  const mk = (dir, ic, label) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'ibtn tabs-nav ' + dir; b.innerHTML = icon(ic); b.title = label; b.setAttribute('aria-label', label); b.tabIndex = -1; b.hidden = true; b.addEventListener('click', () => tb.scrollBy({ left: (dir === 'prev' ? -1 : 1) * Math.max(120, tb.clientWidth * 0.6), behavior: 'smooth' })); return b; };
  const prev = mk('prev', 'chevronLeft', t('Earlier tabs')), next = mk('next', 'chevronRight', t('More tabs'));
  wrap.append(prev, tb, next);
  const upd = () => { const max = tb.scrollWidth - tb.clientWidth, l = tb.scrollLeft > 2, r = tb.scrollLeft < max - 2; prev.hidden = !l; next.hidden = !r; wrap.classList.toggle('can-l', l); wrap.classList.toggle('can-r', r); };
  tb.addEventListener('scroll', upd, { passive: true }); if (typeof ResizeObserver !== 'undefined') new ResizeObserver(upd).observe(tb); addEventListener('resize', upd); upd();
  app.on('shell', upd); app.on('tab', upd);
}

export function initDashboard() {
  root.dataset.theme = ui.theme; root.dataset.density = ui.density;
  // rail
  const rail = $('rail');
  rail.innerHTML = RAIL.map(([id, nm, ic, sh]) => `<button class="rb" type="button" role="tab" id="rail-${id}" data-pane="${id}" aria-selected="false" aria-controls="pane-${id}" title="${nm}" aria-label="${nm}" tabindex="-1">${icon(ic)}<span>${sh}</span></button>`).join('') + '<span class="grow"></span>';
  rail.querySelectorAll('.rb').forEach(b => { railEls[b.dataset.pane] = b; b.addEventListener('click', () => { if (ui.side === b.dataset.pane) { ui.lastSide = ui.side; closeSide(); } else openSide(b.dataset.pane); }); });
  tabKeys(rail, '.rb', true);
  const mqN = matchMedia('(max-width:640px)'); const setOrient = () => rail.setAttribute('aria-orientation', mqN.matches ? 'horizontal' : 'vertical'); setOrient(); mqN.addEventListener('change', () => { setOrient(); applySizes(); });
  matchMedia('(max-width:900px)').addEventListener('change', () => { applySizes(); notifyResize(); });
  // the chevrons and the handles run the same commands as the keys (side.toggle Mod+B, insp.toggle I); focus goes to the control that undoes it
  const via = (id, focusSel) => Promise.resolve(runCommand(id)).then(() => { const f = [...document.querySelectorAll(focusSel)].find(x => !x.hidden && x.offsetParent !== null); if (f) f.focus(); });
  document.querySelectorAll('[data-close-side]').forEach(b => { b.innerHTML = icon('chevronLeft'); b.setAttribute('aria-expanded', 'true'); b.onclick = () => via('side.toggle', '#hSide, #rail .rb[aria-selected="true"]'); });
  document.querySelectorAll('[data-close-insp]').forEach(b => { b.innerHTML = icon('chevronRight'); b.setAttribute('aria-expanded', 'true'); b.onclick = () => via('insp.toggle', '#hInsp'); });
  $('hSide').innerHTML = icon('chevronRight'); $('hSide').onclick = () => via('side.toggle', '#side [data-close-side]');
  $('hInsp').innerHTML = icon('chevronLeft'); $('hInsp').onclick = () => via('insp.toggle', '#inspector [data-close-insp]');
  $('zenExit').innerHTML = icon('single') + '<span>' + t('Show the panels') + '</span>'; $('zenExit').onclick = () => runCommand('view.zen');
  $('insClear').innerHTML = icon('close'); $('insClear').onclick = () => { app.clearSelection && app.clearSelection(); };
  $('insClear').title = t('Clear the selection');
  // bottom tabs
  const tb = $('btTabs');
  tb.innerHTML = TABS.map(([id, nm]) => `<button class="tab" type="button" role="tab" id="tab-${id}" data-tab="${id}" aria-selected="false" aria-controls="tp-${id}" tabindex="-1">${nm}</button>`).join('');
  tb.querySelectorAll('.tab').forEach(b => { tabEls[b.dataset.tab] = b; b.addEventListener('click', () => { if (ui.botOpen && ui.botTab === b.dataset.tab && b.dataset.clicked) closeBottom(); else openTab(b.dataset.tab); }); });
  tb.addEventListener('pointerdown', e => { const b = e.target.closest('.tab'); tb.querySelectorAll('.tab').forEach(x => delete x.dataset.clicked); if (b && ui.botOpen && ui.botTab === b.dataset.tab) b.dataset.clicked = '1'; });
  tabKeys(tb, '.tab', false);
  $('btActions').innerHTML = `<button class="ibtn" type="button" id="btDock"></button><button class="ibtn" type="button" id="btMax" aria-pressed="false"></button><button class="ibtn" type="button" id="btClose"></button>`;
  $('btMax').onclick = () => maximiseBottom(); $('btClose').onclick = () => (ui.botOpen ? closeBottom() : openTab(ui.botTab));
  $('btDock').onclick = () => { Promise.resolve(runCommand(dockRight() ? 'panel.dock.bottom' : 'panel.dock.right')).then(() => { const d = $('btDock'); if (d && !d.hidden) d.focus(); }); };
  tb.addEventListener('wheel', e => { if (tb.scrollWidth > tb.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { tb.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
  tabStripScroll(tb);
  syncBotButtons();
  // resizers
  $('rzSide').dataset.dir = '+'; $('rzInsp').dataset.dir = '-';
  dragger($('rzSide'), 'x', () => ui.sideW, v => { ui.sideW = v; });
  dragger($('rzInsp'), 'x', () => ui.inspW, v => { ui.inspW = v; });
  dragger($('rzBot'), () => (dockRight() ? 'x' : 'y'), () => (dockRight() ? ui.dockW : ui.botH), v => { if (dockRight()) ui.dockW = v; else ui.botH = v; });
  buildTopRight();
  // initial state
  if (isNarrow() || (matchMedia('(max-width:900px)').matches && !ui.side)) { ui.side = null; ui.insp = false; ui.botOpen = false; }
  if (ui.dock !== 'right') ui.dock = 'bottom';
  if (ui.zen && typeof ui.zen !== 'object') ui.zen = null;
  const startSide = ui.zen ? null : ui.side && RAIL.some(r => r[0] === ui.side) ? ui.side : (isNarrow() ? null : 'explore');
  if (startSide) { ui.side = null; openSide(startSide); } else { ui.side = null; applySizes(); }
  if (!ui.insp || isNarrow()) ui.insp = false;
  if (ui.botOpen && !isNarrow()) openTab(TABS.some(t => t[0] === ui.botTab) ? ui.botTab : 'console'); else { ui.botOpen = false; const t = TABS.some(t => t[0] === ui.botTab) ? ui.botTab : 'console'; ui.botTab = t; document.querySelectorAll('#btBody .tp').forEach(p => p.classList.toggle('on', p.dataset.tab === t)); for (const [k, b] of Object.entries(tabEls)) { b.setAttribute('aria-selected', String(k === t)); b.tabIndex = k === t ? 0 : -1; } }
  applySizes();
  addEventListener('resize', () => { applySizes(); });
  // events
  app.on('mode', syncTop); app.on('quality', syncTop); app.on('layout', syncTop); app.on('viewport', syncTop); app.on('camera-mode', syncTop);
  app.on('select', e => { if (ui.zen) return; if (e && e.id && !isNarrow() && !ui.inspClosed && !ui.insp) openInspector({ auto: true }); else if (e && e.id && isNarrow() && !app.terminalRunning) openInspector({ auto: true }); });   // a selection made by a terminal command does not cover the terminal
  addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) { if (ui.botMax) { maximiseBottom(false); } } });
  Object.assign(app, { shell: { openSide, closeSide, toggleSide, openInspector, closeInspector, toggleInspector, openTab, closeBottom, toggleBottom, maximiseBottom, setDock, toggleZen, state, onTab, onSide, setBadge, setTheme, setDensity, setUnits, setTrackpad, openSettings, changeLang, notifyResize, RAIL, TABS, syncTop } });
  setTimeout(notifyResize, 0);
  return app.shell;
}
export function state() {
  return { side: ui.side, inspector: !!ui.insp, bottom: ui.botOpen ? ui.botTab : null, bottomMaximised: !!ui.botMax, theme: ui.theme, density: ui.density, units: ui.units,
    dock: dockRight() ? 'right' : 'bottom', dockSaved: ui.dock, zen: !!ui.zen, inspectorFloating: inspFloats(),
    sideWidth: ui.sideW, inspectorWidth: ui.inspW, bottomHeight: ui.botH, dockWidth: ui.dockW, stage: { w: $('stage').clientWidth, h: $('stage').clientHeight } };
}
