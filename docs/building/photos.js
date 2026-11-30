// Pictures of the 3D view: taking them, keeping them, the gallery. Loaded on first use (photos-boot.js makes the button, the keys and the stand-in).
// annotate.js (the drawing editor) loads when a picture is opened.
//
//   app.photos = { take(opts) -> photo, draw(), list(), get(id), remove(id), removeAll(), open(id), gallery(bool), menu(anchor), restoreView(id, {time, instant}),
//                  retake(id), export(id, {annotated, caption, download}), annotate(idOrImage), addShapes(id, shapes), compare(a, b), stats(), importImage(blob),
//                  exportAll() (a ZIP), options(o?), caption(id) }       events 'photo' {taken | removed | updated, id}
//   take opts: { name, size: 1 | 2, ratio: 'asis' | '4:3' | '16:9' | '1:1', quad: 'pane' | 'all', pane, labels (room names), instrument (the held item), caption, silent, open, source, pair }
//
// How a picture is taken. The renderer keeps its drawing buffer (scene.js: preserveDrawingBuffer), so the picture is the canvas itself, read in the same task that draws
// it: app.renderNow(), then drawImage of the pane's rectangle into a 2D canvas, then PNG. Nothing of the page's HTML is in it (hint, legend, hotbar, crosshair): those are
// not in the canvas. The held instrument is drawn into the canvas after the scene, so it is switched off for the length of the capture unless "instrument" is asked for.
// 2x draws once at twice the pixel ratio (capped at 4096 px on the long side) and puts the pixel ratio back; the room names are hidden for the capture when labels is false.
// Whatever is changed is restored in a finally and the page is drawn once more, so the renderer ends as it was (pixel ratio, size, clear colour, layout, the held item).
// Metadata kept with each picture: the simulation's date and time, the real time, the camera mode and pose, the room the camera is in, what is at the centre, the weather
// source and the outdoor temperature, the scenario, the layers, the data files. A picture can restore its view (the pose and, unless told not to, the date and time).
// Storage: IndexedDB 'reteBuilding.photos' (stores photos = the record, blobs = the PNG, thumbs = a JPEG); a session-only copy in memory when IndexedDB is unavailable.
// Nothing is uploaded. Budget: 200 pictures or 200 MB, past which the gallery offers to delete the oldest.
import * as THREE from 'three';
import { app } from './app.js';
import { t, lang, fmtDate } from './i18n.js';
import { fmt, esc } from './shared.js';
import { roomName, elemName } from './classes.js';
import * as S from './tool-samples.js';
import { CAMERA_ICON } from './photos-boot.js';

const V3 = THREE.Vector3;
const MAX_COUNT = 200, MAX_BYTES = 200 * 1048576, MAX_PX = 4096, DB_NAME = 'reteBuilding.photos';
const OPTS_KEY = 'reteBuilding.photos.opts.v1', SEQ_KEY = 'reteBuilding.photos.seq';
const DEFAULTS = { size: 1, ratio: 'asis', quad: 'pane', labels: true, instrument: false, caption: false };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => 'ph-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const toBlob = (cv, type = 'image/png', q) => new Promise((res, rej) => cv.toBlob(b => (b ? res(b) : rej(new Error('The picture could not be encoded.'))), type, q));
const mk = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const svg = d => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const IC = {
  cam: CAMERA_ICON, pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>', grid: '<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>',
  down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>', copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>', trash: '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
  view: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>', again: '<path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v4h-4"/>', name: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  split: '<rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M12 5v14"/>', zip: '<path d="M6 3h9l4 4v14H6z"/><path d="M12 3v6M12 11v2M12 15v2"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>',
};

// ---------------------------------------------------------------- options
let OPTS = { ...DEFAULTS };
try { Object.assign(OPTS, JSON.parse(localStorage.getItem(OPTS_KEY) || '{}')); } catch { /* no storage */ }
const saveOpts = () => { try { localStorage.setItem(OPTS_KEY, JSON.stringify(OPTS)); } catch { /* no storage */ } };
function options(o) {
  if (o) { for (const k of Object.keys(DEFAULTS)) if (k in o) OPTS[k] = o[k]; OPTS.size = +OPTS.size === 2 ? 2 : 1; saveOpts(); app.requestRender(); }
  return { ...OPTS };
}

// ---------------------------------------------------------------- storage
const STORES = ['photos', 'blobs', 'thumbs'];
const mem = { photos: new Map(), blobs: new Map(), thumbs: new Map() };
let dbP = null, memoryOnly = false, degraded = false;
function openDb() {
  if (dbP) return dbP;
  dbP = new Promise(res => {
    try {
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => { const db = rq.result; for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' }); };
      rq.onsuccess = () => res(rq.result); rq.onerror = rq.onblocked = () => res(null);
    } catch { res(null); }
  }).then(db => { if (!db) memoryOnly = true; return db; });
  return dbP;
}
const rq = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function dbAll(s) { const db = await openDb(); const m = [...mem[s].values()]; if (!db) return m; try { return (await rq(db.transaction(s).objectStore(s).getAll())).concat(m); } catch { return m; } }
async function dbGet(s, id) { if (mem[s].has(id)) return mem[s].get(id); const db = await openDb(); if (!db) return null; try { return (await rq(db.transaction(s).objectStore(s).get(id))) || null; } catch { return null; } }
async function dbPut(s, rec) {
  const db = await openDb(); if (!db || mem[s].has(rec.id)) { mem[s].set(rec.id, rec); return; }
  try { await new Promise((res, rej) => { const tx = db.transaction(s, 'readwrite'); tx.objectStore(s).put(rec); tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); }); }
  catch (e) { mem[s].set(rec.id, rec); if (!degraded) { degraded = true; app.notify && app.notify(t('The browser refused to store the picture (full or private window): it is kept until the page closes.'), { ms: 7000 }); } }
}
async function dbDel(s, id) {
  mem[s].delete(id); const db = await openDb(); if (!db) return;
  try { await new Promise((res, rej) => { const tx = db.transaction(s, 'readwrite'); tx.objectStore(s).delete(id); tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error); }); } catch { /* gone anyway */ }
}
let index = null;   // the records, newest first, loaded on the first list()
async function ensureIndex() { if (!index) { index = (await dbAll('photos')).filter(r => r && r.id); index.sort((a, b) => b.taken - a.taken); } return index; }
const find = async id => (await ensureIndex()).find(r => r.id === id) || null;
async function need(id) { const r = await find(id); if (!r) throw new Error(t('No picture "{n}".', { n: id })); return r; }
const emit = (kind, id) => app.emit('photo', { [kind]: true, kind, id });

