// State variables in the panels: what a room, a surface or a device can be (from the definitions in the data),
// the current value and its named level, and controls generated from the definition: an enumerated variable gets
// buttons, a numeric one a slider over its range with the level bands drawn on the track.
// Values come from app.statevars (getValue/setValue) when the rendering side provides it, else from the data file's
// initial values. Without app.statevars the sliders are shown but disabled.
import { app } from './app.js';
import { esc, fmt, has, ui, saveUi } from './shared.js';
import { t, lang } from './i18n.js';
import { nameOf, dn, varName, levelName, valueName, unitName, stateName, fx, nf } from './queries.js';

// who sets a variable: the data's own word, shown in the language of the page
const SETBY = { simulation: t('simulation'), sensor: t('sensor'), person: t('person'), data: t('data'), weather: t('weather') };
const setByName = x => SETBY[x] || x;
const enumName = (d, v) => { const o = (d.values || []).find(x => x.value === v); return o && lang !== 'en' ? valueName(o) : stateName(v); };

// the definitions: app.statevars.variables() (same shape: kind is variableKind there) or the data file
export const defsAll = () => {
  const api = app.statevars; if (api && typeof api.variables === 'function') { try { return api.variables().map(v => ({ ...v, variableKind: v.variableKind || v.kind })); } catch { /* fall back */ } }
  return (app.systems && app.systems.stateVariables) || [];
};
const svApi = () => (app.statevars && typeof app.statevars.setValue === 'function' ? app.statevars : null);

// which definitions apply to a thing: kind is 'room' | 'surface' | 'device' | 'opening' | 'structure'
export function applicable(kind, thing = {}) {
  return defsAll().filter(d => {
    const a = d.appliesTo || {}; if (a.kind !== kind) return false;
    if (kind === 'surface') return !a.surfaceKinds || a.surfaceKinds.includes(thing.kind);
    if (kind === 'device') return !a.nodeTypes || a.nodeTypes.includes(thing.type);
    if (kind === 'opening') return a.openingKind === thing.kind && (!a.operation || a.operation === thing.operation) && !(d.id === 'state-window' && thing.operation === 'fixed');
    return true;
  });
}
export function valueOf(thingId, d, ctx = {}) {
  const api = app.statevars;
  if (api && typeof api.getValue === 'function') { try { const v = api.getValue(d.id, thingId); if (v !== undefined && v !== null) return v; } catch { /* the variable does not apply to this thing */ } }
  if (d.variableKind === 'enumerated') { const s = ctx.state != null ? ctx.state : app.getState && app.getState(thingId); return s != null ? s : d.default; }
  const sv = app.systems && app.systems.stateValues && app.systems.stateValues[thingId];
  if (sv && sv[d.id] !== undefined) return sv[d.id];
  return typeof d.default === 'number' ? d.default : null;
}
// the absolute [lo, hi) of every level of a numeric variable (offsets from a property of the same thing are resolved)
export function bands(d, thingId) {
  if (!d.levels || !d.levels.length) return [];
  let base = 0;
  if (d.relativeTo) { base = valueOf(thingId, defsAll().find(x => x.shortcut === 'setpointC' || x.id === 'room-setpoint') || { id: 'room-setpoint' }); if (typeof base !== 'number') base = 20; }
  return d.levels.map(l => ({ ...l, lo: Math.max(d.min, d.relativeTo ? base + l.min : l.min), hi: Math.min(d.max, d.relativeTo ? base + l.max : l.max) }));
}
export function levelOf(d, v, thingId) {
  if (typeof v !== 'number') return null;
  const api = app.statevars; if (api && typeof api.levelOf === 'function') { try { const l = api.levelOf(d.id, thingId, v); if (l) return l; } catch { /* use the bands */ } }
  const bs = bands(d, thingId);
  return bs.find((b, i) => v >= b.lo && (v < b.hi || (i === bs.length - 1 && v <= b.hi))) || null;
}
const readable = c => { const h = c.replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map(x => x + x).join('') : h, 16); const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)); return l > 150 ? '#0b1017' : '#fff'; };
export const levelChip = lv => lv ? `<span class="lvl" style="background:${esc(lv.color)};color:${readable(lv.color)}">${esc(levelName(lv))}</span>` : '';
const fmtVal = (d, v) => (typeof v === 'number' ? (d.unit === 'DEG_C' ? fmt.temp(v) : `${Number.isInteger(v) ? nf(v) : fx(v, d.step < 1 ? 1 : 0)} ${unitName(d)}`.trim()) : String(v));

