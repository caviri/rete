// The controls of the house: classes, storeys, layers, look, states, search, ready queries; selection, picking and
// what each of them does to the scene. The shell around them is in dashboard.js; the inspector in inspector.js; the
// result table and the console in console.js.
import * as THREE from 'three';
import { app } from './app.js';
import { CLASS_STYLE, CLASS_ORDER, pretty, colOf, roomName, storeyName, elemName, nameForms } from './classes.js';
import { t, dl, fmtNum, fmtDate, searchVariants } from './i18n.js';
import { dn, QNS, makeExamples, runEntry, exampleAvailable, runSparql, toResult, floorOf, setStore, getStore, kindsText } from './queries.js';
import { CATEGORIES, CATEGORY_NOTES } from './examples.js';
import { icon } from './icons.js';
import { castVisible } from './batch.js';
import { renderInspector, bindInspector } from './inspector.js';

const SELECT_COLOR = 0xffd54a, ROOM_COLOR = 0x4ade80, ELEM_COLOR = 0xff9f43, RESULT_COLOR = 0x33d6ff, CHECK_COLOR = 0xffb454;
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export const view = { selected: null, result: null, resultVisible: true, checked: new Set(), dim: 0.08, only: false };
const classOn = {}, storeyOn = [], classCb = {}, storeyCb = [];
let roofOn = true, labelsOn = true;
const isRoof = new Map();      // guid -> bool
const infoProviders = [];
const searchProviders = [];   // fn(query) -> [{label, tag, run}]: other things the search list can find
const layers = new Map();
const pickables = new Map();   // Object3D -> {id, meta}
let EXAMPLES = [];             // the catalogue (queries.js makeExamples, data in examples.js) and what addExamples adds
let lastQuery = null;

const nodeAt = i => app.graph.nodes[i];
const objOf = n => app.meshByGuid.get(n.n);

// ---------- public registrations ----------
export function registerInfo(fn) { infoProviders.push(fn); return () => { const i = infoProviders.indexOf(fn); if (i >= 0) infoProviders.splice(i, 1); }; }
export function registerSearch(fn) { searchProviders.push(fn); return () => { const i = searchProviders.indexOf(fn); if (i >= 0) searchProviders.splice(i, 1); }; }
export function registerPickable(obj, id, meta = {}) {
  pickables.set(obj, { id, meta });
  obj.userData.pickId = id;
  return () => { pickables.delete(obj); delete obj.userData.pickId; };
}
export function registerLayer({ id, label, color = '#8895aa', group, count = null, visible = true } = {}) {
  if (!id || !label) throw new Error('registerLayer needs id and label');
  if (layers.has(id)) layers.get(id).el.remove();
  if (group && !group.parent) app.house.add(group);
  if (group) group.visible = visible;
  const el = document.createElement('label'); el.className = 'sys';
  el.innerHTML = `<input type="checkbox" ${visible ? 'checked' : ''}><span class="swatch" style="background:${esc(color)}"></span>${esc(label)}<span class="m"></span>`;
  const m = el.querySelector('.m'), cb = el.querySelector('input');
  const setCount = c => { m.textContent = c == null ? '' : c; };
  setCount(count);
  const h = {
    id, el, group, setCount,
    setVisible(v) { cb.checked = !!v; if (group) group.visible = !!v; app.requestRender(); app.emit('layer', { id, visible: !!v }); },
    isVisible: () => cb.checked,
    remove() { el.remove(); layers.delete(id); },
  };
  cb.onchange = () => h.setVisible(cb.checked);
  $('layers').appendChild(el); layers.set(id, h);
  return h;
}