// ---------------------------------------------------------------- what is in the picture's caption and metadata
const simNow = () => { try { const g = app.sun.get(); return { date: g.date, time: g.time, timeStr: g.timeStr }; } catch { return null; } };
export const simText = sim => {
  if (!sim) return '';
  const [y, m, d] = sim.date.split('-').map(Number);
  return fmtDate(new Date(Date.UTC(y, m - 1, d)), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) + ' ' + sim.timeStr;
};
const nameOfThing = id => {
  const nd = app.nodeByGuid.get(id); if (nd) return nd.k === 'Space' ? roomName(nd.n, nd.l) : elemName(nd);
  const th = app.svc && app.svc.thingFor && app.svc.thingFor(id); if (th) return (lang === 'en' ? th.d.label : (th.d.labels && (th.d.labels[lang] || th.d.labels.en))) || th.d.label || id;
  return id;
};
function weatherNow() {
  const w = app.weather; if (!w) return null;
  try {
    const src = w.source && w.source(); if (!src || src === 'off') return { source: 'off', label: t('Off') };
    const v = w.now ? w.now() : null, sim = w.simulated && w.simulated();
    return { source: src, label: src === 'tmy' ? t('Typical year (PVGIS TMY)') : t('Year 2025 (ERA5)'), T: v && Number.isFinite(v.T) ? +v.T.toFixed(1) : null, RH: v && Number.isFinite(v.RH) ? Math.round(v.RH) : null, scenario: sim && w.describeScenario ? w.describeScenario() : '' };
  } catch { return null; }
}
function cameraPose(reg) {
  const c = app.camera; c.updateMatrixWorld(true);
  const f = new V3(0, 0, -1).applyQuaternion(c.quaternion), mode = app.mode || 'orbit';
  const p = { mode, position: c.position.toArray().map(v => +v.toFixed(4)), quaternion: c.quaternion.toArray().map(v => +v.toFixed(6)), fov: +c.fov.toFixed(3), aspect: +c.aspect.toFixed(4), yaw: +Math.atan2(-f.x, f.y).toFixed(4), pitch: +Math.asin(Math.max(-1, Math.min(1, f.z))).toFixed(4) };
  if (mode === 'orbit' && app.controls) p.target = app.controls.target.toArray().map(v => +v.toFixed(4));
  return p;
}
function lookingAt(reg) {
  try {
    const V = app.viewport, st = app.renderer.domElement.parentElement.getBoundingClientRect();
    const pane = reg.panes.find(p => p.id === '3d'); if (!pane || !V.pick) return null;
    const hit = V.pick(st.left + pane.rect.x + pane.rect.w / 2, st.top + pane.rect.y + pane.rect.h / 2, '3d');
    return hit ? { id: hit.id, name: nameOfThing(hit.id), distance: +hit.dist.toFixed(2), point: hit.point.map(v => +v.toFixed(3)) } : null;
  } catch { return null; }
}
function collectMeta(reg) {
  const pose = cameraPose(reg), eye = new V3(...pose.position);
  const room = S.roomGuidAt(new V3(eye.x, eye.y, Math.min(eye.z, 2.3)));
  const at = lookingAt(reg), wx = weatherNow();
  let roomT = null; try { if (room && app.statevars) { const v = app.statevars.getValue('room-air-temperature', room.guid); if (Number.isFinite(v)) roomT = +v.toFixed(1); } } catch { /* none */ }
  let scenario = null; try { const a = app.scenarios && app.scenarios.active && app.scenarios.active(); if (a) scenario = { id: a.id, name: (a.result && (a.result.label || a.result.name)) || a.id }; } catch { /* none */ }
  let layers = null; try { layers = { ...(app.getVisibility ? app.getVisibility() : {}), xray: !!(app.svc && app.svc.isXray && app.svc.isXray()) }; } catch { /* none */ }
  return {
    sim: simNow(), real: new Date().toISOString(), pose, layout: app.viewport ? app.viewport.getLayout() : 'single', region: reg.id,
    room: room ? room.guid : null, roomName: room ? roomName(room.guid, room.label) : '', target: at ? { id: at.id, name: at.name, distance: at.distance } : null, targetName: at ? at.name : '',
    weather: wx, outdoorT: wx && wx.T != null ? wx.T : null, roomT, scenario, layers,
    section: app.section && app.section.get ? (() => { try { return app.section.get(); } catch { return null; } })() : null,
    data: { systems: (app.SYSTEMS_JSON || '').split('/').pop(), weather: (app.WEATHER_JSON || '').split('/').pop(), page: app.version || 1 },
  };
}
// "FZK-Haus · Küche · 21 Jun 2025 15:00 · 2025 weather · 31.4 °C outside"
export function captionOf(rec) {
  const m = rec.meta || {}, o = ['FZK-Haus'];
  const where = m.roomName || (m.pose && m.pose.mode !== 'orbit' ? t('Outside') : ''); if (where) o.push(where);
  if (m.sim) o.push(simText(m.sim));
  if (m.weather && m.weather.source !== 'off' && m.weather.label) o.push(m.weather.label);
  if (m.outdoorT != null) o.push(fmt.temp(m.outdoorT) + ' ' + t('outside'));
  if (m.weather && m.weather.scenario) o.push(m.weather.scenario);
  else if (m.scenario) o.push(m.scenario.name);
  return o.join(' · ');
}

// ---------------------------------------------------------------- capture
function regionOf(o) {
  const V = app.viewport, st = app.renderer.domElement.parentElement, W = st.clientWidth, H = st.clientHeight;
  const ps = V && V.panes ? V.panes() : [];
  if (ps.length <= 1) return { kind: 'pane', id: ps[0] ? ps[0].id : '3d', rect: { x: 0, y: 0, w: W, h: H }, panes: ps.length ? ps : [{ id: '3d', projection: 'perspective', rect: { x: 0, y: 0, w: W, h: H } }] };
  if (o.quad === 'all') return { kind: 'all', id: 'all', rect: { x: 0, y: 0, w: W, h: H }, panes: ps };
  const id = o.pane || (V.hovered && V.hovered.pane) || '3d', p = ps.find(x => x.id === id) || ps.find(x => x.id === '3d') || ps[0];
  return { kind: 'pane', id: p.id, rect: { ...p.rect }, panes: [p] };
}
const RATIOS = { '4:3': 4 / 3, '16:9': 16 / 9, '1:1': 1 };
// Draw the page once into a 2D canvas. Everything it changes is put back, and the page is drawn again, before it returns.
function captureCanvas(o) {
  const R = app.renderer, cv = R.domElement, reg = regionOf(o);
  const pr0 = R.getPixelRatio(), size0 = R.getSize(new THREE.Vector2()), clear0 = R.getClearColor(new THREE.Color()).clone(), alpha0 = R.getClearAlpha();
  const meta = collectMeta(reg);
  let pr = pr0; if (+o.size === 2) pr = Math.max(pr0, Math.min(pr0 * 2, MAX_PX / size0.x, MAX_PX / size0.y));
  const T = !o.instrument && app.tools && typeof app.tools.state === 'function' ? app.tools.state() : null, held0 = T ? T.enabled : null;
  const rl = !o.labels && app.roomLabels && app.roomLabels.visible ? app.roomLabels : null;
  let out;
  try {
    if (pr !== pr0) R.setPixelRatio(pr);
    if (T) T.enabled = false; if (rl) rl.visible = false;
    app.renderNow();
    const k = cv.width / size0.x, rx = Math.round(reg.rect.x * k), ry = Math.round(reg.rect.y * k), rw = Math.max(1, Math.round(reg.rect.w * k)), rh = Math.max(1, Math.round(reg.rect.h * k));
    const full = document.createElement('canvas'); full.width = rw; full.height = rh;
    const g = full.getContext('2d'); g.drawImage(cv, rx, ry, rw, rh, 0, 0, rw, rh);
    for (const p of reg.panes) {   // the drawings of the elevations and the plan have a 2D layer of their own over the GL canvas
      if (p.projection !== 'orthographic') continue;
      const ov = document.querySelector('#vpPanes [data-pane="' + p.id + '"] canvas'); if (ov && ov.width) g.drawImage(ov, (p.rect.x - reg.rect.x) * k, (p.rect.y - reg.rect.y) * k, p.rect.w * k, p.rect.h * k);
    }
    // framing: crop the middle, never stretch
    const want = RATIOS[o.ratio]; let cx = 0, cy = 0, cw = rw, ch = rh;
    if (want) { if (rw / rh > want) { cw = Math.round(rh * want); cx = Math.round((rw - cw) / 2); } else { ch = Math.round(rw / want); cy = Math.round((rh - ch) / 2); } }
    if (cx || cy || cw !== rw || ch !== rh) { out = document.createElement('canvas'); out.width = cw; out.height = ch; out.getContext('2d').drawImage(full, cx, cy, cw, ch, 0, 0, cw, ch); } else out = full;
    meta.size = +o.size === 2 ? 2 : 1; meta.pixelRatio = +(pr).toFixed(3);
    if (reg.id === '3d') meta.proj = { fov: meta.pose.fov, aspect: meta.pose.aspect, crop: { x: cx / rw, y: cy / rh, w: cw / rw, h: ch / rh } };
  } finally {
    if (pr !== pr0) R.setPixelRatio(pr0);
    if (Math.abs(R.getSize(new THREE.Vector2()).x - size0.x) > 0.01) R.setSize(size0.x, size0.y);
    R.setClearColor(clear0, alpha0);
    if (T) T.enabled = held0; if (rl) rl.visible = true;
    app.renderNow();
  }
  return { canvas: out, meta, reg };
}
async function thumbOf(cv, w = 320) {
  const s = Math.min(1, w / cv.width), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(cv.width * s)); c.height = Math.max(1, Math.round(cv.height * s));
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(cv, 0, 0, c.width, c.height);
  return { blob: await toBlob(c, 'image/jpeg', 0.82), w: c.width, h: c.height };
}

