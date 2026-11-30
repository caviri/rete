// One log of everything that happens. The store starts with the page (it is imported by main.js), the Logs tab
// is built when the shell mounts it. Other modules call app.log(level, source, message, data?).
//   level:  'debug' | 'info' | 'warn' | 'error'
//   source: 'user' | 'query' | 'simulation' | 'scenario' | 'data' | 'perf' | 'agent' | 'app' | 'error' (any string works)
// Events of the app are subscribed here, so the modules that emit them are not touched.
import { app } from './app.js';
import { t, lang } from './i18n.js';
import { nf, dn, stateName, scopeName } from './shared.js';
import { thingName, scenarioName, roomLabel } from './queries.js';

const CAP = 1500;
const entries = [];            // oldest first
let seq = 0, paused = false, unread = 0, visible = false;
const subs = new Set();
const SOURCES = ['user', 'query', 'simulation', 'scenario', 'data', 'perf', 'agent', 'app', 'terminal', 'tool', 'error'];
const LEVELS = ['debug', 'info', 'warn', 'error'];

function clip(v, depth = 0) {   // keep data small and serialisable
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 300 ? v.slice(0, 300) + '…' : v;
  if (depth > 2) return '…';
  if (Array.isArray(v)) return v.slice(0, 12).map(x => clip(x, depth + 1)).concat(v.length > 12 ? ['… ' + (v.length - 12) + ' more'] : []);
  if (typeof v === 'object') { const o = {}; let n = 0; for (const k in v) { if (++n > 14) { o['…'] = 'more'; break; } try { o[k] = clip(v[k], depth + 1); } catch { o[k] = '?'; } } return o; }
  return String(v);
}
export function log(level, source, message, data) {
  const e = { id: ++seq, t: Date.now(), level: LEVELS.includes(level) ? level : 'info', source: String(source || 'app'), message: String(message == null ? '' : message).slice(0, 600) };
  if (data !== undefined) e.data = clip(data);
  entries.push(e); if (entries.length > CAP) entries.splice(0, entries.length - CAP + 100);
  if (!visible && e.level !== 'info' && e.level !== 'debug') unread++;   // the badge counts warnings and errors, not the routine entries
  for (const f of subs) { try { f(e); } catch { /* ignore */ } }
  return e;
}
export const getEntries = () => entries;
export const clearLog = () => { entries.length = 0; unread = 0; for (const f of subs) f(null); };
export const subscribe = f => { subs.add(f); return () => subs.delete(f); };
export const unreadCount = () => unread;
export const setVisible = v => { visible = v; if (v) { unread = 0; for (const f of subs) f(undefined); } };

app.log = log;
app.logs = { entries: () => entries.slice(), clear: clearLog, subscribe, SOURCES, LEVELS, get unread() { return unread; }, query(f) { return filterEntries(f); } };

export function filterEntries({ source, level, text, limit = 100 } = {}) {
  const li = level ? LEVELS.indexOf(level) : 0, tx = text ? String(text).toLowerCase() : '';
  const out = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i--) {
    const e = entries[i];
    if (source && (Array.isArray(source) ? !source.includes(e.source) : e.source !== source)) continue;
    if (LEVELS.indexOf(e.level) < li) continue;
    if (tx && !(e.message.toLowerCase().includes(tx) || e.source.includes(tx) || (e.data !== undefined && JSON.stringify(e.data).toLowerCase().includes(tx)))) continue;   // the text filter also looks into the data (a tool call's arguments)
    out.push(e);
  }
  return out;
}

// ---- errors ----
addEventListener('error', ev => { log('error', 'error', (ev.message || t('Script error')) + (ev.filename ? ' (' + String(ev.filename).split('/').pop() + ':' + ev.lineno + ')' : ''), ev.error && ev.error.stack ? { stack: String(ev.error.stack).split('\n').slice(0, 3).join(' | ') } : undefined); });
addEventListener('unhandledrejection', ev => { const r = ev.reason; log('error', 'error', t('Unhandled rejection: {error}', { error: r && r.message || r }), r && r.stack ? { stack: String(r.stack).split('\n').slice(0, 3).join(' | ') } : undefined); });
const ce = console.error.bind(console);
console.error = (...a) => { try { log('error', 'app', a.map(x => (x && x.message) || (typeof x === 'string' ? x : JSON.stringify(clip(x)))).join(' ').slice(0, 400)); } catch { /* ignore */ } ce(...a); };

