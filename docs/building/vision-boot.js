// The vision modes before they are used (the small part that is there from the start): the stand-in for app.vision, the commands and the key, the chip in the top bar and the items of
// the View menu. Nothing here imports vision.js; the first use does (app.vision.load()). See vision.js for what the modes are and README.md "Vision modes" for the interface.
//   B   cycle Normal, Thermal, Noise, Air, and Wind and Structure while their results exist (also in first person and in flight); a mode is also a command each (vision.thermal ...), a View menu entry and the chip in the top bar.
import { app } from './app.js';
import { t } from './i18n.js';
import { defineCommands } from './commands.js';
import { icon } from './icons.js';
import { lateModes } from './vision-sources.js';

const KEY = 'reteBuilding.vision.v1';
const prefs = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
let loadP = null;
const load = () => loadP || (loadP = (async () => {
  const [V, M, R, X, UI] = await Promise.all([import('./vision.js'), import('./vision-modes.js'), import('./vision-results.js'), import('./vision-extras.js'), import('./vision-ui.js')]);
  V.initVision(); M.registerBuiltinModes(); R.registerResultModes(); X.initExtras(); UI.initVisionUi();
  return app.vision;
})().catch(e => { loadP = null; throw e; }));

const CSS = `
#visionFab{position:absolute;right:14px;bottom:196px;z-index:8;width:36px;height:34px;display:none;place-items:center;border:1px solid var(--line);border-radius:12px;background:var(--overlay);backdrop-filter:blur(6px);color:var(--ink);cursor:pointer;padding:0}
#visionFab[aria-pressed="true"]{border-color:#7fe3ff;color:#7fe3ff}
#visionFab svg{width:18px;height:18px}
@media (max-width:1100px){#visionFab{display:grid}}
@media (max-width:640px){#visionFab{bottom:184px;width:42px;height:40px}}
body.walking #visionFab,body.flying #visionFab{display:none}
`;
const BUILTIN = () => [['normal', t('Normal')], ['thermal', t('Thermal')], ['noise', t('Noise')], ['air', t('Air (CO₂)')], ...lateModes().map(m => [m.id, m.label])];
const stubModes = () => BUILTIN().map(([id, label]) => { const late = lateModes().find(m => m.id === id), ok = !late || late.ready(); return ok ? { id, label, available: true } : { id, label, available: false, why: late.why() }; });
const modeLabel = id => { const m = (app.vision.modes() || []).find(x => x.id === id); return m ? m.label : id; };