// ---------------------------------------------------------------- the small pieces on the page: the flash, the toast
let CSS_ON = false;
function css() {
  if (CSS_ON) return; CSS_ON = true;
  const st = mk('style'); st.id = 'photosCss'; st.textContent = `
#photoFlash{position:absolute;inset:0;z-index:9;background:#fff;opacity:0;pointer-events:none}
#photoToast{position:absolute;right:62px;bottom:150px;z-index:9;display:flex;gap:10px;align-items:center;max-width:min(340px,calc(100% - 90px));padding:6px 10px 6px 6px;background:var(--overlay);backdrop-filter:blur(6px);border:1px solid var(--line);border-radius:12px;color:var(--ink);font-size:var(--fs-sm)}
#photoToast img{width:56px;height:42px;object-fit:cover;border-radius:6px;flex:none;background:var(--s3)} #photoToast .pt-t{min-width:0;display:flex;flex-direction:column;gap:2px} #photoToast b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:var(--fs-sm)}
#photoToast .pt-a{display:flex;gap:10px} #photoToast button{all:unset;cursor:pointer;color:var(--accent);font-size:var(--fs-xs);text-decoration:underline} #photoToast button:focus-visible{outline:2px solid var(--accent)}
@media (max-width:640px){#photoToast{bottom:136px}}
.ph-card{position:fixed;z-index:60;display:flex;flex-direction:column;background:var(--s1);color:var(--ink);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);font-size:var(--fs-sm)}
.ph-card .ph-h{display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--line);cursor:grab;touch-action:none;user-select:none}
.ph-card .ph-h b{font-size:var(--fs-md);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ph-btn{display:inline-flex;align-items:center;gap:5px;min-height:var(--hit);padding:0 9px;border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);color:var(--ink);cursor:pointer;font:inherit;font-size:var(--fs-sm)}
.ph-btn:hover:not(:disabled){border-color:var(--accent)} .ph-btn:disabled{opacity:.45;cursor:default} .ph-btn.pri{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)} .ph-btn:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.ph-btn.ic{padding:0;width:var(--hit);justify-content:center}
#photoGallery{right:12px;top:56px;width:min(440px,calc(100vw - 24px));max-height:calc(100vh - 120px)}
#photoGallery .ph-bar{display:flex;flex-wrap:wrap;gap:6px;padding:8px 10px;border-bottom:1px solid var(--line)}
#photoGallery .ph-note{padding:6px 10px;color:var(--dim);font-size:var(--fs-xs);border-bottom:1px solid var(--line)} #photoGallery .ph-warn{padding:6px 10px;background:var(--accent-weak);color:var(--ink);font-size:var(--fs-xs);display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#photoGallery .ph-grid{overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;padding:10px;align-content:start}
#photoGallery .ph-empty{padding:26px 16px;text-align:center;color:var(--dim)}
.ph-item{position:relative;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);overflow:hidden}
.ph-item.sel{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.ph-item .ph-th{all:unset;display:block;cursor:pointer;aspect-ratio:4/3;background:var(--s3)} .ph-item .ph-th:focus-visible{outline:2px solid var(--accent);outline-offset:-2px} .ph-item img{width:100%;height:100%;object-fit:cover;display:block}
.ph-item .ph-ck{position:absolute;left:6px;top:6px;width:18px;height:18px;margin:0;accent-color:var(--accent)}
.ph-item .ph-m{padding:5px 8px 2px;min-width:0} .ph-item .ph-n{display:block;width:100%;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:none;border:0;color:var(--ink);padding:0;text-align:left;font:inherit;font-weight:600;cursor:text}
.ph-item .ph-s{display:block;color:var(--dim);font-size:var(--fs-xs);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ph-item .ph-a{display:flex;gap:2px;padding:2px 4px 5px} .ph-item .ph-a .ph-btn{min-height:28px;width:28px;padding:0;justify-content:center;border-color:transparent;background:transparent}
.ph-item .ph-a .ph-btn:hover:not(:disabled){background:var(--s3)}
.ph-undo{padding:6px 10px;border-top:1px solid var(--line);display:flex;gap:10px;align-items:center;font-size:var(--fs-xs)}
@media (max-width:640px){#photoGallery{left:0;right:0;top:auto;bottom:54px;width:auto;height:62vh;max-height:none;border-radius:14px 14px 0 0} #photoGallery .ph-h{cursor:default}}
.ph-menu{position:fixed;z-index:62;width:min(300px,calc(100vw - 20px));padding:10px;display:flex;flex-direction:column;gap:8px}
.ph-menu label{display:flex;align-items:center;justify-content:space-between;gap:10px} .ph-menu select{min-height:var(--hit);background:var(--s2);color:var(--ink);border:1px solid var(--line);border-radius:var(--r2);padding:0 6px;font:inherit}
.ph-menu .ph-row{display:flex;gap:6px;flex-wrap:wrap} .ph-menu .ph-row .ph-btn{flex:1;justify-content:center} .ph-menu hr{border:0;border-top:1px solid var(--line);margin:2px 0} .ph-menu .ph-hint{color:var(--dim);font-size:var(--fs-xs)}
.ph-cmp{position:fixed;inset:0;z-index:90;display:flex;flex-direction:column;background:rgba(5,8,13,.94);color:#fff}
.ph-cmp .ph-ct{display:flex;align-items:center;gap:10px;padding:8px 10px} .ph-cmp .ph-ct b{flex:1;font-size:var(--fs-md)}
.ph-cmp .ph-cs{position:relative;flex:1;min-height:0;margin:0 10px 10px;touch-action:none;user-select:none;cursor:ew-resize}
.ph-cmp .ph-cs img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none}
.ph-cmp .ph-lab{position:absolute;top:8px;padding:3px 9px;border-radius:99px;background:rgba(0,0,0,.6);font-size:var(--fs-xs);max-width:46%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ph-cmp .ph-hd{position:absolute;top:0;bottom:0;width:2px;background:#fff;box-shadow:0 0 6px rgba(0,0,0,.6)} .ph-cmp .ph-hd i{position:absolute;top:50%;left:-15px;width:32px;height:32px;margin-top:-16px;border-radius:50%;background:#fff;color:#111;display:grid;place-items:center;font-style:normal;font-weight:700}
.ph-cmp input[type=range]{position:absolute;left:0;bottom:-2px;width:100%;opacity:0;height:30px;margin:0}
`;
  document.head.appendChild(st);
}
const stageEl = () => document.getElementById('stage') || document.body;
function flash() {
  if (reduced()) return; css();
  let f = document.getElementById('photoFlash'); if (!f) { f = mk('div'); f.id = 'photoFlash'; f.setAttribute('aria-hidden', 'true'); stageEl().appendChild(f); }
  f.style.transition = 'none'; f.style.opacity = '0.9';
  requestAnimationFrame(() => { f.style.transition = 'opacity 80ms linear'; f.style.opacity = '0'; });
}
let toastT = 0;
function toast(rec, thumbUrl) {
  css(); let el = document.getElementById('photoToast'); if (el) el.remove();
  el = mk('div'); el.id = 'photoToast'; el.setAttribute('role', 'status');
  el.innerHTML = `<img alt="" src="${thumbUrl}"><div class="pt-t"><b>${esc(rec.name)}</b><span class="pt-a"><button type="button" data-a="draw">${t('Draw')}</button><button type="button" data-a="open">${t('Photos')}</button></span></div>`;
  el.addEventListener('click', e => { const a = e.target.closest && e.target.closest('[data-a]'); if (!a) return; e.stopPropagation(); el.remove(); if (a.dataset.a === 'draw') openEditor(rec.id); else gallery(true); });
  el.addEventListener('pointerdown', e => e.stopPropagation());
  stageEl().appendChild(el); clearTimeout(toastT); toastT = setTimeout(() => el.remove(), 4200);
}