// ---- data loading: the files the page fetches, with sizes and times ----
const SEEN = new Set();
function resource(r) {
  if (SEEN.has(r.name)) return; SEEN.add(r.name);
  const n = r.name.split('?')[0];
  if (!/\.(json|rete|glb|wasm)$/.test(n) || /graphview/.test(n)) return;
  const size = r.encodedBodySize || r.transferSize || 0;
  const file = n.split('/').pop(), ms = Math.round(r.duration);
  log('info', 'data', size ? t('Loaded {file} · {size} · {ms} ms', { file, size: size / 1024 < 1024 ? Math.round(size / 1024) + ' KB' : nf(size / 1048576, 1) + ' MB', ms }) : t('Loaded {file} · {ms} ms', { file, ms }), { url: n });
}
try {
  performance.getEntriesByType('resource').forEach(resource);
  new PerformanceObserver(l => l.getEntries().forEach(resource)).observe({ type: 'resource', buffered: true });
} catch { /* not supported */ }

// ---- the app's events ----
let stBuf = [], stT = 0, tmT = 0;
function onState(e) {
  stBuf.push(e); clearTimeout(stT);
  stT = setTimeout(() => {
    const b = stBuf; stBuf = [];
    if (b.length === 1) log('info', app.agentBusy ? 'agent' : 'user', `${thingName(b[0].id, b[0].label || b[0].id)}: ${b[0].prev ? stateName(b[0].prev) : '?'} → ${stateName(b[0].state)}`, { id: b[0].id, kind: b[0].kind });
    else log('info', app.agentBusy ? 'agent' : 'user', t('{n} states changed', { n: b.length }), b.slice(0, 6).map(x => `${x.label || x.id} → ${x.state}`));
  }, 120);
}
const modeName = m => ({ orbit: t('orbit'), walk: t('walk'), fly: t('fly') }[m] || m);
const qualityName = q => ({ high: t('high'), medium: t('medium'), low: t('low') }[q] || q);
const colourName = m => ({ realistic: t('realistic'), class: t('class') }[m] || m);
const vname = id => { if (lang === 'en') return id; const n = app.statevars && app.statevars.names; return n ? n.variable(id) : id; };
const tname = id => { if (lang === 'en') return id; const n = app.statevars && app.statevars.names; return n ? n.thing(id) : id; };
const onOff = b => (b ? t('on') : t('off'));
export function subscribeApp() {
  const on = (ev, f) => app.on(ev, f);
  on('state', onState);
  on('select', e => { if (e && e.id) log('debug', 'user', t('Selected {label}', { label: thingName(e.id, e.label || e.id) }), { kind: e.kind }); });
  on('mode', e => log('info', 'user', t('Camera mode: {mode}', { mode: modeName(e.mode) })));
  on('quality', e => log('info', 'perf', t('Quality set to {quality}', { quality: qualityName(e.quality) })));
  on('time', () => { clearTimeout(tmT); tmT = setTimeout(() => { const g = app.sun && app.sun.get && app.sun.get(); if (g) log('debug', 'user', t('Sun: {date} {time}, elevation {deg}°', { date: g.date, time: g.timeStr, deg: nf(g.elevation, 0) })); }, 500); });
  on('site', () => { const s = app.sun.site; log('info', 'user', t('Site: {lat}, {lon}, north {deg}°', { lat: s.latitude, lon: s.longitude, deg: nf(s.northAzimuthDeg, 0) })); });
  on('colourmode', e => log('info', 'user', t('Colours: {mode}', { mode: colourName(e.mode) })));
  on('layer', e => log('debug', 'user', t('Layer {id}: {state}', { id: dn('systems', e.id, e.id), state: e.visible ? t('shown') : t('hidden') })));
  on('xray', e => log('info', 'user', e.on ? t('X-ray on') : t('X-ray off')));
  on('isolate', e => log('info', 'user', t('Isolate: {system}', { system: e.system ? dn('systems', e.system, e.system) : t('none') })));
  on('trace', tr => log('info', 'user', tr ? t('Trace: {path}', { path: (tr.path && tr.path.length === tr.labels.length ? tr.path.map((id, i) => thingName(id, tr.labels[i])) : tr.labels).join(' → ') }) : t('Trace cleared'), tr ? { runs: tr.runs.length } : undefined));
  on('scenario', r => log('info', 'scenario', r ? t('Applied "{label}": {off} off, {affected} affected', { label: scenarioName(r.id, r.label), off: r.off.length, affected: r.affected.length }) : t('Scenario cleared'), r ? { same: r.same } : undefined));
  on('thermal', r => { if (r && r.rows) { const hi = r.rows.reduce((a, b) => b.maxC > a.maxC ? b : a); log('info', 'simulation', t('Thermal day {date}: warmest {room} {max} °C, solar {solar} kWh, heating {heating} kWh, {ms} ms', { date: r.date, room: roomLabel(hi.room), max: nf(hi.maxC, 1), solar: nf(r.totals.solarKWh, 1), heating: nf(r.totals.heatingKWh, 1), ms: r.ms })); } });
  on('thermalview', e => log('debug', 'user', t('Thermal view: temperatures {temps}, window sun {sun}', { temps: onOff(e.temps), sun: onOff(e.sun) })));
  on('play', e => log('debug', 'user', e.playing ? t('Play day started') : t('Play day stopped')));
  on('lights', e => log('debug', 'user', e.on ? t('Interior lights on') : t('Interior lights off')));
  on('visibility', () => log('debug', 'user', t('Visibility changed')));
  on('interactive', () => log('info', 'data', t('The house is on screen'), { ms: Math.round(performance.now()) }));
  on('ready', e => log('info', 'data', e && e.services ? t('Ready (with the services layer)') : t('Ready (house only)'), { ms: Math.round(performance.now()) }));
  on('layout', e => log('info', 'user', e.maximised ? t('Layout: {layout}, {pane} maximised', { layout: e.layout || '', pane: e.maximised }) : t('Layout: {layout}', { layout: e.layout || '' })));
  on('section', e => { const on = ['x', 'y', 'z'].filter(a => e && e[a] && e[a].enabled).map(a => a.toUpperCase() + ' ' + (+e[a].position).toFixed(2)); log('info', 'user', t('Section cuts: {cuts}', { cuts: on.join(', ') || t('off') })); });
  on('cutaway', e => log('info', 'user', t('Ground: {mode}', { mode: e.mode || e })));
  on('structure', e => log('info', 'user', e && e.removed && e.removed.length ? t('Structure: {n} removed, {m} lost their support', { n: e.removed.length, m: (e.unsupported || []).length }) : t('Structure: all intact')));
  on('structurecolour', e => log('info', 'user', t('Structure colours: {mode}', { mode: lang === 'en' ? e.mode : ({ material: t('Material'), role: t('Role'), 'load-bearing': t('Load bearing'), 'from-ifc': t('IFC or designed') }[e.mode] || e.mode) })));
  on('colour', e => log('info', 'user', t('Colour by {variable}', { variable: e && e.variable ? vname(e.variable) : t('nothing') })));
  on('value', e => { if (e && e.source !== 'simulation') log('info', 'user', e.pinned ? t('{variable} of {thing}: {prev} → {value} (pinned)', { variable: vname(e.variable), thing: tname(e.thing), prev: e.prev, value: e.value }) : t('{variable} of {thing}: {prev} → {value}', { variable: vname(e.variable), thing: tname(e.thing), prev: e.prev, value: e.value })); });
  on('reset', e => log('info', 'user', t('Reset {scope}', { scope: e && e.scope ? scopeName(e.scope) : '' }), e));
  on('measure', e => log('debug', 'user', e.active ? t('Measure on') : t('Measure off')));
  // slow frames, sampled
  let lastCheck = 0, warned = 0;
  on('render', () => { const now = performance.now(); if (now - lastCheck < 3000) return; lastCheck = now; const f = app.perf && app.perf.frameMs; if (f > 80 && now - warned > 15000) { warned = now; log('warn', 'perf', t('Slow frames: {ms} ms per frame', { ms: Math.round(f) }), { drawCalls: app.renderer.info.render.calls }); } });
}