// ---------- visibility ----------
const hiddenIds = new Set();   // elements hidden one by one (the context menu: "Hide this element")
function visibleNode(n) {
  const cOn = classOn[n.c] !== false;
  const sOn = n.st < 0 ? true : storeyOn[n.st] !== false;
  return cOn && sOn && (roofOn || !isRoof.get(n.n)) && !hiddenIds.has(n.n);
}
// hideElement(guidOrLabel) hides one element of the house; showElement(id) brings it back; showHiddenElements() all of them
export function hideElement(x) {
  const n = resolve(x); if (!n) throw new Error('Nothing with id "' + x + '".');
  hiddenIds.add(n.n); if (view.selected && view.selected.n === n.n) clearSelection();
  applyVisibility(); return { id: n.n, hidden: true, count: hiddenIds.size };
}
export function showElement(x) {
  const n = resolve(x); if (!n) throw new Error('Nothing with id "' + x + '".');
  hiddenIds.delete(n.n); applyVisibility(); return { id: n.n, hidden: false, count: hiddenIds.size };
}
export function showHiddenElements() { const k = hiddenIds.size; hiddenIds.clear(); if (k) applyVisibility(); return k; }
export const hiddenElements = () => [...hiddenIds];
// the one class that is shown, everything else off (the context menu: "Show only walls")
let isolated = null;   // the class isolateClass left alone, until any other change of the class toggles
export function isolateClass(c) { const k = normClass(c), v = setVisibility({ classes: [k] }); isolated = k; return v; }
export const isolatedClass = () => isolated;
function decor() { app.updateRoomDecor({ slabsOn: classOn.IfcSlab !== false, storeyOn, labelsOn }); }
export function applyVisibility() {
  app.meshByGuid.forEach((o, guid) => { const n = app.nodeByGuid.get(guid); o.visible = n ? visibleNode(n) : true; });
  decor(); app.requestRender();
  app.emit('visibility', visibility());
}
export function visibility() {
  return { classes: CLASS_ORDER.filter(c => classOn[c] !== false), storeys: app.graph.storeys.map((s, i) => i).filter(i => storeyOn[i] !== false), roof: roofOn, roomNames: labelsOn };
}
export function setVisibility({ classes, storeys, roof, roomNames } = {}) {
  if (Array.isArray(classes)) {
    isolated = null;
    const want = new Set(classes.map(c => normClass(c)));
    CLASS_ORDER.forEach(c => { classOn[c] = want.has(c); if (classCb[c]) classCb[c].checked = classOn[c]; });
  }
  if (Array.isArray(storeys)) { const w = new Set(storeys.map(Number)); app.graph.storeys.forEach((s, i) => { storeyOn[i] = w.has(i); if (storeyCb[i]) storeyCb[i].checked = storeyOn[i]; }); }
  if (typeof roof === 'boolean') { roofOn = roof; $('roofCb').checked = roof; }
  if (typeof roomNames === 'boolean') { labelsOn = roomNames; $('labelsCb').checked = roomNames; }
  applyVisibility();
  return visibility();
}
export function normClass(c) {
  const s = String(c).toLowerCase().replace(/^ifc/, '');
  const hit = CLASS_ORDER.find(k => k.toLowerCase().replace(/^ifc/, '') === s || (CLASS_STYLE[k].n || '').toLowerCase() === s || k.toLowerCase().replace(/^ifc/, '').replace(/standardcase$/, '') === s || (CLASS_STYLE[k].n || '').toLowerCase().startsWith(s) && s.length > 2);
  if (!hit) throw new Error(`Unknown class "${c}". Classes: ${CLASS_ORDER.map(k => k.replace(/^Ifc/, '')).join(', ')}.`);
  return hit;
}
function ensureVisible(idxs) {
  let changed = false;
  for (const i of idxs) {
    const n = nodeAt(i);
    if (classOn[n.c] === false) { classOn[n.c] = true; if (classCb[n.c]) classCb[n.c].checked = true; changed = true; }
    if (n.st >= 0 && storeyOn[n.st] === false) { storeyOn[n.st] = true; if (storeyCb[n.st]) storeyCb[n.st].checked = true; changed = true; }
    if (!roofOn && isRoof.get(n.n)) { roofOn = true; $('roofCb').checked = true; changed = true; }
  }
  if (changed) applyVisibility();
}
// all / none for a group of toggles (the Layers menu)
export function setAllClasses(on) { isolated = null; CLASS_ORDER.forEach(c => { if (classCount(c)) { classOn[c] = on; if (classCb[c]) classCb[c].checked = on; } }); applyVisibility(); }
export function setAllStoreys(on) { app.graph.storeys.forEach((s, i) => { storeyOn[i] = on; if (storeyCb[i]) storeyCb[i].checked = on; }); applyVisibility(); }
export function setClassVisible(c, on) { isolated = null; classOn[c] = on; if (classCb[c]) classCb[c].checked = on; applyVisibility(); }
export function setStoreyVisible(i, on) { storeyOn[i] = on; if (storeyCb[i]) storeyCb[i].checked = on; applyVisibility(); }
export const classCountOf = c => classCount(c);