// ---------------------------------------------------------------- taking
let chain = Promise.resolve();
const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
const nextSeq = () => { let n = 0; try { n = +localStorage.getItem(SEQ_KEY) || 0; } catch { /* no storage */ } n++; try { localStorage.setItem(SEQ_KEY, String(n)); } catch { /* no storage */ } return n; };
const urls = new Map();   // id -> object URL of the thumbnail, while the gallery is open or a toast shows it
const thumbUrl = async id => { if (urls.has(id)) return urls.get(id); const th = await dbGet('thumbs', id); if (!th) return ''; const u = URL.createObjectURL(th.blob); urls.set(id, u); return u; };

async function take(o = {}) {
  const opt = { ...OPTS, ...o };
  if (!app.renderer || !app.house) throw new Error(t('The house is not on screen yet.'));
  const b = app.photos && app.photos.button; if (b) b.classList.add('busy');
  try {
    return await serial(async () => {
      if (!opt.silent) flash();
      const cap = captureCanvas(opt);
      const [blob, th] = await Promise.all([toBlob(cap.canvas), thumbOf(cap.canvas)]);
      const id = uid(), rec = {
        id, name: (o.name && String(o.name).trim()) || t('Photo {n}', { n: nextSeq() }), taken: Date.now(), width: cap.canvas.width, height: cap.canvas.height, bytes: blob.size, thumbBytes: th.blob.size,
        meta: cap.meta, ann: null, pair: o.pair || null, source: o.source || 'api', opts: { size: +opt.size === 2 ? 2 : 1, ratio: opt.ratio, quad: opt.quad, labels: !!opt.labels, instrument: !!opt.instrument }, captionOnExport: !!opt.caption, v: 1,
      };
      await ensureIndex();
      await dbPut('blobs', { id, blob }); await dbPut('thumbs', { id, blob: th.blob, w: th.w, h: th.h }); await dbPut('photos', rec);
      index.unshift(rec); index.sort((a, b) => b.taken - a.taken);
      emit('taken', id);
      const st = await stats();
      if (st.over) app.notify && app.notify(t('The photo store is over its limit ({n} pictures, {mb} MB): open Photos to delete the oldest.', { n: st.count, mb: (st.bytes / 1048576).toFixed(0) }), { ms: 7000 });
      if (galleryOpen) drawGallery();
      if (!opt.silent) { const u = await thumbUrl(id); toast(rec, u); }
      return rec;
    });
  } finally { if (b) b.classList.remove('busy'); }
}
async function draw() { const r = await take({ silent: true, source: 'draw' }); await openEditor(r.id); return r; }

async function list() { return (await ensureIndex()).map(r => ({ ...r })); }
async function get(id) { const r = await need(id); const [b, th] = await Promise.all([dbGet('blobs', id), dbGet('thumbs', id)]); return { ...r, blob: b && b.blob, thumb: th && th.blob }; }
async function stats() {
  const l = await ensureIndex(), bytes = l.reduce((a, r) => a + (r.bytes || 0) + (r.thumbBytes || 0), 0);
  return { count: l.length, bytes, maxCount: MAX_COUNT, maxBytes: MAX_BYTES, over: l.length > MAX_COUNT || bytes > MAX_BYTES, memoryOnly: memoryOnly || degraded, persistent: !memoryOnly };
}
const trash = [];   // the last deletions, for Undo: [{recs, blobs, thumbs}]
async function remove(ids) {
  ids = [].concat(ids); await ensureIndex(); const recs = [], blobs = [], thumbs = [];
  for (const id of ids) {
    const r = index.find(x => x.id === id); if (!r) continue;
    recs.push(r); blobs.push(await dbGet('blobs', id)); thumbs.push(await dbGet('thumbs', id));
    await Promise.all([dbDel('photos', id), dbDel('blobs', id), dbDel('thumbs', id)]);
    index = index.filter(x => x.id !== id); if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); }
    emit('removed', id);
  }
  if (recs.length) { trash.push({ recs, blobs, thumbs }); if (trash.length > 5) trash.shift(); }
  if (galleryOpen) { drawGallery(); showUndo(recs.length); }
  return recs.length;
}
async function undoRemove() {
  const x = trash.pop(); if (!x) return 0; await ensureIndex();
  for (let i = 0; i < x.recs.length; i++) { await dbPut('blobs', x.blobs[i]); await dbPut('thumbs', x.thumbs[i]); await dbPut('photos', x.recs[i]); index.push(x.recs[i]); emit('taken', x.recs[i].id); }
  index.sort((a, b) => b.taken - a.taken); if (galleryOpen) drawGallery(); return x.recs.length;
}
async function removeAll() {
  const n = (await ensureIndex()).length; if (!n) return 0;
  if (typeof confirm === 'function' && !confirm(t('Delete all {n} pictures of this browser? They cannot be brought back.', { n }))) return 0;
  const ids = index.map(r => r.id); trash.length = 0; const k = await remove(ids); trash.length = 0; if (galleryOpen) { const u = document.querySelector('#photoGallery .ph-undo'); if (u) u.hidden = true; } return k;
}
async function update(id, patch, blobs) {
  const r = await need(id); Object.assign(r, patch);
  if (blobs && blobs.thumb) { await dbPut('thumbs', { id, blob: blobs.thumb.blob, w: blobs.thumb.w, h: blobs.thumb.h }); r.thumbBytes = blobs.thumb.blob.size; if (urls.has(id)) { URL.revokeObjectURL(urls.get(id)); urls.delete(id); } }
  await dbPut('photos', r); emit('updated', id); if (galleryOpen) drawGallery(); return r;
}
async function rename(id, name) { name = String(name || '').trim(); if (!name) return null; return update(id, { name: name.slice(0, 80) }); }