// ---- the tab ----
const fmtT = t => { const d = new Date(t); return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0'); };
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
export function mountLogs(root) {
  root.innerHTML = `<div class="tp-bar">
      <select class="sel" id="lgSrc" aria-label="${t('Source')}"><option value="">${t('All sources')}</option>${SOURCES.map(s => `<option>${s}</option>`).join('')}</select>
      <select class="sel" id="lgLvl" aria-label="${t('Level')}"><option value="">${t('All levels')}</option><option value="info">${t('Info and up')}</option><option value="warn">${t('Warnings and errors')}</option><option value="error">${t('Errors')}</option></select>
      <input class="inp" id="lgTxt" type="search" placeholder="${t('Filter text')}" aria-label="${t('Filter text')}" style="width:170px">
      <span class="grow"></span><span class="muted" id="lgCount"></span>
      <button class="btn sm" type="button" id="lgPause" aria-pressed="false">${t('Pause')}</button>
      <button class="btn sm" type="button" id="lgCopy">${t('Copy JSON')}</button><button class="btn sm" type="button" id="lgSave">${t('Save JSON')}</button><button class="btn sm" type="button" id="lgClear">${t('Clear')}</button></div>
    <div class="tp-scroll"><ul class="log" id="lgList" aria-label="${t('Log, newest first')}"></ul></div>`;
  const $ = s => root.querySelector(s); const list = $('#lgList');
  const state = { source: '', level: '', text: '' };
  let raf = 0, frozenAt = null;
  const view = () => { const f = { limit: 400 }; if (state.source) f.source = state.source; if (state.level) f.level = state.level; if (state.text) f.text = state.text; let r = filterEntries(f); if (frozenAt != null) r = r.filter(e => e.id <= frozenAt); return r; };
  const draw = () => {
    raf = 0; const r = view();
    list.innerHTML = r.map(e => `<li class="${e.level}" data-id="${e.id}"><span class="t">${fmtT(e.t)}</span><span class="src">${esc(e.source)}</span><span class="lv">${e.level}</span><span class="msg">${esc(e.message)}${e.data !== undefined ? `<span class="dat">${esc(JSON.stringify(e.data)).slice(0, 260)}</span>` : ''}</span></li>`).join('') || `<li><span class="msg muted">${t('Nothing logged yet.')}</span></li>`;
    $('#lgCount').textContent = t('{n} shown of {m}', { n: r.length, m: entries.length });
  };
  const sched = () => { if (!raf && visible) raf = requestAnimationFrame(draw); };
  subscribe(e => { if (e === undefined || e === null) { draw(); return; } if (!paused) sched(); });
  $('#lgSrc').onchange = e => { state.source = e.target.value; draw(); };
  $('#lgLvl').onchange = e => { state.level = e.target.value; draw(); };
  $('#lgTxt').oninput = e => { state.text = e.target.value; draw(); };
  $('#lgPause').onclick = e => { paused = !paused; frozenAt = paused ? seq : null; e.target.setAttribute('aria-pressed', String(paused)); e.target.textContent = paused ? t('Resume') : t('Pause'); draw(); };
  $('#lgClear').onclick = () => clearLog();
  const json = () => JSON.stringify(view().slice().reverse(), null, 1);
  $('#lgCopy').onclick = async () => { try { await navigator.clipboard.writeText(json()); app.notify && app.notify(t('Log copied as JSON')); } catch { app.notify && app.notify(t('Could not copy')); } };
  $('#lgSave').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([json()], { type: 'application/json' })); a.download = 'fzk-haus-log.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
  // filter from outside (the status bar's WebMCP indicator)
  return { draw, setFilter(f) { Object.assign(state, f); $('#lgSrc').value = state.source || ''; $('#lgLvl').value = state.level || ''; $('#lgTxt').value = state.text || ''; draw(); } };
}