// build the controls into `box`. items: [{d, id, ctx}]; id is the thing's id; ctx: {state, set(value), kind}
export function renderVars(box, items) {
  box.innerHTML = '';
  for (const { d, id, ctx = {} } of items) {
    const row = document.createElement('div'); row.className = 'vrow'; row.dataset.var = d.id;
    const v = valueOf(id, d, ctx);
    if (d.variableKind === 'enumerated') {
      row.innerHTML = `<div class="vh"><span>${esc(varName(d))}</span><b>${esc(enumName(d, v))}</b></div><div class="stbtns" role="group" aria-label="${esc(varName(d))}"></div>`;
      const g = row.querySelector('.stbtns');
      for (const o of d.values) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm' + (o.value === v ? ' on' : ''); b.textContent = valueName(o); b.setAttribute('aria-pressed', String(o.value === v)); b.onclick = () => ctx.set && ctx.set(o.value); if (!ctx.set) b.disabled = true; g.append(b); }
    } else {
      const lv = levelOf(d, v, id), bs = bands(d, id), span = d.max - d.min || 1, can = !!svApi();
      row.innerHTML = `<div class="vh"><span>${esc(varName(d))}</span><span><b data-v>${v == null ? '—' : esc(fmtVal(d, v))}</b> <span data-l>${levelChip(lv)}</span></span></div>
        <div class="vtrack"><div class="bands">${bs.map(b => `<i style="width:${100 * (b.hi - b.lo) / span}%;background:${esc(b.color)}" title="${esc(t('{label}: {lo} to {hi} {unit}', { label: levelName(b), lo: fx(b.lo, d.step < 1 ? 1 : 0), hi: fx(b.hi, d.step < 1 ? 1 : 0), unit: unitName(d) }))}"></i>`).join('') || `<i style="width:100%;background:var(--line2)"></i>`}</div>
        <input type="range" min="${d.min}" max="${d.max}" step="${d.step || 1}" value="${v == null ? d.min : v}" aria-label="${esc(varName(d))}" ${can ? '' : 'disabled'} ${can ? '' : `title="${esc(t('Setting values: not available yet'))}"`}></div>
        <div class="vlim"><span>${d.min}</span><span>${esc(unitName(d))}${d.setBy ? ' · ' + esc(t('set by {x}', { x: setByName(d.setBy) })) : ''}</span><span>${d.max}</span></div>`;
      const inp = row.querySelector('input');
      if (can) inp.oninput = () => { const nv = +inp.value; try { app.statevars.setValue(d.id, id, nv); } catch (e) { app.notify(String(e.message || e)); return; } row.querySelector('[data-v]').textContent = fmtVal(d, nv); row.querySelector('[data-l]').innerHTML = levelChip(levelOf(d, nv, id)); app.emit('statevar', { id, variable: d.id, value: nv }); };
    }
    box.append(row);
  }
}
// all definitions, grouped by what they apply to: the overview in the States panel
export function renderOverview(box) {
  const defs = defsAll(); if (!defs.length) { box.innerHTML = '<p class="note">' + esc(t('No state variables in the data.')) + '</p>'; return; }
  const groups = {}; defs.forEach(d => { (groups[d.appliesTo.kind] = groups[d.appliesTo.kind] || []).push(d); });
  const names = { room: t('Rooms'), surface: t('Surfaces'), device: t('Devices'), opening: t('Doors and windows'), structure: t('Structure') };
  box.innerHTML = Object.keys(groups).map(k => `<details class="sec" style="border:0"><summary style="padding-left:0">${names[k] || k} <span class="badge">${groups[k].length}</span></summary><div class="sec-b" style="padding-left:0;padding-right:0">${groups[k].map(d => `<div class="vrow"><div class="vh"><span>${esc(varName(d))}</span><span class="muted">${d.variableKind === 'numeric' ? esc(t('{min} to {max} {unit}', { min: d.min, max: d.max, unit: unitName(d) })) : esc(d.values.map(o => valueName(o)).join(' · '))}</span></div>${d.levels && d.levels.length ? `<div class="ins-chips">${d.levels.map(l => levelChip(l)).join('')}</div>` : ''}</div>`).join('')}</div></details>`).join('');
}
export const canSetValues = () => !!svApi();
export { has };