// ---------------------------------------------------------------- going back to a view
async function restoreView(id, o = {}) {
  const r = await need(id), m = r.meta; if (!m || !m.pose) throw new Error(t('This picture has no view saved.'));
  if (app.photos.editing) closeEditor();
  const p = m.pose, instant = !!o.instant || reduced();
  if (o.time !== false && m.sim) app.sun.set({ date: m.sim.date, time: m.sim.time });
  const cam = app.camera;
  if (p.mode === 'orbit') {
    if (app.mode !== 'orbit') await cam.setMode('orbit');
    const pos = new V3(...p.position), tgt = new V3(...p.target);
    const finish = () => { cam.position.copy(pos); app.controls.target.copy(tgt); if (p.fov) { cam.fov = p.fov; cam.updateProjectionMatrix(); } cam.lookAt(tgt); app.controls.update(); app.requestRender(); };
    if (instant) { if (app.animateCam && app.animateCam.cancel) app.animateCam.cancel(); finish(); }
    else { if (p.fov) { cam.fov = p.fov; cam.updateProjectionMatrix(); } app.animateCam(pos, tgt, 900); await sleep(980); finish(); }
  } else {
    const look = [-Math.sin(p.yaw) * Math.cos(p.pitch), Math.cos(p.yaw) * Math.cos(p.pitch), Math.sin(p.pitch)];
    if (app.mode !== p.mode) await cam.setMode(p.mode, { position: p.position, look });
    if (p.mode === 'walk' && app.walk && app.walk.teleport) app.walk.teleport(p.position[0], p.position[1], { yaw: p.yaw, pitch: p.pitch });
    if (p.mode === 'fly' && app.fly && app.fly.setPose) { try { app.fly.setPose({ position: p.position, yaw: p.yaw, pitch: p.pitch }); } catch { /* the entry pose stands */ } }
    app.requestRender();
  }
  return r;
}
async function retake(id) {
  const r = await need(id);
  await restoreView(id, { time: false, instant: true }); await sleep(30);
  const n = await take({ ...(r.opts || {}), pair: id, name: r.name + ' · ' + t('now'), source: 'retake', silent: false });
  await update(id, { pair: n.id });
  await compare(id, n.id); return n;
}

// ---------------------------------------------------------------- the editor
let editor = null;
async function openEditor(idOrRec, o = {}) {
  const r = typeof idOrRec === 'string' ? await need(idOrRec) : idOrRec;
  const [bl, A] = await Promise.all([dbGet('blobs', r.id), import('./annotate.js')]);
  if (!bl) throw new Error(t('The picture itself is missing.'));
  if (editor) closeEditor();
  css();
  try { if (document.pointerLockElement) document.exitPointerLock(); } catch { /* none */ }
  const bmp = await createImageBitmap(bl.blob);
  editor = A.openEditor({
    image: bmp, name: r.name, ann: r.ann, id: r.id,
    caption: () => captionOf(r), captionDefault: !!r.captionOnExport,
    measure: (a, b) => measureBetween(r, bmp, a, b),
    hasView: !!(r.meta && r.meta.pose), rename: n => rename(r.id, n),
    save: async (ann, flat) => { const th = await thumbOf(flat); await update(r.id, { ann }, { thumb: th }); },
    download: (blob, name) => download(blob, name), copy: blob => copyBlob(blob),
    toView: () => restoreView(r.id),
    onClose: () => { editor = null; app.photos.editing = false; app.photos.modal = null; app.emit('photo', { editor: 'closed', id: r.id }); app.requestRender(); },
  });
  app.photos.editing = true;   // the keys: app.photos.modal runs before the walker's and the hotbar's (photos-boot.js)
 app.photos.modal = e => editor && editor.key(e);
  app.photos.editor = editor; app.emit('photo', { editor: 'opened', id: r.id });
  return editor;
}
function closeEditor() { if (editor) editor.close(); }
async function annotate(x) {
  if (typeof x === 'string') return openEditor(x);
  const rec = await importImage(x); return openEditor(rec.id);
}
async function addShapes(id, shapes) {
  const r = await need(id), A = await import('./annotate.js'), bl = await dbGet('blobs', id), bmp = await createImageBitmap(bl.blob);
  const ann = A.addObjects(r.ann, shapes, bmp.width);
  const flat = A.renderFlat(bmp, ann, { caption: null, notes: false }); const th = await thumbOf(flat);
  await update(id, { ann }, { thumb: th }); return ann.objects.length;
}
async function importImage(src) {
  let bmp, blob;
  if (src instanceof Blob) { blob = src; bmp = await createImageBitmap(src); }
  else { bmp = await createImageBitmap(src); const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0); blob = await toBlob(c); }
  if (blob.type !== 'image/png') { const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0); blob = await toBlob(c); }
  const c2 = document.createElement('canvas'); c2.width = bmp.width; c2.height = bmp.height; c2.getContext('2d').drawImage(bmp, 0, 0);
  const th = await thumbOf(c2), id = uid();
  const rec = { id, name: src.name ? String(src.name).replace(/\.[a-z0-9]+$/i, '') : t('Photo {n}', { n: nextSeq() }), taken: Date.now(), width: bmp.width, height: bmp.height, bytes: blob.size, thumbBytes: th.blob.size, meta: { sim: null, real: new Date().toISOString(), imported: true }, ann: null, pair: null, source: 'import', opts: null, captionOnExport: false, v: 1 };
  await ensureIndex(); await dbPut('blobs', { id, blob }); await dbPut('thumbs', { id, blob: th.blob, w: th.w, h: th.h }); await dbPut('photos', rec); index.unshift(rec); emit('taken', id); if (galleryOpen) drawGallery();
  return rec;
}
// the real distance between two points of a picture, from the camera it was taken with and the house as it is now (the model does not move; a door that was open then may differ)
function measureBetween(r, bmp, a, b) {
  const m = r.meta; if (!m || !m.proj || !m.pose || m.proj.aspect == null) return '';
  const cam = new THREE.PerspectiveCamera(m.proj.fov, m.proj.aspect, 0.05, 500); cam.position.set(...m.pose.position); cam.quaternion.set(...m.pose.quaternion); cam.up.set(0, 0, 1); cam.updateMatrixWorld(true);
  const rc = new THREE.Raycaster(), hit = p => {
    const fx = m.proj.crop.x + (p[0] / bmp.width) * m.proj.crop.w, fy = m.proj.crop.y + (p[1] / bmp.height) * m.proj.crop.h;
    rc.setFromCamera(new THREE.Vector2(fx * 2 - 1, 1 - fy * 2), cam); const h = S.cast(rc.ray.origin.clone(), rc.ray.direction.clone(), 300); return h ? h.point : null;
  };
  const pa = hit(a), pb = hit(b); if (!pa || !pb) return '';
  return fmt.len(pa.distanceTo(pb));
}

