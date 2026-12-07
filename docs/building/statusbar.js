// The status bar and app.notify(message, {ms}) (transient notices, in place of toasts).
import { app } from './app.js';
import { $, esc, has, ui, dn, nf } from './shared.js';
import { t, lang, locale, fmtDate } from './i18n.js';
import { thingName } from './queries.js';
import { roomName } from './classes.js';
import { icon } from './icons.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayMonth = date => (lang === 'en' ? +date.slice(8) + ' ' + MON[+date.slice(5, 7) - 1] : fmtDate(new Date(2001, +date.slice(5, 7) - 1, +date.slice(8)), { day: 'numeric', month: 'short' }));
const groundName = c => ({ trench: t('trench'), hidden: t('hidden') }[c] || c);
let msgT = 0, pendingMsg = null;
app.notify = (msg, opts = {}) => {
  const el = $('stMsg'); if (!el) { pendingMsg = msg; return; }
  el.textContent = msg || ''; clearTimeout(msgT);
  if (opts.action) { const b = document.createElement('button'); b.type = 'button'; b.className = 'lnk'; b.style.marginLeft = '10px'; b.textContent = opts.action.label; b.onclick = () => { opts.action.run(); }; el.append(b); }
  if (msg) msgT = setTimeout(() => { el.textContent = ''; }, opts.ms || 4500);
  if (msg && app.log && !opts.quiet && msg.length > 3 && !/…\s+\(/.test(msg)) app.log('debug', 'app', msg);
};

export function initStatusbar() {
  const bar = $('statusbar');
  bar.innerHTML = `<span class="st" id="stHover" title="${t('Hovered element, or the room while walking')}"></span>
    <button class="st sepl" type="button" id="stSel" title="${t('Selection: click to open the inspector')}"></button>
    <span class="st grow sepl" id="stMsg" aria-live="polite"></span>
    <button class="st sepl opt-sm" type="button" id="stMode" title="${t('Camera mode and layout')}"></button>
    <button class="st sepl" type="button" id="stSun" title="${t('Date, time and sun elevation: click to open the sun controls')}"></button>
    <span id="stInd" style="display:contents"></span>
    <button class="st sepl opt-sm" type="button" id="stQual" title="${t('Quality, last frame time and draw calls: click to change the quality')}"></button>
    <button class="st sepl opt-sm" type="button" id="stGraph" title="${t('The graph the queries run on: click for the SPARQL tab')}"></button>
    <button class="st sepl opt-sm" type="button" id="stMcp" title="${t('WebMCP: click for the agent calls in the log')}"></button>`;
  if (pendingMsg) app.notify(pendingMsg);
  const sh = () => app.shell;
  const put = (el, ic, text) => { el.innerHTML = (ic ? icon(ic) : '') + '<span class="st-t">' + esc(text) + '</span>'; };
  $('stSel').onclick = () => sh().openInspector(); $('stSun').onclick = () => sh().openSide('sun');
  $('stMode').onclick = e => { import('./actions.js').then(a => a.cameraMenu(e.currentTarget)); };
  $('stQual').onclick = () => $('qChip') && $('qChip').click();
  $('stGraph').onclick = () => sh().openTab('console');
  $('stMcp').onclick = () => { sh().openTab('logs'); app.logsUi && app.logsUi.setFilter({ source: 'agent' }); };

  const sel = () => {
    const s = app.selectedInfo && app.selectedInfo();
    $('stSel').innerHTML = s ? `${icon('eye')}${t('Selected: {label}', { label: '<b>' + esc(thingName(s.id, s.label)) + '</b>' })}` : icon('search') + esc(t('Nothing selected')); $('stSel').style.opacity = s ? 1 : .75;
  };
  const mode = () => {
    const lay = has('viewport.getLayout') ? app.viewport.getLayout() : (app.viewport && app.viewport.layout) || 'single';
    const m = has('camera.getMode') ? app.camera.getMode() : app.mode;
    put($('stMode'), m === 'walk' ? 'walk' : m === 'fly' ? 'fly' : 'orbit', `${m === 'walk' ? t('First person') : m === 'fly' ? t('Fly') : t('Orbit')} · ${lay === 'quad' ? t('four views') : t('single view')}`);
  };
  const sun = () => { const g = app.sun && app.sun.get(); if (!g) return; $('stSun').innerHTML = `${icon('sun')}${g.timeStr} · ${dayMonth(g.date)} · ${t('sun {elevation}', { elevation: (g.elevation >= 0 ? '+' : '−') + nf(Math.abs(g.elevation), 0) + '°' })}`; };
  const ind = () => {
    const out = [];
    const sec = has('section.get') ? app.section.get() : null;
    if (sec) { const on = ['x', 'y', 'z'].filter(a => sec[a] && sec[a].enabled); if (on.length) out.push(['section', t('Section {axes}', { axes: on.join('').toUpperCase() }), () => { on.forEach(a => app.section.set(a, { enabled: false })); }]); }
    const cut = has('ground.getCutaway') ? app.ground.getCutaway() : null;
    if (cut && cut !== 'none') out.push(['cut', t('Ground: {cut}', { cut: groundName(cut) }), () => app.ground.setCutaway('none')]);
    if (app.svc && app.svc.isXray()) out.push(['xray', t('X-ray'), () => app.svc.setXray(false)]);
    if (app.svc && app.svc.isolated) out.push(['iso', t('Isolate: {system}', { system: dn('systems', app.svc.isolated, app.svc.isolated) }), () => app.svc.isolate(null)]);
    const box = $('stInd'); box.innerHTML = '';
    out.forEach(([k, txt, off]) => { const b = document.createElement('button'); b.className = 'st act sepl'; b.type = 'button'; b.title = t('Click to switch off'); put(b, ({ section: 'cut', cut: 'layers', xray: 'eye', iso: 'services' })[k] || 'info', txt); b.onclick = () => { off(); ind(); }; box.append(b); });
  };
  const qual = () => { const i = app.renderer && app.renderer.info; if (!i) return; const q = app.getQuality(); put($('stQual'), 'settings', t('{quality} · {ms} ms · {calls} calls', { quality: lang === 'en' ? q[0].toUpperCase() + q.slice(1) : t(q[0].toUpperCase() + q.slice(1)), ms: nf(app.perf.renderMs, 1), calls: i.render.calls })); };
  // the store the queries run on (queries.js setStore: main, weather, land, the merged one, the session graph, merged + session); the session graph says when it is stale
  const graph = () => {
    const g = app.graphInfo, st = app.queryStore || 'main', tri = n => (n != null ? t('{n} triples', { n: Number(n).toLocaleString(locale) }) : '…');
    const ses = () => { try { return app.session ? app.session.stats() : null; } catch { return null; } }, stale = () => { try { return !!(app.session && app.session.stats().built && app.session.dirty()); } catch { return false; } };
    let txt;
    if (st === 'weather') txt = t('Graph: weather');
    else if (st === 'land') txt = t('Graph: land');
    else if (st === 'all') txt = t('Graph: house, services, weather and land merged');
    else if (st === 'analysis') txt = t('Graph: house, services and analyses');
    else if (st === 'session' || st === 'allsession') { const s = ses(); txt = (st === 'session' ? t('Graph: session · {triples}', { triples: tri(s && s.built ? s.triples : null) }) : t('Graph: merged + session')) + (stale() ? ' · ' + t('stale') : ''); }
    else txt = g ? (g.combined ? t('Graph: house + services · {triples}', { triples: tri(g.triples) }) : t('Graph: house only · {triples}', { triples: tri(g.triples) })) : t('Graph: not loaded yet');
    put($('stGraph'), 'graph', txt);
  };
  const mcp = () => { const w = window.reteWebMCP || { supported: false, tools: [] }; const n = (window.reteBuildingTools ? window.reteBuildingTools.list().length : 0) || w.tools.length; const last = app.lastAgentCall; put($('stMcp'), 'plug', `${w.supported ? t('WebMCP: on · {n} tools', { n }) : t('WebMCP: not in this browser · {n} tools', { n })}${last ? ' · ' + last : ''}`); };
  sel(); mode(); sun(); graph(); mcp(); qual(); ind();
  app.on('select', sel); app.on('mode', mode); app.on('layout', () => { mode(); }); app.on('viewport', mode); app.on('camera-mode', mode);
  app.on('time', sun); app.on('site', sun); app.on('graph', graph); app.on('store', graph); app.on('session', graph);
  for (const ev of ['xray', 'isolate', 'section', 'cutaway', 'viewport', 'reset', 'layout']) app.on(ev, ind);
  app.on('hover', h => { if (app.mode === 'walk' || app.mode === 'fly') return; $('stHover').textContent = h && h.label ? (h.pane && h.pane !== '3d' ? t('Hover: {label} ({pane})', { label: thingName(h.id, h.label), pane: h.pane }) : t('Hover: {label}', { label: thingName(h.id, h.label) })) : ''; });
  app.on('quality', qual); app.on('agent', mcp);
  document.addEventListener('rete:webmcp', mcp);
  // frame time and draw calls, once a second; the room while walking, a few times a second
  let tq = 0, tr = 0;
  app.on('render', () => {
    const now = performance.now();
    if (now - tq > 1000) { tq = now; qual(); app.shell && app.shell.syncTop(); }
    if ((app.mode === 'walk' || app.mode === 'fly') && now - tr > 250) { tr = now; const w = app.walk && app.walk.info && app.walk.info(); if (w && w.active) put($('stHover'), 'home', t('Room: {room}', { room: w.room ? roomName(w.roomId, w.room) : t('outside') })); }
  });
  // the hovered element: one ray cast per frame at most, never while a button is down
  const cv = app.renderer.domElement; let hx = 0, hy = 0, hraf = 0, last = null;
  cv.addEventListener('pointermove', e => {
    if (e.buttons || app.mode !== 'orbit' || (app.viewport && app.viewport.getLayout)) return; hx = e.clientX; hy = e.clientY;   // with the viewport module the 'hover' event says it
    if (hraf) return; hraf = setTimeout(() => {
      hraf = 0; const hit = app.pickAt && app.pickAt(hx, hy); const id = hit ? hit.id : null; if (id === last) return; last = id;
      const tx = id ? (lang === 'en' ? (app.nodeByGuid.get(id)?.l || (app.svc && app.svc.thingFor(id)?.d.label) || id) : thingName(id)) : '';
      $('stHover').textContent = tx ? t('Hover: {label}', { label: tx }) : '';
    }, 90);
  });
  cv.addEventListener('pointerleave', () => { if (app.mode === 'orbit') { $('stHover').textContent = ''; last = null; } });
}