// ---------- panels ----------
const classCount = c => app.graph.nodes.filter(n => n.c === c).length;
function buildClassToggles() {
  const box = $('classes'); box.innerHTML = '';
  CLASS_ORDER.forEach(c => {
    const cnt = classCount(c); if (!cnt) return;
    const el = document.createElement('label'); el.className = 'sys';
    el.innerHTML = `<input type="checkbox" ${classOn[c] ? 'checked' : ''}><span class="swatch" style="background:${colOf(c)}"></span>${pretty(c)}<span class="m">${cnt}</span>`;
    el.querySelector('input').onchange = e => { classOn[c] = e.target.checked; applyVisibility(); };
    classCb[c] = el.querySelector('input'); box.appendChild(el);
  });
}
function buildStoreyToggles() {
  const box = $('storeys'); box.innerHTML = '';
  app.graph.storeys.forEach((s, i) => {
    const el = document.createElement('label'); el.className = 'sys';
    el.innerHTML = `<input type="checkbox" checked><span class="swatch" style="background:#46577a"></span>${esc(storeyName(i, s.l))}<span class="m">${fmtNum(+s.el, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} m</span>`;
    el.querySelector('input').onchange = e => { storeyOn[i] = e.target.checked; applyVisibility(); };
    storeyCb[i] = el.querySelector('input'); box.appendChild(el);
  });
}
function buildLook() {
  const seg = (id, items, cur, fn) => {
    const box = $(id); box.innerHTML = '';
    items.forEach(([v, l]) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'segb' + (v === cur ? ' on' : ''); b.setAttribute('aria-pressed', String(v === cur)); b.textContent = l; b.dataset.v = v; b.onclick = () => fn(v); box.appendChild(b); });
  };
  const mark = (id, v) => $(id).querySelectorAll('.segb').forEach(b => { b.classList.toggle('on', b.dataset.v === v); b.setAttribute('aria-pressed', String(b.dataset.v === v)); });
  seg('colourSeg', [['realistic', t('Realistic')], ['class', t('By class')]], app.getColourMode(), v => app.setColourMode(v));
  app.on('colourmode', e => mark('colourSeg', e.mode));
  seg('qualitySeg', [['high', t('High')], ['medium', t('Medium')], ['low', t('Low')]], app.getQuality(), v => app.setQuality(v));
  app.on('quality', e => mark('qualitySeg', e.quality));
  const sun = app.sun, tod = $('tod');
  const yr = () => app.sun.get().date.slice(0, 4);
  const deg1 = v => fmtNum(v, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const showSun = () => {
    const g = sun.get();
    $('todv').textContent = g.timeStr; tod.value = g.time; $('sunDate').value = g.date;
    if ($('doy')) { const n = doyOf(g.date); $('doy').max = leap(+g.date.slice(0, 4)) ? 366 : 365; $('doy').value = n; $('doyv').textContent = n + ' · ' + fmtDate(new Date(g.date + 'T12:00:00'), { day: 'numeric', month: 'short' }); }
    $('sunRead').innerHTML = t('Sunrise <b>{rise}</b> · Sunset <b>{set}</b>', { rise: g.sunriseStr, set: g.sunsetStr }) + '<br>' + t('Azimuth <b>{az}°</b> · Elevation <b>{el}°</b>', { az: deg1(g.azimuth), el: deg1(g.elevation) }) + (g.isDay ? '' : ' · ' + t('night'));
  };
  // the day of the year: the hour stays, the date moves (the sun's height at that hour through the seasons)
  const leap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const doyOf = d => Math.round((Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) - Date.UTC(+d.slice(0, 4), 0, 1)) / 864e5) + 1;
  const dateOf = (y, n) => new Date(Date.UTC(y, 0, n)).toISOString().slice(0, 10);
  if ($('doy')) $('doy').oninput = e => { sun.playDay(false); sun.set({ date: dateOf(+yr(), +e.target.value) }); };
  tod.oninput = () => { sun.playDay(false); sun.set({ time: +tod.value }); };
  $('sunDate').onchange = e => { if (e.target.value) sun.set({ date: e.target.value }); };
  document.querySelectorAll('#seasonPresets button').forEach(b => b.onclick = () => sun.set({ date: yr() + '-' + b.dataset.d }));
  document.querySelectorAll('#todPresets button[data-k]').forEach(b => b.onclick = () => {
    sun.playDay(false); const g = sun.get(), k = b.dataset.k;
    sun.set({ time: k === 'sunrise' ? (g.sunrise ?? 6) + 0.1 : k === 'noon' ? (g.solarNoon ?? 12) : k === 'sunset' ? (g.sunset ?? 18) - 0.25 : 23 });
  });
  $('playBtn').onclick = () => sun.playDay(!sun.isPlaying());
  app.on('play', e => { $('playBtn').textContent = e.playing ? t('Stop') : t('Play day'); });
  $('pathCb').onchange = e => sun.setPathVisible(e.target.checked);
  app.on('sunpath', e => { $('pathCb').checked = e.visible; });
  if ($('yearPathCb') && sun.setYearVisible) { const ycb = $('yearPathCb'); ycb.checked = !!sun.yearVisible(); ycb.onchange = () => sun.setYearVisible(ycb.checked); app.on('sunyear', e => { ycb.checked = e.visible; }); }
  // the Moon's path for the same day, drawn like the sun's (sun.js)
  if ($('moonPathCb')) {
    const mcb = $('moonPathCb'), hasMoon = !!(app.moon && app.moon.setPathVisible);
    mcb.disabled = !hasMoon; if (hasMoon) { mcb.checked = !!app.moon.isPathVisible(); mcb.onchange = () => app.moon.setPathVisible(mcb.checked); app.on('moonpath', () => { mcb.checked = !!app.moon.isPathVisible(); }); }
  }
  const siteIn = () => { const s = sun.site; $('siteLat').value = s.latitude; $('siteLon').value = s.longitude; $('siteTz').value = s.timezone; $('siteNorth').value = +s.northAzimuthDeg.toFixed(2); $('siteName').textContent = app.i18n.modelText(s.name || ''); };
  const siteError = m => {   // the messages of sun.setSite, for the screen (the API itself answers in English)
    const tz = /^unknown time zone "(.*)" \(use an IANA name such as Europe\/Berlin\)\.$/.exec(m);
    return tz ? t('unknown time zone "{tz}" (use an IANA name such as Europe/Berlin).', { tz: tz[1] }) : t(m);
  };
  const siteSet = () => { try { sun.setSite({ latitude: $('siteLat').value, longitude: $('siteLon').value, timezone: $('siteTz').value, northAzimuthDeg: $('siteNorth').value }); $('siteMsg').textContent = ''; } catch (e) { $('siteMsg').textContent = siteError(e.message); } };
  ['siteLat', 'siteLon', 'siteTz', 'siteNorth'].forEach(id => { $(id).onchange = siteSet; });
  app.on('site', () => { siteIn(); showSun(); });
  app.on('time', showSun); siteIn(); showSun();
  const lc = $('lightsCb'); lc.checked = app.getInteriorLights(); lc.onchange = () => app.setInteriorLights(lc.checked);
  const la = $('lightsAutoCb'); if (la && app.setLightsAuto) { la.checked = app.getLightsAuto(); la.onchange = () => app.setLightsAuto(la.checked); app.on('lightsauto', e => { la.checked = !!e.auto; }); }
  app.on('lights', e => { lc.checked = e.on; });
  $('roofCb').onchange = e => { roofOn = e.target.checked; applyVisibility(); };
  $('labelsCb').onchange = e => { labelsOn = e.target.checked; decor(); };
  app.on('mode', () => decor());
}