// ---------------------------------------------------------------- exporting
function download(blob, name) {
  const u = URL.createObjectURL(blob), a = mk('a'); a.href = u; a.download = name; a.style.display = 'none'; document.body.appendChild(a); a.click(); setTimeout(() => { a.remove(); URL.revokeObjectURL(u); }, 1500);
}
const fileName = (r, suffix = '') => (String(r.name || 'photo').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim() || 'photo') + suffix + '.png';
async function exportPhoto(id, o = {}) {
  const r = await need(id), bl = await dbGet('blobs', id); if (!bl) throw new Error(t('The picture itself is missing.'));
  const annotated = o.annotated !== false, cap = o.caption != null ? !!o.caption : !!r.captionOnExport;
  let blob = bl.blob;
  const hasAnn = annotated && r.ann && ((r.ann.objects && r.ann.objects.length) || r.ann.crop);
  if (hasAnn || cap) {
    const A = await import('./annotate.js'), bmp = await createImageBitmap(bl.blob);
    blob = await toBlob(A.renderFlat(bmp, annotated ? r.ann : null, { caption: cap ? captionOf(r) : null, notes: o.notes !== false }));
  }
  if (o.download) download(blob, fileName(r, hasAnn ? ' (annotated)' : ''));
  return blob;
}
async function copyBlob(blob) {
  try { if (navigator.clipboard && window.ClipboardItem) { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); app.notify && app.notify(t('Copied to the clipboard.')); return true; } } catch { /* not allowed here */ }
  download(blob, 'photo.png'); app.notify && app.notify(t('The clipboard could not take the picture: downloaded instead.')); return false;
}
// a store-only ZIP (no compression: a PNG does not compress): local headers, data, central directory
const CRC = (() => { const tb = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; tb[n] = c >>> 0; } return tb; })();
const crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
export function zip(files) {   // files: [{name, data: Uint8Array}] -> Blob
  const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
  const d = new Date(), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)), dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate());
  for (const f of files) {
    const nm = enc.encode(f.name), crc = crc32(f.data), h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true); h.setUint16(10, dt, true); h.setUint16(12, dd, true);
    h.setUint32(14, crc, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
    parts.push(h.buffer, nm, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, dt, true); c.setUint16(14, dd, true);
    c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    cen.push(c.buffer, nm); off += 30 + nm.length + f.data.length;
  }
  const csz = cen.reduce((a, b) => a + (b.byteLength ?? b.length), 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csz, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cen, e.buffer], { type: 'application/zip' });
}
async function exportAll(ids) {
  const l = ids ? (await ensureIndex()).filter(r => ids.includes(r.id)) : await ensureIndex(), files = [], used = new Set();
  for (const r of l) {
    const blob = await exportPhoto(r.id, { annotated: true }); let nm = fileName(r), n = 1; while (used.has(nm)) nm = fileName(r, ' ' + (++n)); used.add(nm);
    files.push({ name: nm, data: new Uint8Array(await blob.arrayBuffer()) });
    files.push({ name: nm.replace(/\.png$/, '.json'), data: new TextEncoder().encode(JSON.stringify({ name: r.name, taken: r.taken, width: r.width, height: r.height, caption: captionOf(r), meta: r.meta, annotations: r.ann }, null, 1)) });
  }
  const z = zip(files); download(z, 'fzk-haus-photos.zip'); return z;
}

