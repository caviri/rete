// The HUD of the vision modes, over the 3D view while a mode is on: the mode switch with its honesty tag (SIMULATED or ESTIMATED), the storey layers (all, or one storey on its own) and the
// explode toggle, the legend with units and range (a lock for the range, the palette of the thermal mode), a probe under the pointer (what is there and its value), the marks of
// sources, and an optional scanline and vignette layer (CSS only; off under prefers-reduced-motion and in Settings). Built on the first use. It draws text with t() only.
// Pins (the marks) follow the picture because vision.js calls onFrame after every frame it draws; the labels are redrawn when the values change, never on a timer.
import * as THREE from 'three';
import { app } from './app.js';
import { t, fmtNum } from './i18n.js';
import { esc, isNarrow } from './shared.js';
import * as VI from './vision.js';

const CSS = `
body.vision #hud, body.vision #legend{display:none}
#visionHud{position:absolute;inset:0;z-index:8;pointer-events:none;font:600 var(--fs-sm,12px) system-ui,sans-serif;color:#dff3ff;--vh:#7fe3ff;--vh2:rgba(8,16,26,.86)}
#visionHud[hidden]{display:none}
#visionHud .vh-fx{position:absolute;inset:0;pointer-events:none}
#visionHud .vh-scan{background:repeating-linear-gradient(to bottom,rgba(0,0,0,.16) 0,rgba(0,0,0,.16) 1px,transparent 1px,transparent 3px);mix-blend-mode:multiply;opacity:.55}
#visionHud .vh-vig{background:radial-gradient(ellipse at center,transparent 55%,rgba(0,0,0,.5) 100%)}
#visionHud.noscan .vh-scan,#visionHud.noscan .vh-vig{display:none}
@media (prefers-reduced-motion:reduce){#visionHud .vh-scan,#visionHud .vh-vig{display:none}}
#visionHud .vh-bar{position:absolute;left:50%;top:10px;transform:translateX(-50%);display:flex;align-items:center;gap:8px;max-width:calc(100% - 20px);pointer-events:auto}
#visionHud .vh-modes{display:flex;background:var(--vh2);border:1px solid var(--vh);border-radius:8px;overflow:hidden}
#visionHud .vh-modes button{background:transparent;border:0;color:#bfe9f7;padding:5px 11px;font:inherit;cursor:pointer;white-space:nowrap}
#visionHud .vh-modes button+button{border-left:1px solid rgba(127,227,255,.3)}
#visionHud .vh-modes button[aria-pressed="true"]{background:rgba(127,227,255,.2);color:#fff;box-shadow:inset 0 -2px 0 var(--vh)}
#visionHud .vh-modes button:disabled{opacity:.4;cursor:not-allowed}
#visionHud button:focus-visible{outline:2px solid #fff;outline-offset:-2px}
#visionHud .vh-tag{background:var(--vh2);border:1px solid #ffb02e;color:#ffd27a;border-radius:6px;padding:4px 8px;font-size:11px;letter-spacing:.06em;white-space:nowrap}
#visionHud .vh-side{position:absolute;left:14px;top:62px;display:flex;flex-direction:column;gap:6px;pointer-events:auto}
#visionHud .vh-side .vh-cap{font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:#8fc7da}
#visionHud .vh-chips{display:flex;flex-direction:column;background:var(--vh2);border:1px solid var(--vh);border-radius:8px;overflow:hidden}
#visionHud .vh-chips button,#visionHud .vh-btn{background:transparent;border:0;color:#bfe9f7;padding:5px 12px;font:inherit;cursor:pointer;text-align:left;white-space:nowrap}
#visionHud .vh-chips button+button{border-top:1px solid rgba(127,227,255,.25)}
#visionHud .vh-chips button[aria-pressed="true"],#visionHud .vh-btn[aria-pressed="true"]{background:rgba(127,227,255,.2);color:#fff}
#visionHud .vh-btn{background:var(--vh2);border:1px solid var(--vh);border-radius:8px}
#visionHud .vh-legend{position:absolute;right:14px;top:62px;bottom:236px;min-height:170px;max-height:320px;display:flex;flex-direction:column;gap:6px;background:var(--vh2);border:1px solid rgba(127,227,255,.5);border-radius:8px;padding:8px 10px;pointer-events:auto;min-width:92px}
#visionHud .vh-lt{font-size:11px;font-weight:700;letter-spacing:.04em;color:#fff}
#visionHud .vh-lr{font-size:10.5px;font-weight:600;color:#cdeefa;white-space:nowrap}
#visionHud .vh-lb{flex:1;display:flex;gap:7px;min-height:90px}
#visionHud .vh-lb canvas{width:14px;height:100%;border:1px solid rgba(255,255,255,.7);border-radius:3px}
#visionHud .vh-ticks{position:relative;flex:1;min-width:46px;font-size:11px;font-weight:600;text-shadow:0 0 3px #000}
#visionHud .vh-ticks span{position:absolute;left:0;transform:translateY(50%);white-space:nowrap}
#visionHud .vh-ticks span.band{font-weight:700}
#visionHud .vh-nd{display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:600;color:#9fd0e0;white-space:nowrap}
#visionHud .vh-nd i{width:14px;height:10px;border:1px solid rgba(255,255,255,.7);border-radius:2px;flex:none}
#visionHud .vh-lf{display:flex;gap:4px;flex-wrap:wrap;font-size:10.5px;color:#9fd0e0}
#visionHud .vh-lf button{background:transparent;border:1px solid rgba(127,227,255,.4);border-radius:5px;color:#cdeefa;font:inherit;padding:1px 6px;cursor:pointer}
#visionHud .vh-lf button[aria-pressed="true"]{background:rgba(127,227,255,.22);color:#fff}
#visionHud .vh-note{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);max-width:min(620px,calc(100% - 330px));background:var(--vh2);border-radius:6px;padding:3px 10px;font-size:11px;font-weight:500;color:#cfe9f2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:auto}
#visionHud .vh-probe{position:absolute;pointer-events:none;background:rgba(4,10,18,.93);border:1px solid var(--vh);border-radius:7px;padding:5px 9px;font-size:12px;max-width:300px;z-index:3}
#visionHud .vh-probe b{display:block;font-size:14px;color:#fff}
#visionHud .vh-probe i{font-style:normal;color:#9fd0e0;font-weight:500;display:block}
#visionHud .vh-probe.pinned{border-color:#ffb02e}
#visionHud .vh-pin{position:absolute;left:0;top:0;pointer-events:none;display:flex;align-items:center;gap:6px;white-space:nowrap;will-change:transform}
#visionHud .vh-pin i{width:10px;height:10px;border-radius:50%;background:#fff;box-shadow:0 0 0 2px var(--pc,#7fe3ff),0 0 10px 2px var(--pc,#7fe3ff);flex:none}
#visionHud .vh-pin span{background:rgba(4,10,18,.82);border:1px solid var(--pc,#7fe3ff);border-radius:5px;padding:1px 6px;font-size:10.5px;font-weight:600;max-width:240px;overflow:hidden;text-overflow:ellipsis}
@media (max-width:640px){
  #visionHud .vh-bar{top:6px;gap:5px} #visionHud .vh-modes button{padding:7px 8px;font-size:11px} #visionHud .vh-tag{display:none}
  #visionHud .vh-side{top:54px;left:8px;flex-direction:row;align-items:flex-end} #visionHud .vh-chips{flex-direction:row} #visionHud .vh-chips button+button{border-top:0;border-left:1px solid rgba(127,227,255,.25)} #visionHud .vh-chips button,#visionHud .vh-btn{padding:8px 9px}
  #visionHud .vh-legend{right:8px;top:100px;bottom:auto;height:192px;min-width:78px} #visionHud .vh-note{left:8px;right:8px;transform:none;max-width:none;bottom:8px}
}`;
const nf = (v, d = 0) => fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d });
const TAGS = { simulated: () => t('SIMULATED'), estimated: () => t('ESTIMATED'), typical: () => t('TYPICAL VALUES') };