// ---------- search list and states ----------
const stateText = v => dl('stateValues', v, v);
const stateBadge = n => (n.c === 'IfcDoor' || n.c === 'IfcWindow') && app.getState(n.n) ? `<span class="stb" data-id="${n.n}">${esc(stateText(app.getState(n.n)))}</span>` : '';
function buildList(q) {
  const ul = $('list'); ul.innerHTML = '';
  const pool = view.result ? view.result.idxs.map(nodeAt) : app.graph.nodes;
  let shown = 0; const vq = q ? searchVariants(q) : [];
  for (const n of pool) {
    if (q && !vq.some(v => nameForms(n).includes(v))) continue;
    if (++shown > 400) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = t('… refine the search to see more'); ul.appendChild(li); break; }
    const li = document.createElement('li'); li.tabIndex = -1; li.setAttribute('role', 'option');
    li.innerHTML = `<span>${esc(n.k === 'Space' ? roomName(n.n, n.l) : elemName(n))}${stateBadge(n)}</span><span class="m">${pretty(n.c)}</span>`;
    const disp = n.k === 'Space' ? roomName(n.n, n.l) : elemName(n); if (disp !== n.l) li.title = t('Name in the model:') + ' ' + n.l;   // the model's own name stays one hover away
    li.onclick = () => select(n);
    ul.appendChild(li);
  }
  let extra = 0;
  if (q && !view.result) for (const fn of searchProviders) { try { for (const it of fn(q).slice(0, 80)) {
    const li = document.createElement('li'); li.tabIndex = -1; li.setAttribute('role', 'option'); li.innerHTML = `<span>${esc(it.label)}</span><span class="m">${esc(it.tag || '')}</span>`; li.onclick = it.run; ul.appendChild(li); extra++; } } catch (e) { console.error('[building] search provider failed', e); } }
  const first = ul.querySelector('li[role=option]'); if (first) first.tabIndex = 0;
  $('count').textContent = view.result ? t('(result: {n})', { n: view.result.idxs.length }) : `(${app.graph.nodes.length}${extra ? ' + ' + extra : ''})`;
}
function listKeys() {
  const ul = $('list');
  ul.addEventListener('keydown', e => {
    const items = [...ul.querySelectorAll('li[role=option]')], i = items.indexOf(document.activeElement); if (i < 0) return;
    let j = -1; if (e.key === 'ArrowDown') j = Math.min(items.length - 1, i + 1); else if (e.key === 'ArrowUp') j = Math.max(0, i - 1); else if (e.key === 'Home') j = 0; else if (e.key === 'End') j = items.length - 1;
    if (j >= 0) { e.preventDefault(); items[i].tabIndex = -1; items[j].tabIndex = 0; items[j].focus(); } else if (e.key === 'Enter') { e.preventDefault(); items[i].click(); }
  });
  $('search').addEventListener('keydown', e => { if (e.key === 'ArrowDown') { const f = ul.querySelector('li[role=option]'); if (f) { e.preventDefault(); f.focus(); } } });
}
function buildStates() {
  const box = $('statesList'); box.innerHTML = '';
  const items = app.stateList().filter(s => s.kind === 'door' || s.kind === 'window');
  const shown = s => { const n = app.nodeByGuid.get(s.id); return n ? elemName(n) : s.label; };
  items.sort((a, b) => a.kind.localeCompare(b.kind) || shown(a).localeCompare(shown(b)));
  items.forEach(s => {
    const row = document.createElement('div'); row.className = 'strow'; row.dataset.id = s.id;
    row.innerHTML = `<button class="lnk stl" type="button">${esc(shown(s))}</button><button class="btn sm stb" type="button" ${s.values.length > 1 ? `title="${esc(t('Change the state'))}"` : `disabled title="${esc(t('Fixed: it cannot be opened'))}"`}>${esc(stateText(s.state))}</button>`;
    row.querySelector('.stl').onclick = () => select(s.id);
    row.querySelector('.stb').onclick = () => app.toggleState(s.id);
    box.appendChild(row);
  });
  $('statesCount').textContent = `(${items.length})`;
  const all = st => () => app.stateList().filter(s => s.kind === 'door' || s.kind === 'window').forEach(s => { if (s.values.includes(st)) app.setState(s.id, st); });
  $('openAll').onclick = all('open'); $('closeAll').onclick = all('closed');
}
function onState(e) {
  document.querySelectorAll(`.stb[data-id="${e.id}"]`).forEach(b => { b.textContent = stateText(e.state); });
  const row = document.querySelector(`.strow[data-id="${e.id}"] .stb`); if (row) row.textContent = stateText(e.state);
  if (view.selected && (view.selected.n === e.id || (view.selected.pick && view.selected.id === e.id))) renderInfo(view.selected);
}

// ---------- selection and painting ----------
const isSpace = i => nodeAt(i).k === 'Space';
const paintIdx = (i, color, opacity, emis, ei) => { const o = objOf(nodeAt(i)); if (o) app.paint(o, { color, opacity, emissive: emis, ei }); };
function relatedOf(n) {
  if (n.k === 'Space') return { rooms: n.adj || [], elems: app.boundedBy[n.i] || [] };
  return { rooms: n.bd || [], elems: [] };
}
export function restyle() {
  const sel = view.selected && view.selected.n ? view.selected : null;
  const active = !!(view.result || sel || view.checked.size);
  app.meshByGuid.forEach((o, guid) => {
    const n = app.nodeByGuid.get(guid); const space = n && n.k === 'Space';
    app.paint(o, active ? { opacity: view.only && view.result ? 0 : space ? Math.min(view.dim, 0.1) : view.dim } : null);
  });
  if (app.outline && app.outline.on()) {   // outline mode (outline.js): the thing keeps its own look, a faint glow of its colour at most; the border says what it is
    if (view.result && view.resultVisible) for (const i of view.result.idxs) paintIdx(i, null, undefined, isSpace(i) ? null : RESULT_COLOR, 0.1);
    for (const i of view.checked) paintIdx(i, null, undefined, null);
    if (sel) {
      if (!view.result) { const rel = relatedOf(sel); rel.rooms.forEach(i => paintIdx(i, null, undefined, null)); rel.elems.forEach(i => paintIdx(i, null, undefined, ELEM_COLOR, 0.1)); }
      paintIdx(sel.i, null, undefined, null);
    }
    if (app.outline.sync) app.outline.sync();
    app.requestRender(); return;
  }
  if (view.result && view.resultVisible) for (const i of view.result.idxs) paintIdx(i, RESULT_COLOR, isSpace(i) ? 0.4 : 0.95, RESULT_COLOR);
  for (const i of view.checked) paintIdx(i, CHECK_COLOR, isSpace(i) ? 0.45 : 1, CHECK_COLOR);
  if (sel) {
    if (!view.result) { const rel = relatedOf(sel); rel.rooms.forEach(i => paintIdx(i, ROOM_COLOR, 0.42, ROOM_COLOR)); rel.elems.forEach(i => paintIdx(i, ELEM_COLOR, 0.95, ELEM_COLOR)); }
    paintIdx(sel.i, SELECT_COLOR, isSpace(sel.i) ? 0.5 : 1, SELECT_COLOR);
  }
  app.requestRender();
}
function resolve(x) {
  if (x == null) return null;
  if (typeof x === 'object' && x.n && x.i != null) return x;
  const s = String(x);
  if (app.nodeByGuid.has(s)) return app.nodeByGuid.get(s);
  let by = app.graph.nodes.filter(n => n.l.toLowerCase() === s.toLowerCase());
  if (by.length > 1) by = by.filter(n => n.c !== 'IfcOpeningElement');   // a door and its opening share a label
  return by.length === 1 ? by[0] : null;
}
// select(guidOrId | node | null): an element or room by GUID (or unique label), or a registered pickable by id
export function select(x, opts = {}) {
  if (x == null) { clearSelection(); return null; }
  const n = resolve(x);
  if (n) {
    view.selected = n; renderInfo(n);
    const rel = relatedOf(n); ensureVisible([n.i, ...rel.rooms, ...rel.elems]);
    restyle(); if (opts.focus !== false && app.mode === 'orbit') app.focus(objOf(n));
    app.emit('select', { id: n.n, kind: n.k === 'Space' ? 'room' : 'element', node: n, label: n.l });
    return { id: n.n, kind: n.k === 'Space' ? 'room' : 'element', label: n.l, displayName: n.k === 'Space' ? roomName(n.n, n.l) : elemName(n), class: n.c };
  }
  for (const [obj, p] of pickables) if (p.id === String(x)) {
    view.selected = { pick: true, id: p.id, obj, meta: p.meta, l: p.meta.label || p.id };
    renderInfo(view.selected); restyle(); if (opts.focus !== false && app.mode === 'orbit') app.focus(obj);
    app.emit('select', { id: p.id, kind: 'pickable', object: obj, meta: p.meta, label: view.selected.l });
    return { id: p.id, kind: 'pickable', label: view.selected.l };
  }
  throw new Error('Nothing with id "' + x + '".');
}
export function clearSelection() {
  const had = !!view.selected; view.selected = null; restyle(); renderInfo(null);
  if (had) app.emit('select', { id: null, kind: null });
}
export function selectedInfo() {
  const s = view.selected; if (!s) return null;
  if (s.pick) return { id: s.id, kind: 'pickable', label: s.l };
  return { id: s.n, kind: s.k === 'Space' ? 'room' : 'element', label: s.l, displayName: s.k === 'Space' ? roomName(s.n, s.l) : elemName(s), class: s.c, storey: s.st >= 0 ? app.graph.storeys[s.st].l : null, state: app.getState(s.n) || null };
}