export function initVisionBoot() {
  if (app.vision) return app.vision;
  const fxNow = () => ({ scan: prefs().fx ? prefs().fx.scan !== false : true });
  // the stand-in: reading it is free, using it loads vision.js and the real methods take its place
  app.vision = {
    stub: true, load, render: () => false, active: () => false, mode: () => 'normal', modes: stubModes, fx: fxNow,
    setFx: o => { const f = { ...fxNow(), ...o }; try { localStorage.setItem(KEY, JSON.stringify({ ...prefs(), fx: f })); } catch { /* private window */ } app.emit('vision', { type: 'fx', mode: 'normal' }); return f; },
    storeys: () => [], storey: () => 'all', explode: () => 0, state: () => ({ mode: 'normal', storey: 'all', explode: 0, exploded: 0, fade: 0 }),
    ...Object.fromEntries(['setMode', 'cycle', 'setStorey', 'setExplode', 'legend', 'values', 'probeAt', 'lockRange', 'info'].map(n => [n, async (...a) => { const v = await load(); return v[n](...a); }])),
  };
  const sync = () => {
    const c = document.getElementById('visionChip'); if (!c) return; const on = app.vision.active();
    const f = document.getElementById('visionFab'); if (f) f.setAttribute('aria-pressed', String(on));
    c.setAttribute('aria-pressed', String(on)); c.querySelector('span').textContent = on ? modeLabel(app.vision.mode()) : t('Vision');
  };
  const chip = () => {
    const q = document.getElementById('qChip'); if (!q || document.getElementById('visionChip')) return !!q;
    const b = document.createElement('button'); b.type = 'button'; b.id = 'visionChip'; b.className = 'qchip'; b.setAttribute('aria-haspopup', 'menu'); b.setAttribute('aria-pressed', 'false'); b.title = t('Vision modes (B)'); b.setAttribute('aria-label', t('Vision modes'));
    b.innerHTML = `${icon('eye')}<span>${t('Vision')}</span>`; b.style.cssText = 'display:inline-flex;align-items:center;gap:5px';
    b.addEventListener('click', async () => { const { showMenu } = await import('./menus.js'); showMenu(b, visionMenuItems(), { label: t('Vision') }); });
    q.parentElement.insertBefore(b, q); sync(); return true;
  };
  const stage = document.getElementById('stage');
  if (stage && !document.getElementById('visionFab')) {   // where the chip does not fit (narrow windows, phones): one button on the view that goes to the next mode
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const b = document.createElement('button'); b.type = 'button'; b.id = 'visionFab'; b.setAttribute('aria-pressed', 'false'); b.title = t('Vision modes (B)'); b.setAttribute('aria-label', t('Vision: next mode'));
    b.innerHTML = icon('eye'); b.addEventListener('click', e => { e.stopPropagation(); app.vision.cycle(1).catch(note); }); b.addEventListener('pointerdown', e => e.stopPropagation()); stage.appendChild(b);
  }
  if (!chip()) app.on('ready', chip);
  app.on('vision', sync); app.on('ready', sync);

  const note = e => { app.notify && app.notify(String(e && e.message || e)); return false; };
  const run = id => () => app.vision.setMode(id).catch(note);
  defineCommands([
    { id: 'vision.cycle', title: 'Vision: next mode', group: 'View', keys: 'B', inWalk: true, run: () => app.vision.cycle(1).catch(note) },
    ...BUILTIN().map(([id]) => ({ id: 'vision.' + id, title: { normal: 'Vision: normal', thermal: 'Vision: thermal', noise: 'Vision: noise', air: 'Vision: air (CO2)', wind: 'Vision: wind', structure: 'Vision: structure' }[id], group: 'View', run: run(id) })),
    { id: 'vision.explode', title: 'Vision: pull the storeys apart', group: 'View', enabled: () => (app.vision.active() ? false : t('turn a vision mode on first')), run: () => app.vision.setExplode(app.vision.explode() > 0 ? 0 : 0.55) },
    { id: 'vision.scan', title: 'Vision: scanlines and vignette', group: 'View', run: () => app.vision.setFx({ scan: !app.vision.fx().scan }) },
  ]);
  // a mode registered later (wind, structure ...) gets its command too
  app.on('vision', e => { if (e && e.type === 'registered' && e.id && !['thermal', 'noise', 'air', 'wind', 'structure'].includes(e.id)) { const lab = modeLabel(e.id); defineCommands([{ id: 'vision.' + e.id, title: 'Vision: ' + lab, group: 'View', run: run(e.id) }]); } });
  return app.vision;
}

// the entries of the View menu and the chip's menu
export function visionMenuItems() {
  const V = app.vision, rad = (label, get, set, extra = {}) => ({ label, radio: get, run: set, keepOpen: true, ...extra });
  const items = [{ heading: t('Vision') }];
  for (const m of V.modes()) items.push(rad(m.label, () => V.mode() === m.id, () => V.setMode(m.id).catch(e => app.notify && app.notify(String(e.message || e))), { keys: m.id === 'normal' ? 'B' : undefined, disabled: () => (m.available === false ? m.why || t('not available') : false) }));
  items.push({ heading: t('Layers in a vision mode') });
  items.push(rad(t('All storeys'), () => V.storey() === 'all', () => V.setStorey('all')));
  for (const s of V.storeys().slice().reverse()) items.push(rad(s.label, () => V.storey() === s.index, () => V.setStorey(s.index)));
  items.push({ label: t('Pull the storeys apart'), check: () => V.explode() > 0, run: () => V.setExplode(V.explode() > 0 ? 0 : 0.55), keepOpen: true });
  items.push({ label: t('Scanlines and vignette'), check: () => V.fx().scan, run: () => V.setFx({ scan: !V.fx().scan }), keepOpen: true });
  return items;
}
