// Controls for the rendering side's API: structure colours, ground cutaway, section cuts (Services panel, and the
// pop-over in the viewport). Every control feature-detects its API when it is drawn and shows as not available when
// the API is absent; nothing here throws.
import { app } from './app.js';
import { $, esc, has } from './shared.js';
import { icon } from './icons.js';
import { t, lang, has as hasT } from './i18n.js';
import { dn } from './queries.js';

const MODES = [['material', t('Material')], ['role', t('Role')], ['load-bearing', t('Load bearing')], ['from-ifc', t('IFC or designed')]];
const CUTS = [['none', t('As it is')], ['trench', t('Trench')], ['hidden', t('Hidden')]];
const NA = t('not available yet');
// the legend of the structure colours: a few fixed texts, else a role id
const legendName = l => (lang !== 'en' && has('structure.names.legend') ? app.structure.names.legend(l) : hasT(l) ? t(l) : dn('roles', l, l));

export const sectionState = () => (has('section.get') ? app.section.get() : null);

function seg(gid, label, items, cur, onPick, can) {
  return `<div class="row"><span>${label}</span></div><div class="seg" role="group" data-g="${gid}" aria-label="${esc(label)}" style="display:flex;flex-wrap:wrap">${items.map(([v, t]) => `<button class="segb" type="button" data-v="${v}" aria-pressed="${v === cur}" ${can ? '' : `aria-disabled="true" title="${NA}"`}>${esc(t)}</button>`).join('')}</div>`;
}
export function drawServicesView() {
  const box = $('svcViewBody'); if (!box) return;
  const canMode = has('structure.setColourMode'), canCut = has('ground.setCutaway'), canSec = has('section.set');
  const mode = canMode ? app.structure.getColourMode() : null, cut = has('ground.getCutaway') ? app.ground.getCutaway() : null, sec = sectionState();
  let leg = ''; if (canMode) { try { const l = app.structure.legend(); if (l) leg = `<div class="ins-chips" style="margin:6px 0">${l.items.slice(0, 24).map(i => `<span class="chip"><i style="background:${esc(i.color)}"></i>${esc(legendName(i.label))}</span>`).join('')}</div>`; } catch { /* none */ } }
  let st = ''; if (has('structure.state')) { try { const s = app.structure.state(); st = `<div class="kv" style="margin-top:8px"><b>${esc(t('Removed:'))}</b> ${s.removed.length} · <b>${esc(t('lost their support:'))}</b> ${s.unsupported.length} <button class="btn sm" type="button" data-restore style="margin-left:6px" ${s.removed.length ? '' : 'disabled'}>${esc(t('Restore all'))}</button></div>`; } catch { /* none */ } }
  // the blurred surroundings only make sense in the four-view layout
  let quad = false; try { quad = has('viewport.getLayout') && app.viewport.getLayout() === 'quad'; } catch { /* single */ }
  const canBd = has('viewport.setBackdrop'); let bdOn = false; try { bdOn = canBd && has('viewport.getBackdrop') && !!app.viewport.getBackdrop(); } catch { /* off */ }
  const bd = quad ? `<label class="opt" style="margin-top:8px"><input type="checkbox" data-bd ${bdOn ? 'checked' : ''} ${canBd ? '' : `disabled title="${NA}"`}><span>${esc(t('Blurred surroundings'))}</span></label><p class="note" style="margin:0">${esc(t('Sky, ground and trees drawn blurred behind the plan and the elevations.'))}</p>` : '';
  box.innerHTML = `${seg('structure', t('Structure colours'), MODES, mode, null, canMode)}${leg}
    ${seg('ground', t('Ground'), CUTS, cut, null, canCut)}
    <div class="row" style="margin-top:8px"><span>${esc(t('Section cuts'))}</span><span>${['x', 'y', 'z'].map(a => `<label class="opt" style="display:inline-flex;margin-left:8px"><input type="checkbox" data-sec="${a}" ${sec && sec[a] && sec[a].enabled ? 'checked' : ''} ${canSec ? '' : `disabled title="${NA}"`}>${a.toUpperCase()}</label>`).join('')}</span></div>
    <button class="btn sm" type="button" data-secpop ${canSec ? '' : `aria-disabled="true" title="${NA}"`}>${esc(t('Section settings…'))}</button>${st}${bd}
    ${canMode || canCut || canSec ? '' : `<p class="note">${esc(t('The structure layer, the ground cutaway and the section cuts are not available yet.'))}</p>`}`;
}
export function openSectionPop() {
  const pop = $('sectionPop'); pop.hidden = false;
  const draw = () => {
    const s = sectionState() || {}, hb = app.houseBox;
    pop.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><h3>${esc(t('Section cuts'))}</h3><button class="ibtn" type="button" id="secX" aria-label="${esc(t('Close'))}">${icon('close')}</button></div>` + ['x', 'y', 'z'].map(a => {
      const v = s[a] || {}, lo = Math.floor((hb ? hb.min[a] : -2) - 1), hi = Math.ceil((hb ? hb.max[a] : 14) + 1);
      return `<div class="vrow"><div class="vh"><label class="opt"><input type="checkbox" data-a="${a}" data-f="enabled" ${v.enabled ? 'checked' : ''}>${esc(t('Section {a}', { a: a.toUpperCase() }))}</label><label class="opt"><input type="checkbox" data-a="${a}" data-f="flip" ${v.flip ? 'checked' : ''}>${esc(t('Flip'))}</label></div><input type="range" data-a="${a}" data-f="position" min="${lo}" max="${hi}" step="0.05" value="${v.position ?? (lo + hi) / 2}" aria-label="${esc(t('Position of section {a}', { a: a.toUpperCase() }))}"></div>`;
    }).join('') + `<label class="opt"><input type="checkbox" data-apply ${s.applyTo3D ? 'checked' : ''}>${esc(t('Apply to the 3D view'))}</label><p class="note">${esc(t('The plan obeys the Z cut, the front elevation Y, the side elevation X.'))}</p>`;
    $('secX').onclick = () => { pop.hidden = true; };
  };
  draw();
  pop.oninput = pop.onchange = e => {
    const el = e.target;
    try { if (el.dataset.apply !== undefined) app.section.setApplyTo3D(el.checked); else if (el.dataset.a) { const f = el.dataset.f; app.section.set(el.dataset.a, { [f]: f === 'position' ? +el.value : el.checked }); } } catch (err) { app.notify(String(err.message || err)); }
  };
  pop.onkeydown = e => { if (e.key === 'Escape') { pop.hidden = true; } };
  const f = pop.querySelector('input'); if (f) f.focus();
}
export function initViewportUi() {
  const box = $('svcViewBody');
  box.addEventListener('click', e => {
    const b = e.target.closest('.segb'); if (b && b.getAttribute('aria-disabled') !== 'true') {
      const grp = b.parentElement.dataset.g; try { if (grp === 'ground') app.ground.setCutaway(b.dataset.v); else app.structure.setColourMode(b.dataset.v); } catch (err) { app.notify(String(err.message || err)); } drawServicesView(); return;
    }
    if (e.target.closest('[data-secpop]') && has('section.set')) openSectionPop();
    if (e.target.closest('[data-restore]')) { try { app.structure.restore(); } catch (err) { app.notify(String(err.message || err)); } drawServicesView(); }
  });
  box.addEventListener('change', e => {
    if (e.target.dataset.bd !== undefined) { try { app.viewport.setBackdrop(e.target.checked); } catch (err) { app.notify(String(err.message || err)); } return; }
    const a = e.target.dataset.sec; if (!a) return; try { app.section.set(a, { enabled: e.target.checked }); } catch (err) { app.notify(String(err.message || err)); }
  });
  // in the four-view layout the 3D hint and the colour legend would sit on top of the plan and the elevations: the page marks the layout for its CSS
  const mark = () => { try { document.body.dataset.layout = has('viewport.getLayout') ? app.viewport.getLayout() : 'single'; } catch { document.body.dataset.layout = 'single'; } };
  app.on('layout', mark); app.on('ready', mark); mark();
  for (const ev of ['ready', 'cutaway', 'structure', 'structurecolour', 'section', 'layout', 'reset', 'interactive', 'backdrop']) app.on(ev, drawServicesView);
  drawServicesView();
}