// ---------- the inspector ----------
const deps = { providers: infoProviders, relatedOf, nodeAt, floorOf, pretty, select: (x, o) => select(x, o) };
app._inspDeps = deps;
export function renderInfo(n) { renderInspector($('info'), n, deps); }

// ---------- queries: the Queries panel ----------
// One catalogue (examples.js) with categories; every row stays in the page in catalogue order (the command palette clicks `.qbtn` number k), the
// category chips, the search and the services/weather availability only hide rows. The last run of each example is remembered for the session.
const exampleText = ex => (ex.text != null ? ex.text : QNS + (ex.pre || '') + '\n' + ex.q);
const qx = { cat: 'all', text: '', last: {}, rows: [], chips: null };
try { Object.assign(qx.last, JSON.parse(sessionStorage.getItem('reteBuilding.qx.last') || '{}')); } catch { /* no storage */ }
const saveLast = () => { try { sessionStorage.setItem('reteBuilding.qx.last', JSON.stringify(qx.last)); } catch { /* private window */ } };
const GRAPH_BADGE = { house: 'House', services: 'Services', weather: 'Weather' };
const graphBadge = ex => { const g = [].concat(ex.graph || 'house'); return g.length > 1 ? t('2 graphs') : t(GRAPH_BADGE[g[0]] || 'House'); };
const graphTip = ex => [].concat(ex.graph || 'house').map(g => t(GRAPH_BADGE[g] || 'House')).join(' + ') + (ex.store === 'all' ? ' · ' + t('one store, built in the page') : ex.store === 'weather' ? ' · ' + t('the weather file') : '');
const needsText = ex => (ex.needs === 'room' ? t('needs a room') : t('needs a selection'));
const catTitle = id => { const c = CATEGORIES.find(x => x.id === id); return c ? t(c.title) : id; };
function qxCss() {
  if (document.getElementById('qx-css')) return;
  const st = document.createElement('style'); st.id = 'qx-css';
  st.textContent = '.qx-find{display:flex;gap:6px;margin:0 0 6px}.qx-find .inp{flex:1;min-width:0}.qx-chips{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 8px}.qx-chip{white-space:nowrap}.qx-chip[aria-pressed=true]{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}.qx-chip .n{opacity:.75;margin-left:4px;font-variant-numeric:tabular-nums}' +
    '.qx-note{margin:0 0 6px}.qx-list{list-style:none;margin:0;padding:0}.qx-row{display:flex;gap:4px;align-items:stretch;margin:3px 0}.qx-row[hidden]{display:none}.qx-row .scen-btn{margin:0;width:auto;flex:1;min-width:0}.qx-row .qx-ed{flex:none;align-self:flex-start;min-width:34px}.qx-meta{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;align-items:center}.qx-meta .badge{font-size:11px}.qx-meta .need{background:transparent;border:1px dashed var(--line2,var(--line))}.qx-meta .need.ok{border-style:solid;color:var(--ok,var(--ink2))}.qx-last{font-size:11px;color:var(--dim)}.qx-empty{margin:8px 0}#queries #qmeta{position:sticky;top:0;z-index:2;margin:0 0 6px;padding:6px 8px;background:var(--s1);border:1px solid var(--line);border-radius:var(--r2)}';
  document.head.appendChild(st);
}
function qxFilter() {
  const f = qx.text.trim().toLowerCase(), counts = { all: 0 };
  EXAMPLES.forEach((ex, k) => {
    const row = qx.rows[k]; if (!row) return;
    const ok = exampleAvailable(ex) && (!f || (ex.title + ' ' + ex.description + ' ' + (ex.category ? catTitle(ex.category) : '')).toLowerCase().includes(f));
    if (ok) { counts.all++; counts[ex.category] = (counts[ex.category] || 0) + 1; }
    row.hidden = !ok || (qx.cat !== 'all' && ex.category !== qx.cat);
  });
  for (const [id, b] of Object.entries(qx.chips || {})) { b.querySelector('.n').textContent = String(counts[id] || 0); b.hidden = id !== 'all' && !EXAMPLES.some(e => e.category === id && exampleAvailable(e)); b.setAttribute('aria-pressed', String(qx.cat === id)); }
  const shown = EXAMPLES.filter((ex, k) => qx.rows[k] && !qx.rows[k].hidden).length, empty = $('qxEmpty'); if (empty) empty.hidden = shown > 0;
  const note = $('qxNote'); if (note) note.textContent = qx.cat === 'all' ? t('Every category, {n} ready queries.', { n: counts.all }) : t(CATEGORY_NOTES[qx.cat] || '');
}
function qxMeta(k) {
  const ex = EXAMPLES[k], row = qx.rows[k]; if (!row) return;
  const last = qx.last[ex.id], ok = !ex.needs || ex.ready;
  row.querySelector('.qx-meta').innerHTML = `<span class="badge" title="${esc(graphTip(ex))}">${esc(graphBadge(ex))}</span>${ex.needs ? `<span class="badge need${ok ? ' ok' : ''}" title="${esc(ok ? t('Ready: it uses what you selected') : t('Select something first, or open it in SPARQL to see it on a sample'))}">${esc(needsText(ex))}${ok ? ' ✓' : ''}</span>` : ''}${ex.level === 'advanced' ? `<span class="badge">${esc(t('advanced'))}</span>` : ''}${last ? `<span class="qx-last">${esc(t('last run: {n} rows', { n: last.rows }))} · ${last.ms} ms</span>` : ''}`;
}
function addExampleRows(from) {
  const list = $('qxList');
  for (let k = from; k < EXAMPLES.length; k++) {
    const ex = EXAMPLES[k], li = document.createElement('li'); li.className = 'qx-row'; li.dataset.id = ex.id || String(k);
    li.innerHTML = `<button type="button" class="scen-btn qbtn">${esc(ex.title || ex.label)}<small>${esc(ex.description || ex.desc || '')}</small><span class="qx-meta"></span></button><button type="button" class="btn ghost sm qx-ed" title="${esc(t('Open in SPARQL to read and edit the query'))}" aria-label="${esc(t('Open in SPARQL'))}: ${esc(ex.title || ex.label)}">${icon('query')}</button>`;
    li.querySelector('.qbtn').onclick = () => runExample(k); li.querySelector('.qx-ed').onclick = () => openInConsole(k);
    list.appendChild(li); qx.rows[k] = li; qxMeta(k);
  }
}
function buildQueries() {
  EXAMPLES = makeExamples(); app.examples = EXAMPLES; qxCss();
  const box = $('queries');
  box.innerHTML = `<div class="qx-find"><input class="inp" id="qxSearch" type="search" placeholder="${esc(t('Search the ready queries'))}" aria-label="${esc(t('Search the ready queries'))}"></div><div class="qx-chips" id="qxChips" role="group" aria-label="${esc(t('Categories'))}"></div><p class="note qx-note" id="qxNote"></p><ul class="qx-list" id="qxList"></ul><p class="note qx-empty" id="qxEmpty" hidden>${esc(t('Nothing matches.'))}</p>`;
  qx.chips = {};
  { const qm = $('qmeta'); if (qm) box.insertBefore(qm, $('qxList')); }   // the status line of the last run, above the list
  for (const [id, title] of [['all', t('All')], ...CATEGORIES.map(c => [c.id, t(c.title)])]) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm qx-chip'; b.dataset.cat = id; b.setAttribute('aria-pressed', String(id === qx.cat));
    b.innerHTML = `${esc(title)}<span class="n"></span>`; b.onclick = () => { qx.cat = id; qxFilter(); }; $('qxChips').appendChild(b); qx.chips[id] = b;
  }
  $('qxSearch').oninput = e => { qx.text = e.target.value; qxFilter(); };
  addExampleRows(0); qxFilter();
  const refresh = () => { EXAMPLES.forEach((ex, k) => { if (ex.needs) qxMeta(k); }); };
  app.on('select', refresh);
  app.on('ready', () => { qxFilter(); app.emit('rendered-examples', {}); });   // the services and the weather are known once the page is ready
  const op = $('opacity'); op.oninput = () => { view.dim = +op.value / 100; restyle(); };
  $('openConsole').onclick = () => app.shell.openTab('console');
  app.emit('rendered-examples', {});
}
// more ready queries after the page is built: [{label, desc, q, pre, cols, run?}] (kept for modules that add their own)
export function addExamples(title, items) {
  const from = EXAMPLES.length;
  items.forEach((it, i) => EXAMPLES.push({ id: 'extra.' + (from + i), category: it.category || 'spaces', title: it.label, description: it.desc, graph: it.graph || 'house', store: 'main', level: 'basic', needs: null, ready: true, highlight: [], hide: [], link: {}, ...it }));
  addExampleRows(from); qxFilter(); app.emit('rendered-examples', {}); return from;
}
function markOn(k) { qx.rows.forEach((r, j) => r && r.querySelector('.qbtn').classList.toggle('on', j === k)); }
function showMeta(text) { setQmeta(text); }
// the console shows the example as it would run: its text, and the store it needs (the weather examples run on the weather file or on the merged store)
function loadInConsole(ex) {
  if (ex.store && (ex.store !== 'main' || getStore() === 'weather')) setStore(ex.store);
  if (app.console) { app.console.setText(exampleText(ex)); if (app.console.syncStore) app.console.syncStore(); }
}
function openInConsole(k) { const ex = EXAMPLES[k]; markOn(k); loadInConsole(ex); app.shell.openTab('console'); }
async function runExample(k) {
  const ex = EXAMPLES[k]; markOn(k); loadInConsole(ex);
  if (ex.needs && !ex.ready) { showMeta(ex.needs === 'room' ? t('Select a room first (click it in the 3D view or in the Explore list), then run this example again. The SPARQL tab shows the query on a sample.') : t('Select something in the 3D view first, then run this example again. The SPARQL tab shows the query on a sample.')); app.notify && app.notify(t('This example needs a selection')); return; }
  if (ex.run) {   // a legacy example that is also computed from the index
    const t0 = performance.now(); const { idxs, rows } = ex.run(app.graph.nodes);
    if (app.log) app.log('info', 'query', `${ex.label}: ${t('{n} rows (from the index)', { n: rows.length })} · ${Math.round(performance.now() - t0)} ms`);
    showResult({ label: ex.label, cols: ex.cols, rows, idxs: [...new Set(idxs)], query: exampleText(ex), source: 'ready' }, { open: true }); return;
  }
  showMeta(t('running on the graph…'));
  try {
    let r;
    if (ex.id && !ex.id.startsWith('extra.')) { r = await runEntry(ex, m => { if (m) showMeta(m); }); if (r.needsSelection) return; }
    else { r = toResult(ex.label, await runSparql(exampleText(ex), m => { if (m) showMeta(m); })); r.query = exampleText(ex); r.source = 'ready'; }
    qx.last[ex.id] = { rows: r.rows.length, ms: r.ms }; saveLast(); qxMeta(k);
    showResult(r, { open: true });
  } catch (e) { showMeta(t('Query error: {msg}', { msg: e.message || e })); }
}
export async function runCustom(q, { quiet } = {}) {
  if (!q.trim()) return null;
  const j = await runSparql(q);
  if (j.kind !== 'select') return j;
  showResult(Object.assign(toResult('Custom query', j), { query: q, source: 'custom' }), quiet ? {} : { open: true });
  return j;
}
export function showResult(r, opts = {}) {
  if (view.only) setOnly(false);
  view.result = r; view.resultVisible = opts.highlight !== false; view.checked.clear(); view.selected = null;
  lastQuery = { label: r.label, rows: r.rows.length, matched: r.idxs.length };
  ensureVisible(r.idxs); const revealed = revealPicks(r.picks || []); restyle();
  if (app.results) app.results.show(r, opts); else app.pendingResult = [r, opts];
  buildList($('search').value.trim().toLowerCase()); renderResultLayer(); renderInfo(null);
  if (app.mode === 'orbit' && opts.frame !== false) frameSet(r.idxs, r.picks || []);
  const vis = r.idxs.filter(i => objOf(nodeAt(i))).length, np = (r.picks || []).length;
  const kt = kindsText(r);
  setQmeta([t('{n} matched', { n: r.idxs.length + np }), vis < r.idxs.length ? t('{n} in 3D', { n: vis }) : '', kt ? t('highlighted') + ': ' + kt : '', revealed.length ? t('layers switched on: {names}', { names: revealed.map(id => dn('systems', id, (app.svc.sys.get(id) || {}).label || id)).join(', ') }) : ''].filter(Boolean).join(' · '), { only: !!(r.idxs.length || np) });
  app.resultPicks = r.picks || [];
  app.emit('result', { ...lastQuery, picks: app.resultPicks });
}
export const lastQueryInfo = () => lastQuery;
export function clearResult() {
  view.result = null; view.resultVisible = true; view.checked.clear(); view.selected = null; lastQuery = null; restyle();
  [...document.querySelectorAll('.qbtn')].forEach(b => b.classList.remove('on'));
  setOnly(false); $('qmeta').hidden = true; buildList($('search').value.trim().toLowerCase()); renderResultLayer(); renderInfo(null);
  if (app.results) app.results.clear();
  app.resultPicks = []; app.emit('resultclear');
}
// "Show only these": the house things outside the result are not drawn, and the services layers that hold none of its things are switched off
// (what the layers were is put back by "Show everything" or by clearing the result). Things of a layer that stays on are all drawn.
let onlyLayers = null;
// a result thing of a services layer that is switched off would not be seen: its layer is switched on (named in the status line)
function revealPicks(picks) {
  if (!app.svc || !picks.length) return [];
  const off = new Set(app.svc.layerState().filter(l => !l.visible).map(l => l.id)), on = [];
  for (const sys of new Set(picks.map(id => { const th = app.svc.thingFor(id); return th && th.system; }))) { const l = sys && off.has(sys) && app.svc.layers.get(sys); if (l) { l.setVisible(true); on.push(sys); } }
  return on;
}
function setQmeta(text, { only = false } = {}) {
  const meta = $('qmeta'); if (!meta) return; meta.hidden = false;
  meta.innerHTML = `<span>${esc(text)}</span>${only ? ` <button class="btn sm" type="button" id="qOnly" aria-pressed="${!!view.only}">${esc(view.only ? t('Show everything') : t('Show only these'))}</button>` : ''}`;
  const b = $('qOnly'); if (b) b.onclick = () => setOnly(!view.only);
}
export function setOnly(on) {
  on = !!on && !!view.result; if (on === !!view.only) return on;
  view.only = on;
  if (app.svc) {
    if (on) { onlyLayers = app.svc.layerState().map(l => [l.id, l.visible]); const keep = new Set((view.result.picks || []).map(id => { const th = app.svc.thingFor(id); return th && th.system; }));
      app.svc.layers.forEach((l, id) => l.setVisible(keep.has(id))); }
    else if (onlyLayers) { const m = new Map(onlyLayers); app.svc.layers.forEach((l, id) => l.setVisible(m.has(id) ? !!m.get(id) : true)); onlyLayers = null; }
  }
  restyle(); const b = $('qOnly'); if (b) { b.textContent = on ? t('Show everything') : t('Show only these'); b.setAttribute('aria-pressed', String(on)); }
  return on;
}
function renderResultLayer() {
  const el = $('resultLayer');
  if (!view.result) { el.innerHTML = ''; return; }
  el.innerHTML = `<label class="sys" style="border-top:1px solid var(--line);margin-top:8px;padding-top:6px"><input type="checkbox" id="resultToggle" ${view.resultVisible ? 'checked' : ''}>
    <span class="swatch" style="background:var(--c-res)"></span>${esc(t('Query result'))} <span class="muted">(${view.result.idxs.length + (view.result.picks || []).length})</span>
    <span style="flex:1"></span><button class="btn ghost sm" type="button" id="resultClear" title="${esc(t('Clear the query result'))}">${esc(t('Clear'))}</button></label>`;
  $('resultToggle').onchange = e => { view.resultVisible = e.target.checked; restyle(); };
  $('resultClear').onclick = clearResult;
}
function frameSet(idxs, picks = []) {
  const objs = idxs.map(i => objOf(nodeAt(i))).filter(Boolean);
  if (app.svc) for (const id of picks) { const th = app.svc.thingFor(id); if (th && th.obj && th.obj.visible !== false) objs.push(th.obj); else if (!th && app.basement && app.basement.has(id)) { const o = app.basement.objectFor(id); if (o) objs.push(o); } }   // the services things of the result are framed too
  if (objs.length) app.focus(objs, { distance: undefined });
}