export function initVisionUi() {
  if (document.getElementById('visionHud')) return null;
  const stage = document.getElementById('stage'); if (!stage) return null;
  const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
  const el = document.createElement('div'); el.id = 'visionHud'; el.hidden = true; el.setAttribute('role', 'group'); el.setAttribute('aria-label', t('Vision'));
  el.innerHTML = `<div class="vh-fx vh-scan" aria-hidden="true"></div><div class="vh-fx vh-vig" aria-hidden="true"></div>
    <div class="vh-bar"><div class="vh-modes" role="group" aria-label="${esc(t('Vision mode'))}"></div><span class="vh-tag" role="status"></span></div>
    <div class="vh-side"><div><div class="vh-cap">${esc(t('Layers'))}</div><div class="vh-chips" role="group" aria-label="${esc(t('Storeys'))}"></div></div><button type="button" class="vh-btn" data-explode aria-pressed="false">${esc(t('Explode'))}</button></div>
    <div class="vh-legend" role="group" aria-label="${esc(t('Legend'))}"><div class="vh-lt"></div><div class="vh-lr"></div><div class="vh-lb"><canvas width="1" height="64" aria-hidden="true"></canvas><div class="vh-ticks"></div></div><div class="vh-nd"><i></i><span></span></div><div class="vh-lf"></div></div>
    <div class="vh-note" title=""></div><div class="vh-probe" hidden role="status"></div><div class="vh-pins"></div>`;
  stage.appendChild(el);
  const $ = s => el.querySelector(s), modesBox = $('.vh-modes'), chips = $('.vh-chips'), tag = $('.vh-tag'), probe = $('.vh-probe'), pinsBox = $('.vh-pins'), note = $('.vh-note'), lg = $('.vh-legend');
  const U = { pins: new Map(), pinned: null, last: 0, pending: 0 };

  // ---- the controls
  function drawModes() {
    const cur = VI.mode();
    modesBox.innerHTML = VI.modeList().map(m => `<button type="button" data-mode="${esc(m.id)}" aria-pressed="${m.id === cur}" ${m.available ? '' : `disabled title="${esc(m.why || '')}" aria-description="${esc(m.why || '')}"`}>${esc(m.label)}</button>`).join('');
  }
  modesBox.addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b && !b.disabled) VI.setMode(b.dataset.mode).catch(er => app.notify && app.notify(String(er.message || er))); });
  function drawChips() {
    const L = VI.storeys(), cur = VI.state().storey;
    chips.innerHTML = `<button type="button" data-st="all" aria-pressed="${cur === 'all'}">${esc(t('All'))}</button>` + L.slice().reverse().map(s => `<button type="button" data-st="${s.index}" aria-pressed="${cur === s.index}">${esc(s.label)}</button>`).join('');
    $('[data-explode]').setAttribute('aria-pressed', String(VI.state().explode > 0));
  }
  chips.addEventListener('click', e => { const b = e.target.closest('[data-st]'); if (b) VI.setStorey(b.dataset.st === 'all' ? 'all' : +b.dataset.st); });
  $('[data-explode]').addEventListener('click', () => VI.setExplode(VI.state().explode > 0 ? 0 : 0.55));
  // ---- the legend
  function drawLegend() {
    const L = VI.legend(); if (!L) return;
    $('.vh-lt').textContent = (L.title || L.label) + ' · ' + L.unit;
    const nd = $('.vh-nd'); nd.querySelector('i').style.background = `rgb(${L.noDataColour.join(',')})`; nd.querySelector('span').textContent = L.noData; nd.title = L.noData;
    const tx = L.ticks, fmt = VI.def(L.mode).format, ends = v => (fmt ? fmt(v, true) : String(v));
    $('.vh-lr').textContent = tx.length ? t('{lo} to {hi} {unit}', { lo: ends(L.range[0]), hi: ends(L.range[1]), unit: L.unit }) : '';
    const cv = lg.querySelector('canvas'), g = cv.getContext('2d'); cv.height = 64;
    L.ramp.forEach((c, i) => { g.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`; g.fillRect(0, 63 - i, 1, 1); });
    const span = Math.max(1e-6, L.range[1] - L.range[0]), tk = $('.vh-ticks');
    tk.innerHTML = L.ticks.map(x => `<span style="bottom:${((x.value - L.range[0]) / span * 100).toFixed(1)}%">${esc(x.text)}</span>`).join('') + (L.bands || []).map(b => { const mid = Math.min(L.range[1], (b.from + Math.min(b.to, L.range[1] * 1.0)) / 2); return `<span class="band" style="bottom:${(Math.max(0, Math.min(1, (mid - L.range[0]) / span)) * 100).toFixed(1)}%;left:30px;color:${esc(b.color)}">${esc(b.text)}</span>`; }).join('');
    const pal = L.mode === 'thermal' && L.palette ? `<button type="button" data-pal title="${esc(t('Palette'))}">${esc(L.palette)}</button>` : '';
    const pre = L.preset ? `<button type="button" data-preset aria-pressed="${L.atPreset}" title="${esc(t('A fixed range, the same on every day'))}">${esc(t('{lo} to {hi}', { lo: ends(L.preset[0]), hi: ends(L.preset[1]) }))}</button>` : '';
    $('.vh-lf').innerHTML = `<button type="button" data-lock aria-pressed="${L.locked && !L.atPreset}" title="${esc(t('Lock the range'))}">${esc(L.locked && !L.atPreset ? t('range locked') : L.auto ? t('range auto') : t('range fixed'))}</button>${pre}${pal}`;
    const nt = L.note || ''; note.textContent = (TAGS[L.tag] ? TAGS[L.tag]() + ' · ' : '') + nt; note.title = nt;
    tag.textContent = TAGS[L.tag] ? TAGS[L.tag]() : '';
  }
  lg.addEventListener('click', e => {
    if (e.target.closest('[data-lock]')) VI.lockRange(VI.legend().locked && !VI.legend().atPreset ? false : true);
    else if (e.target.closest('[data-preset]')) { const L = VI.legend(); VI.lockRange(!L.atPreset, L.preset); }
    else if (e.target.closest('[data-pal]')) { const d = VI.def(VI.mode()); if (d && d.cyclePalette) d.cyclePalette(); VI.dirty(); }
  });
  // ---- the marks of sources
  const rd = () => { const def = VI.def(VI.mode()); return def ? [...(def.emitters ? def.emitters() : []), ...(def.pins ? def.pins() : [])] : []; };
  function drawPins() {
    const items = rd(), seen = new Set();
    for (const it of items) {
      if (!it.pos) continue; seen.add(it.id);
      let p = U.pins.get(it.id);
      if (!p) { const d = document.createElement('div'); d.className = 'vh-pin'; d.innerHTML = '<i></i><span></span>'; pinsBox.appendChild(d); p = { d, label: d.querySelector('span') }; U.pins.set(it.id, p); }
      p.it = it; p.label.textContent = it.text; p.d.title = it.text;
      const c = it.kind === 'person' ? '#ffd27a' : it.kind === 'device' ? '#ff9a52' : '#7fe3ff'; p.d.style.setProperty('--pc', c);
    }
    for (const [id, p] of [...U.pins]) if (!seen.has(id)) { p.d.remove(); U.pins.delete(id); }
    place(app.camera);
  }
  const v3 = new THREE.Vector3();
  function place() {
    if (!U.pins.size) return;
    const cam = app.camera, cv = app.renderer.domElement, rc = cv.getBoundingClientRect(), sr = stage.getBoundingClientRect(), offs = VI.state().exploded * 3.4 * (app.mode === 'orbit' ? 1 : 0), L = VI.storeys(), gi = Math.max(0, L.findIndex(s => s.id === 'ground'));
    for (const p of U.pins.values()) {
      const pos = p.it.pos, k = (() => { let s = 0; for (let i = 1; i < L.length; i++) if (pos[2] >= L[i].floorZ - 0.4) s = i; return s; })();
      v3.set(pos[0], pos[1], pos[2] + (k - gi) * offs).project(cam);
      const x = (v3.x * 0.5 + 0.5) * rc.width + rc.left - sr.left, y = (-v3.y * 0.5 + 0.5) * rc.height + rc.top - sr.top, vis = v3.z < 1 && v3.z > -1 && (VI.state().storey === 'all' || VI.state().storey === k);
      p.d.style.display = vis ? '' : 'none'; if (vis) p.d.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) translate(-5px,-5px)`;
    }
  }
  VI.onFrame(place);
  // ---- the probe
  function showProbe(r, x, y, pinned) {
    if (!r || r.outside) { probe.hidden = true; return; }
    const def = VI.def(VI.mode());
    probe.innerHTML = `<b>${esc(r.value == null ? (def && def.noData ? def.noData() : t('not modelled')) : r.text)}</b><i>${esc(r.what || '')}${r.room ? ' · ' + esc(r.room) : ''}</i>${r.tag ? `<i>${esc(TAGS[r.tag] ? TAGS[r.tag]() : '')}</i>` : ''}`;
    probe.className = 'vh-probe' + (pinned ? ' pinned' : ''); probe.hidden = false; void def;
    const sr = stage.getBoundingClientRect(); let px = x - sr.left + 14, py = y - sr.top + 14; px = Math.min(px, sr.width - 310); py = Math.min(py, sr.height - 90); probe.style.left = Math.max(4, px) + 'px'; probe.style.top = Math.max(4, py) + 'px';
  }
  const cvs = app.renderer.domElement;
  const over = e => { const r = e.target; return r === cvs; };
  function probeNow(e, pin) { try { const r = VI.probeAt(e.clientX, e.clientY); U.lastR = r; showProbe(r, e.clientX, e.clientY, pin); return r; } catch (er) { console.warn('[vision] probe', er); return null; } }
  cvs.addEventListener('pointermove', e => {
    if (!VI.active() || U.pinned || e.buttons || e.pointerType === 'touch' || app.mode !== 'orbit' && !app.mouseFree) return;
    const now = performance.now(); if (now - U.last < 90) { clearTimeout(U.pending); U.pending = setTimeout(() => { if (VI.active() && !U.pinned) probeNow(e, false); }, 90); return; }
    U.last = now; probeNow(e, false);
  });
  cvs.addEventListener('pointerleave', () => { if (!U.pinned) probe.hidden = true; });
  let down = null;
  cvs.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; });
  cvs.addEventListener('pointerup', e => {
    if (!VI.active() || !down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5 || e.button !== 0 || e.shiftKey) return; down = null;
    if (U.pinned) { U.pinned = null; probe.hidden = true; return; }
    const r = probeNow(e, true); if (r && !r.outside) U.pinned = [e.clientX, e.clientY];
  });
  addEventListener('keydown', e => { if (e.key === 'Escape' && U.pinned) { U.pinned = null; probe.hidden = true; } });

  // ---- everything the HUD shows follows the model's events
  function sync() {
    const on = VI.active();
    const show = (on || VI.state().fade > 0) && VI.layoutOk(); el.hidden = !show; document.body.classList.toggle('vision', on && VI.layoutOk()); el.classList.toggle('noscan', !VI.fx().scan);
    if (!on) { probe.hidden = true; U.pinned = null; }
    drawModes(); drawChips(); if (on) { drawLegend(); drawPins(); }
  }
  app.on('vision', e => {
    if (!e) return;
    if (e.type === 'availability') { drawModes(); return; }
    if (e.type === 'values' || e.type === 'range') { if (VI.active()) { drawLegend(); drawPins(); } return; }
    if (e.type === 'fx') { el.classList.toggle('noscan', !VI.fx().scan); return; }
    sync();
  });
  app.on('layout', sync);
  app.on('units', () => { if (VI.active()) { drawLegend(); drawPins(); } });
  sync();
  const ui = { el, sync, drawLegend, probeNow: (x, y) => probeNow({ clientX: x, clientY: y }, false), pins: () => [...U.pins.values()].map(p => ({ id: p.it.id, text: p.it.text, visible: p.d.style.display !== 'none' })), pinnedAt: () => U.pinned };
  app.visionUi = ui; void isNarrow; void nf; void over; return ui;
}