// ---------------------------------------------------------------- the menu of the camera button
let menuEl = null, menuOff = null;
function closeMenu() { if (menuEl) { menuEl.remove(); menuEl = null; } if (menuOff) { menuOff(); menuOff = null; } const b = document.querySelector('#photoBtn .pb-more'); if (b) b.setAttribute('aria-expanded', 'false'); }
async function menu(anchor) {
  css(); if (menuEl) { closeMenu(); return; }
  const quad = app.viewport && app.viewport.getLayout && app.viewport.getLayout() === 'quad', n = (await ensureIndex()).length;
  menuEl = mk('div', 'ph-card ph-menu'); menuEl.setAttribute('role', 'menu'); menuEl.setAttribute('aria-label', t('Camera'));
  const sel = (k, opts) => `<select data-k="${k}">${opts.map(([v, l]) => `<option value="${v}"${String(OPTS[k]) === String(v) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  menuEl.innerHTML = `<div class="ph-row"><button type="button" class="ph-btn pri" data-a="take">${svg(IC.cam)} ${t('Take a picture')} <small>P</small></button></div>
    <div class="ph-row"><button type="button" class="ph-btn" data-a="draw">${svg(IC.pen)} ${t('Draw on the view')}</button><button type="button" class="ph-btn" data-a="gallery">${svg(IC.grid)} ${t('Photos')} (${n})</button></div><hr>
    <label>${t('Size')}${sel('size', [[1, t('As shown')], [2, '2×']])}</label>
    <label>${t('Framing')}${sel('ratio', [['asis', t('As shown')], ['4:3', '4:3'], ['16:9', '16:9'], ['1:1', '1:1']])}</label>
    ${quad ? `<label>${t('Four views')}${sel('quad', [['pane', t('The pane under the pointer')], ['all', t('All four')]])}</label>` : ''}
    <label>${t('Room names')}<input type="checkbox" data-k="labels"${OPTS.labels ? ' checked' : ''}></label>
    <label>${t('Include the held instrument')}<input type="checkbox" data-k="instrument"${OPTS.instrument ? ' checked' : ''}></label>
    <label>${t('Caption strip on export')}<input type="checkbox" data-k="caption"${OPTS.caption ? ' checked' : ''}></label>
    <div class="ph-hint">${t('Pictures stay in this browser. Nothing is uploaded.')}</div>`;
  document.body.appendChild(menuEl);
  const r = anchor.getBoundingClientRect(), w = menuEl.offsetWidth, h = menuEl.offsetHeight;
  menuEl.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.right - w)) + 'px'; menuEl.style.top = Math.max(8, r.top - h - 8) + 'px';
  anchor.setAttribute('aria-expanded', 'true');
  menuEl.addEventListener('change', e => { const k = e.target.dataset.k; if (!k) return; OPTS[k] = e.target.type === 'checkbox' ? e.target.checked : (k === 'size' ? +e.target.value : e.target.value); saveOpts(); });
  menuEl.addEventListener('click', e => {
    const a = e.target.closest && e.target.closest('[data-a]'); if (!a) return; closeMenu();
    if (a.dataset.a === 'take') take({ source: 'menu' }).catch(err => app.notify && app.notify(String(err.message || err)));
    else if (a.dataset.a === 'draw') draw().catch(err => app.notify && app.notify(String(err.message || err))); else gallery(true);
  });
  menuEl.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); anchor.focus(); } });
  const away = e => { if (menuEl && !menuEl.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
  setTimeout(() => addEventListener('pointerdown', away, true), 0); menuOff = () => removeEventListener('pointerdown', away, true);
  const first = menuEl.querySelector('button'); if (first) first.focus();
}

// ---------------------------------------------------------------- the gallery
let galleryOpen = false, galEl = null; const sel = new Set(); let undoT = 0;
const when = r => new Date(r.taken).toLocaleString(app.i18n.locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
async function gallery(on) {
  css(); if (on == null) on = !galleryOpen;
  if (!on) { if (galEl) { galEl.remove(); galEl = null; } galleryOpen = false; for (const u of urls.values()) URL.revokeObjectURL(u); urls.clear(); sel.clear(); return false; }
  if (galleryOpen) { drawGallery(); return true; }
  galleryOpen = true; await ensureIndex();
  galEl = mk('section', 'ph-card'); galEl.id = 'photoGallery'; galEl.setAttribute('aria-label', t('Photos'));
  galEl.innerHTML = `<div class="ph-h"><b></b><button type="button" class="ph-btn ic" data-a="close" aria-label="${t('Close')}" title="${t('Close')}">${svg(IC.x)}</button></div>
    <div class="ph-bar"></div><div class="ph-note">${t('Pictures stay in this browser. Nothing is uploaded.')}</div><div class="ph-warn" hidden></div><div class="ph-grid"></div><div class="ph-undo" hidden></div>`;
  document.body.appendChild(galEl);
  galEl.addEventListener('click', onGalleryClick); galEl.addEventListener('change', e => { const ck = e.target.closest && e.target.closest('.ph-ck'); if (ck) { const id = ck.closest('.ph-item').dataset.id; if (ck.checked) sel.add(id); else sel.delete(id); drawGallery(true); } });
  galEl.addEventListener('keydown', e => { if (e.key === 'Escape' && !(e.target.matches && e.target.matches('input'))) { e.stopPropagation(); gallery(false); } });
  galEl.addEventListener('dragover', e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  galEl.addEventListener('drop', async e => { const fs = [...(e.dataTransfer ? e.dataTransfer.files : [])].filter(f => /^image\//.test(f.type)); if (!fs.length) return; e.preventDefault(); for (const f of fs) await importImage(f); });
  // drag by the header
  const h = galEl.querySelector('.ph-h'); let drag = null;
  h.addEventListener('pointerdown', e => { if (e.target.closest('button') || innerWidth <= 640) return; const r = galEl.getBoundingClientRect(); drag = { dx: e.clientX - r.left, dy: e.clientY - r.top }; h.setPointerCapture(e.pointerId); h.style.cursor = 'grabbing'; });
  h.addEventListener('pointermove', e => { if (!drag) return; galEl.style.left = Math.max(0, Math.min(innerWidth - 80, e.clientX - drag.dx)) + 'px'; galEl.style.top = Math.max(0, Math.min(innerHeight - 40, e.clientY - drag.dy)) + 'px'; galEl.style.right = 'auto'; });
  h.addEventListener('pointerup', () => { drag = null; h.style.cursor = ''; });
  await drawGallery(); const f = galEl.querySelector('.ph-th'); if (f) f.focus(); else galEl.querySelector('[data-a=close]').focus();
  return true;
}
function showUndo(n) {
  const u = galEl && galEl.querySelector('.ph-undo'); if (!u) return; u.hidden = false;
  u.innerHTML = `<span>${t(n === 1 ? 'Deleted 1 picture' : 'Deleted {n} pictures', { n })}</span><button type="button" class="ph-btn" data-a="undo">${t('Undo')}</button>`;
  clearTimeout(undoT); undoT = setTimeout(() => { if (u) u.hidden = true; }, 12000);
}
async function drawGallery(light) {
  if (!galEl) return;
  const l = await ensureIndex(), st = await stats(), grid = galEl.querySelector('.ph-grid'), bar = galEl.querySelector('.ph-bar');
  galEl.querySelector('.ph-h b').textContent = t('Photos') + ' · ' + l.length;
  const n = sel.size, one = n === 1;
  bar.innerHTML = `<button type="button" class="ph-btn pri" data-a="take">${svg(IC.cam)} ${t('Take a picture')}</button><button type="button" class="ph-btn" data-a="draw">${svg(IC.pen)} ${t('Draw on the view')}</button>
    <button type="button" class="ph-btn" data-a="all"${l.length ? '' : ' disabled'}>${n === l.length && n ? t('Select none') : t('Select all')}</button>
    <button type="button" class="ph-btn" data-a="dl"${n ? '' : ' disabled'} title="${t('Download the selected pictures as separate files')}">${svg(IC.down)} ${n ? '(' + n + ')' : ''}</button>
    <button type="button" class="ph-btn" data-a="cmp"${n === 2 ? '' : ' disabled'} title="${t('Compare two pictures with a slider')}">${svg(IC.split)} ${t('Compare')}</button>
    <button type="button" class="ph-btn" data-a="zip"${l.length ? '' : ' disabled'} title="${t('All the pictures in one ZIP file')}">${svg(IC.zip)} ZIP</button>
    <button type="button" class="ph-btn" data-a="del"${n ? '' : ' disabled'} title="${t('Delete the selected pictures')}">${svg(IC.trash)}</button>`;
  void one;
  const warn = galEl.querySelector('.ph-warn'); warn.hidden = !(st.over || st.memoryOnly);
  warn.innerHTML = (st.memoryOnly ? `<span>${t('This browser does not let the page keep pictures: they stay until the page is closed.')}</span>` : '')
    + (st.over ? `<span>${t('{n} pictures, {mb} MB: over the limit of {max} pictures or {maxmb} MB.', { n: st.count, mb: (st.bytes / 1048576).toFixed(0), max: MAX_COUNT, maxmb: MAX_BYTES / 1048576 })}</span><button type="button" class="ph-btn" data-a="oldest">${t('Delete the oldest 10')}</button>` : '');
  if (light) { for (const it of grid.children) it.classList.toggle('sel', sel.has(it.dataset.id)); return; }
  for (const id of [...sel]) if (!l.some(r => r.id === id)) sel.delete(id);
  grid.innerHTML = l.length ? '' : `<div class="ph-empty" style="grid-column:1/-1">${t('No pictures yet.')} ${t('P takes one, Shift+P draws on the view.')}</div>`;
  for (const r of l) {
    const it = mk('div', 'ph-item' + (sel.has(r.id) ? ' sel' : '')); it.dataset.id = r.id;
    const sub = [when(r), r.meta && r.meta.roomName].filter(Boolean).join(' · ');
    it.innerHTML = `<input type="checkbox" class="ph-ck" aria-label="${t('Select')} ${esc(r.name)}"${sel.has(r.id) ? ' checked' : ''}><button type="button" class="ph-th" data-a="open" aria-label="${t('Open')} ${esc(r.name)}"><img alt="" loading="lazy"></button>
      <div class="ph-m"><button type="button" class="ph-n" data-a="rename" title="${t('Rename')}">${esc(r.name)}</button><span class="ph-s" title="${esc(captionOf(r))}">${esc(sub)}${r.ann && r.ann.objects && r.ann.objects.length ? ' · ✎' : ''}</span></div>
      <div class="ph-a"><button type="button" class="ph-btn" data-a="view" title="${t('Go back to this view')}" aria-label="${t('Go back to this view')}"${r.meta && r.meta.pose ? '' : ' disabled'}>${svg(IC.view)}</button>
        <button type="button" class="ph-btn" data-a="retake" title="${t('Retake this view now')}" aria-label="${t('Retake this view now')}"${r.meta && r.meta.pose ? '' : ' disabled'}>${svg(IC.again)}</button>
        <button type="button" class="ph-btn" data-a="one-dl" title="${t('Download')}" aria-label="${t('Download')}">${svg(IC.down)}</button><button type="button" class="ph-btn" data-a="one-cp" title="${t('Copy to the clipboard')}" aria-label="${t('Copy to the clipboard')}">${svg(IC.copy)}</button>
        <button type="button" class="ph-btn" data-a="one-del" title="${t('Delete')}" aria-label="${t('Delete')}">${svg(IC.trash)}</button></div>`;
    grid.appendChild(it);
    thumbUrl(r.id).then(u => { const im = it.querySelector('img'); if (im && u) im.src = u; });
  }
}
async function onGalleryClick(e) {
  const a = e.target.closest && e.target.closest('[data-a]'); if (!a) return; const act = a.dataset.a, item = a.closest('.ph-item'), id = item && item.dataset.id;
  const fail = err => app.notify && app.notify(String(err && err.message || err));
  try {
    if (act === 'close') return gallery(false);
    if (act === 'take') return void take({ source: 'gallery' }).catch(fail);
    if (act === 'draw') return void draw().catch(fail);
    if (act === 'undo') { await undoRemove(); const u = galEl.querySelector('.ph-undo'); if (u) u.hidden = true; return; }
    if (act === 'all') { const l = await ensureIndex(); if (sel.size === l.length) sel.clear(); else l.forEach(r => sel.add(r.id)); return drawGallery(); }
    if (act === 'dl') { for (const i of sel) { const r = await find(i); if (r) await exportPhoto(i, { download: true }); await sleep(120); } return; }
    if (act === 'zip') return void exportAll().catch(fail);
    if (act === 'del') return void remove([...sel]);
    if (act === 'oldest') return void remove((await ensureIndex()).slice(-10).map(r => r.id));
    if (act === 'cmp') { const [x, y] = [...sel]; return compare(x, y); }
    if (act === 'open') return void openEditor(id).catch(fail);
    if (act === 'view') return void restoreView(id).catch(fail);
    if (act === 'retake') return void retake(id).catch(fail);
    if (act === 'one-dl') return void exportPhoto(id, { download: true });
    if (act === 'one-cp') return void exportPhoto(id).then(copyBlob);
    if (act === 'one-del') return void remove([id]);
    if (act === 'rename') {
      const r = await find(id), inp = mk('input'); inp.type = 'text'; inp.value = r.name; inp.className = 'ph-n'; inp.setAttribute('aria-label', t('Rename')); inp.style.cssText = 'border:1px solid var(--accent);border-radius:4px;padding:1px 4px;width:100%;box-sizing:border-box;cursor:text';
      a.replaceWith(inp); inp.focus(); inp.select();
      const done = ok => { if (inp._done) return; inp._done = true; if (ok && inp.value.trim()) rename(id, inp.value); else drawGallery(); };
      inp.addEventListener('keydown', ev => { ev.stopPropagation(); if (ev.key === 'Enter') done(true); else if (ev.key === 'Escape') done(false); }); inp.addEventListener('blur', () => done(true));
    }
  } catch (err) { fail(err); }
}

// ---------------------------------------------------------------- compare two pictures with a slider
let cmpEl = null;
async function compare(idA, idB) {
  css(); const [a, b] = [await need(idA), await need(idB)]; if (cmpEl) cmpEl.remove();
  const [ua, ub] = [await thumbBig(idA), await thumbBig(idB)];
  cmpEl = mk('div', 'ph-cmp'); cmpEl.setAttribute('role', 'dialog'); cmpEl.setAttribute('aria-modal', 'true'); cmpEl.setAttribute('aria-label', t('Compare'));
  cmpEl.innerHTML = `<div class="ph-ct"><b>${esc(a.name)}  ⇄  ${esc(b.name)}</b><button type="button" class="ph-btn" data-a="close">${svg(IC.x)} ${t('Close')}</button></div>
    <div class="ph-cs"><img class="b" alt="${esc(b.name)}" src="${ub}"><img class="a" alt="${esc(a.name)}" src="${ua}"><span class="ph-lab" style="left:8px">${esc(a.name)} · ${esc(simText(a.meta && a.meta.sim) || when(a))}</span><span class="ph-lab" style="right:8px">${esc(b.name)} · ${esc(simText(b.meta && b.meta.sim) || when(b))}</span>
    <div class="ph-hd"><i>⇆</i></div><input type="range" min="0" max="100" value="50" aria-label="${t('Position of the divider')}"></div>`;
  document.body.appendChild(cmpEl);
  const cs = cmpEl.querySelector('.ph-cs'), ia = cmpEl.querySelector('img.a'), hd = cmpEl.querySelector('.ph-hd'), rg = cmpEl.querySelector('input');
  const set = v => { v = Math.max(0, Math.min(100, v)); ia.style.clipPath = `inset(0 ${100 - v}% 0 0)`; hd.style.left = v + '%'; rg.value = v; cmpEl.dataset.pos = Math.round(v); };
  set(50); rg.addEventListener('input', () => set(+rg.value));
  let down = false; const at = e => { const r = cs.getBoundingClientRect(); set(((e.clientX - r.left) / r.width) * 100); };
  cs.addEventListener('pointerdown', e => { if (e.target === rg) return; down = true; cs.setPointerCapture(e.pointerId); at(e); }); cs.addEventListener('pointermove', e => { if (down) at(e); }); cs.addEventListener('pointerup', () => { down = false; });
  const close = () => { if (!cmpEl) return; cmpEl.remove(); cmpEl = null; app.photos.modal = null; };
  cmpEl.querySelector('[data-a=close]').addEventListener('click', close);
  app.photos.modal = e => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); set(+rg.value + (e.key === 'ArrowLeft' ? -5 : 5)); } };
  cmpEl.querySelector('[data-a=close]').focus();
  return cmpEl;
}
async function thumbBig(id) {   // the picture itself (with its drawing) at a size the screen can show
  const bl = await dbGet('blobs', id), r = await find(id);
  if (r && r.ann && r.ann.objects && r.ann.objects.length) return URL.createObjectURL(await exportPhoto(id, { annotated: true, caption: false, notes: false }));
  return URL.createObjectURL(bl.blob);
}

// ---------------------------------------------------------------- start
export function initPhotos() {
  const P = app.photos;
  if (!P || !P.stub) return P;
  css();
  Object.assign(P, {
    stub: false, take, draw, list, get, remove, removeAll, open: openEditor, gallery, menu, restoreView, retake, export: exportPhoto, annotate, addShapes, compare, stats, importImage, exportAll, options,
    caption: async id => captionOf(await need(id)), rename, undoRemove, copy: async id => copyBlob(await exportPhoto(id)), zip, closeMenu, editorOpen: () => !!editor, galleryOpen: () => galleryOpen,
    storageInfo: () => ({ db: DB_NAME, memoryOnly, degraded }),
  });
  // a picture pasted or dropped on the page while the gallery or the editor is open becomes a photo
  addEventListener('paste', async e => {
    if (!galleryOpen && !editor) return; const f = [...(e.clipboardData ? e.clipboardData.files : [])].find(x => /^image\//.test(x.type)); if (!f) return;
    e.preventDefault(); const r = await importImage(f); if (editor) await openEditor(r.id);
  });
  return P;
}