// ---------- picking in the scene ----------
const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
function deepVisible(o) { for (; o; o = o.parent) if (!o.visible) return false; return true; }
function pickAt(clientX, clientY) {
  const r = app.renderer.domElement.getBoundingClientRect();
  mouse.x = ((clientX - r.left) / r.width) * 2 - 1; mouse.y = -((clientY - r.top) / r.height) * 2 + 1;
  ray.setFromCamera(mouse, app.camera);
  let best = null;
  for (const h of castVisible(ray, [app.house])) {
    const o = h.object;
    if (o.isSprite || o.userData.storey != null || !deepVisible(o)) continue;
    if ((o.userData.alpha ?? 1) <= 0.2) continue;   // dimmed context is not picked (its look is in the batches; the proxy keeps the alpha)
    let p = o, guid = null, pid = null;
    while (p) { if (p.userData.pickId && !pid) pid = p.userData.pickId; if (p.userData.guid) { guid = p.userData.guid; break; } p = p.parent; }
    if (pid) { best = { id: pid, dist: h.distance, pick: true }; break; }
    if (guid && app.nodeByGuid.has(guid)) { best = { id: guid, dist: h.distance }; break; }
  }
  if (pickables.size) {
    const hs = castVisible(ray, [...pickables.keys()]).filter(h => deepVisible(h.object));
    if (hs.length && (!best || hs[0].distance < best.dist)) { let p = hs[0].object; while (p && !p.userData.pickId) p = p.parent; if (p) best = { id: p.userData.pickId, dist: hs[0].distance, pick: true }; }
  }
  return best;
}
function setupPicking() {
  const cv = app.renderer.domElement; let down = null;
  cv.addEventListener('pointerdown', e => {
    if (app.mode !== 'orbit' || e.button !== 0 || e.shiftKey || (app.measure && app.measure.active) || (app.vision && app.vision.active()) || app.pickBlocked) return;   // pickBlocked: a tool that reads the click itself (the wind probe). In a vision mode a click reads the value (vision-ui.js), the proxies are not where the storeys are drawn
    down = [e.clientX, e.clientY];
    const up = ev => {
      removeEventListener('pointerup', up);
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 5) return;
      const hit = pickAt(ev.clientX, ev.clientY);
      if (hit) select(hit.id); else if (app.selectedInfo && app.selectedInfo()) clearSelection();   // a click on nothing lets go of the selection
    };
    addEventListener('pointerup', up);
  });
  cv.addEventListener('dblclick', e => {
    if (app.mode !== 'orbit' || (app.vision && app.vision.active())) return;
    const hit = pickAt(e.clientX, e.clientY);
    if (hit && app.getState(hit.id) && ['door', 'window'].includes(app.stateList().find(s => s.id === hit.id)?.kind)) app.toggleState(hit.id);
  });
}