// ---------- the explorer in the States panel: pick a variable, see every thing it applies to with its value and level ----------
function thingsOf(d) {
  const k = d.appliesTo.kind, a = d.appliesTo, out = [];
  if (k === 'room') app.roomByGuid.forEach(r => out.push({ id: r.guid, label: dn('rooms', r.guid, r.label), kind: 'room' }));
  else if (k === 'surface') ((app.systems && app.systems.thermal && app.systems.thermal.surfaces) || []).filter(s => !a.surfaceKinds || a.surfaceKinds.includes(s.kind)).forEach(s => out.push({ id: s.id, label: `${s.id} · ${dn('surfaceKinds', s.kind, s.kind)}`, kind: 'surface', surf: s }));
  else if (k === 'device') (app.svc ? app.svc.nodes : []).filter(t => !a.nodeTypes || a.nodeTypes.includes(t.d.type)).forEach(t => out.push({ id: t.id, label: nameOf(t.d).split(',')[0], kind: 'device', type: t.d.type }));
  else if (k === 'opening') app.stateList().filter(s => s.kind === a.openingKind).forEach(s => out.push({ id: s.id, label: dn('houseElements', s.id, s.label), kind: 'opening' }));
  else if (k === 'structure') ((app.systems && app.systems.structure && app.systems.structure.elements) || []).forEach(e => out.push({ id: e.guid || e.id, label: nameOf(e, e.name || e.id), kind: 'structure' }));
  else if (k === 'site') out.push({ id: app.statevars.siteThing ? app.statevars.siteThing() : 'weather-site', label: t('Weather at the site'), kind: 'site' });   // the weather variables (weather.js)
  return out;
}
let lastVar = null, lastThing = null;   // the variable and the thing whose control is shown: a redraw (a value changed) puts it back
// the collapsible groups of the States panel (devices here, doors and windows below) share one small style
let groupCss = false;
export function injectGroupCss() {
  if (groupCss) return; groupCss = true;
  const st = document.createElement('style'); st.setAttribute('data-groups', '');
  st.textContent = '.dgrp{border-top:1px solid var(--line)}.dgrp .dgrp{border-top:0}.dgrp>summary{display:flex;align-items:center;gap:6px;cursor:pointer;padding:5px 0;list-style:none;flex-wrap:wrap;font-size:var(--fs-sm);color:var(--ink)}'
    + '.dgrp>summary::-webkit-details-marker{display:none}.dgrp>summary::before{content:"\\25B8";color:var(--dim);width:10px;flex:none}.dgrp[open]>summary::before{content:"\\25BE"}'
    + '.dgrp .dn{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dgrp .dsum{font-size:var(--fs-xs);color:var(--dim);flex-basis:100%;padding-left:16px;margin-top:-3px}'
    + '.dgrp .dgb{padding:0 0 4px 12px}.dgrp .dact{display:flex;gap:4px;margin:2px 0 4px;flex-wrap:wrap}.dgrp>summary:focus-visible{outline:2px solid var(--accent);outline-offset:1px}';
  document.head.appendChild(st);
}
// the variables of the States panel are grouped by variable (pick one, see its things) or by room (a room, its variables)
const GROUPS = [['variable', t('By variable')], ['room', t('By room')]];
function groupToggle(box) {
  const cur = ui.varGroup === 'room' ? 'room' : 'variable';
  return `<div class="seg" role="group" aria-label="${esc(t('Group the variables'))}" style="display:flex;margin-bottom:6px">${GROUPS.map(([v, n]) => `<button class="segb" type="button" data-vg="${v}" aria-pressed="${v === cur}">${esc(n)}</button>`).join('')}</div>`;
}
function bindToggle(box) { box.querySelectorAll('[data-vg]').forEach(b => { b.onclick = () => { ui.varGroup = b.dataset.vg; saveUi(); renderExplorer(box); }; }); }
const KIND_NAMES = () => ({ room: t('Rooms'), surface: t('Surfaces'), device: t('Devices'), opening: t('Doors and windows'), structure: t('Structure'), site: t('Weather') });
function renderByRoom(box, defs) {
  injectGroupCss();
  const rooms = [...app.roomByGuid.values()].sort((a, b) => dn('rooms', a.guid, a.label).localeCompare(dn('rooms', b.guid, b.label), lang));
  const mine = applicable('room'); const open = (ui.varOpen && typeof ui.varOpen === 'object') ? ui.varOpen : (ui.varOpen = {});
  box.innerHTML = groupToggle(box) + '<div id="varRooms"></div>' + (app.statevars && typeof app.statevars.setValue === 'function' ? '' : '<p class="note">' + esc(t('Setting numeric values: not available yet.')) + '</p>');
  bindToggle(box); const list = box.querySelector('#varRooms');
  if (!mine.length || !rooms.length) { list.innerHTML = '<p class="note">' + esc(t('Nothing in the model has this variable.')) + '</p>'; return; }
  for (const r of rooms) {
    const d = document.createElement('details'); d.className = 'dgrp'; d.dataset.room = r.guid; d.open = !!open['room|' + r.guid];
    d.innerHTML = `<summary><span class="dn">${esc(dn('rooms', r.guid, r.label))}</span><span class="badge">${mine.length}</span></summary><div class="dgb"></div>`;
    const body = d.querySelector('.dgb');
    const fill = () => {
      const items = mine.map(v => ({ d: v, id: r.guid, ctx: v.variableKind === 'enumerated' ? { set: x => { try { app.statevars.setValue(v.id, r.guid, x); } catch (e) { app.notify(String(e.message || e)); return; } fill(); } } : {} }));
      if (!(app.statevars && typeof app.statevars.setValue === 'function')) items.forEach(i => { delete i.ctx.set; });
      renderVars(body, items);
    };
    d.addEventListener('toggle', () => { open['room|' + r.guid] = d.open; saveUi(); if (d.open && !body.firstChild) fill(); });
    if (d.open) fill(); list.append(d);
  }
}
export function renderExplorer(box, keep) {
  const defs = defsAll(); if (!defs.length) { box.innerHTML = '<p class="note">' + esc(t('No state variables in the data.')) + '</p>'; return; }
  if (ui.varGroup === 'room' && app.roomByGuid && app.roomByGuid.size) { renderByRoom(box, defs); return; }
  const cur = defs.find(d => d.id === ((keep && keep.v) || lastVar)) || defs[0]; lastVar = cur.id;
  const api = app.statevars && typeof app.statevars.setValue === 'function';
  const kn = KIND_NAMES(), opt = d => `<option value="${esc(d.id)}" ${d.id === cur.id ? 'selected' : ''}>${d.variableKind === 'enumerated' ? esc(t('{name} (states)', { name: varName(d) })) : esc(varName(d)) + (d.unitLabel ? ' · ' + esc(unitName(d)) : '')}</option>`;
  const kinds = [...new Set(defs.map(d => d.appliesTo.kind))];
  box.innerHTML = `${groupToggle(box)}<select class="sel" id="varSel" style="width:100%" aria-label="${esc(t('State variable'))}">${kinds.map(k => `<optgroup label="${esc(kn[k] || k)}">${defs.filter(d => d.appliesTo.kind === k).map(opt).join('')}</optgroup>`).join('')}</select>
    <div class="vlim" style="margin-top:6px"><span>${cur.variableKind === 'numeric' ? esc(t('{min} to {max} {unit}', { min: cur.min, max: cur.max, unit: unitName(cur) })) : esc(cur.values.map(v => valueName(v)).join(' · '))}</span><span>${esc(t('set by {x}', { x: setByName(cur.setBy || 'data') }))}</span></div>
    ${cur.levels && cur.levels.length ? `<div class="ins-chips" style="margin:6px 0">${cur.levels.map(l => levelChip(l)).join('')}</div>` : ''}
    ${cur.variableKind === 'numeric' ? `<div class="bar" style="margin-top:6px"><button class="btn sm" type="button" id="varColour" ${app.statevars && app.statevars.colourBy && cur.levels && cur.levels.length ? '' : `aria-disabled="true" disabled title="${esc(t('Colouring by a variable: not available yet'))}"`}>${esc(t('Colour the 3D view by this'))}</button></div>` : ''}
    <ul class="svc-list" id="varThings" style="max-height:200px" aria-label="${esc(t('Things this variable applies to'))}"></ul><div id="varCtl"></div>${api ? '' : '<p class="note">' + esc(t('Setting numeric values: not available yet.')) + '</p>'}`;
  bindToggle(box);
  const list = box.querySelector('#varThings'), things = thingsOf(cur);
  things.slice(0, 80).forEach(t => {
    const v = valueOf(t.id, cur, { state: cur.variableKind === 'enumerated' ? (app.getState(t.id) || (app.svc && app.svc.thingFor(t.id) && app.svc.stateOf(app.svc.thingFor(t.id)))) : undefined });
    const lv = levelOf(cur, v, t.id), li = document.createElement('li'); li.tabIndex = 0; li.setAttribute('role', 'button'); li.dataset.id = t.id;
    li.innerHTML = `<span>${esc(t.label)}</span><span class="m">${v == null ? '—' : esc(typeof v === 'number' ? fmtVal(cur, v) : enumName(cur, v))} ${lv ? levelChip(lv) : ''}</span>`;
    li.onclick = () => {
      if (t.kind === 'surface') import('./inspector.js').then(m => m.inspectSurface(t.id)); else { try { app.select(t.id); } catch { /* not in 3D */ } }
      lastThing = { v: cur.id, id: t.id }; li._ctl();
    };
    li._ctl = () => {
      const c = box.querySelector('#varCtl'), ctx = {};
      if (cur.variableKind === 'enumerated') { ctx.set = s => { if (t.kind === 'structure') { s === 'removed' ? app.structure.remove(t.id) : app.structure.restore(t.id); } else app.setState(t.id, s); renderExplorer(box, { v: cur.id }); }; ctx.state = app.getState(t.id); }
      renderVars(c, [{ d: cur, id: t.id, ctx }]);
    };
    list.append(li);
  });
  if (lastThing && lastThing.v === cur.id) { const li = list.querySelector('li[data-id="' + lastThing.id + '"]'); if (li && li._ctl) li._ctl(); }
  if (things.length > 80) list.insertAdjacentHTML('beforeend', `<li class="muted">${esc(t('+ {n} more', { n: things.length - 80 }))}</li>`);
  if (!things.length) list.innerHTML = '<li class="muted">' + esc(t('Nothing in the model has this variable.')) + '</li>';
  box.querySelector('#varSel').onchange = e => renderExplorer(box, { v: e.target.value });
  const cb = box.querySelector('#varColour'); if (cb && !cb.disabled) cb.onclick = () => { try { const on = app.statevars.legend && app.statevars.legend() && app.statevars.legend().variable === cur.id; app.statevars.colourBy(on ? null : cur.id); cb.textContent = on ? t('Colour the 3D view by this') : t('Stop colouring'); } catch (e) { app.notify(String(e.message || e)); } };
}