// ---------- boot ----------
export function initUI() {
  const g = app.graph;
  app.boundedBy = {};
  g.nodes.forEach(n => { (n.bd || []).forEach(r => { (app.boundedBy[r] = app.boundedBy[r] || []).push(n.i); }); });
  CLASS_ORDER.forEach(c => { classOn[c] = CLASS_STYLE[c].on; });
  g.storeys.forEach((s, i) => { storeyOn[i] = true; });
  g.nodes.forEach(n => {
    const o = objOf(n); if (!o) return;
    const b = new THREE.Box3().setFromObject(o);
    isRoof.set(n.n, (n.c === 'IfcSlab' && /^Dach/.test(n.l)) || ((n.c === 'IfcMember' || n.c === 'IfcBeam') && b.min.z > 2.85));
  });
  $('roofCount').textContent = [...isRoof.values()].filter(Boolean).length;
  buildClassToggles(); buildStoreyToggles(); buildLook(); buildStates(); buildList(''); buildQueries(); setupPicking(); listKeys(); bindInspector($('info'));
  $('count').textContent = `(${g.nodes.length})`;
  $('search').addEventListener('input', e => buildList(e.target.value.trim().toLowerCase()));
  $('resetView').onclick = () => { clearResult(); clearSelection(); app.frameAll(false); };
  app.on('state', onState);
  applyVisibility(); restyle();
  Object.assign(app, { select, clearSelection, registerInfo, registerPickable, registerLayer, registerSearch, addExamples, pickables, setVisibility, getVisibility: visibility,
    showResult, clearResult, selectedInfo, applyVisibility, lastQueryInfo, normClass, restyle, refreshInfo: () => renderInfo(view.selected), rebuildList: () => buildList($('search').value.trim().toLowerCase()),
    pickAt, setAllClasses, setAllStoreys, setClassVisible, setStoreyVisible, classCountOf: classCount, runCustom, uiView: view,
    hideElement, showElement, showHiddenElements, hiddenElements, isolateClass, isolatedClass });
  app.on('reset', e => { if (hiddenIds.size && e && (e.scope === 'view' || e.scope === 'all')) showHiddenElements(); });
  // the context menu (right click, long press): a module of its own, loaded after the first frame
  import('./contextmenu.js').then(m => m.initContextMenu()).catch(e => console.warn('[building] context menu did not start', e));
}
