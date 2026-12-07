// The inspector: what is selected, as a property panel. A header (icon, name, type, state, the actions that matter), the location as a
// breadcrumb, THE PATH of a service thing or a structural element as a vertical stepper (pathview.js), then collapsible sections:
// state, properties, relations, readings, rules, source, facts. A house element, a room (zone data, surfaces, state variables), a device
// or run (from the services layer), a structural element and a surface each get their own. Links between things are clickable;
// "Show in graph" focuses the Graph tab; "Facts" lists the triples of the thing. Other modules add rows through registerInfo.
import * as THREE from 'three';
import { app } from './app.js';
import { esc, fmt, shortIri, shortTerm, has, ui, saveUi } from './shared.js';
import { icon } from './icons.js';
import { applicable, renderVars, levelChip, levelOf, valueOf, defsAll } from './statevars-ui.js';
import { t, lang, L, dl } from './i18n.js';
import { nameOf, dn, houseName, ifcName, stateName, fx, textName, nf, thingName, roomLabel, cap } from './queries.js';
import { pathStepper, pathTree, crumbs, kindIcon, iconKeyOf, injectPathCss } from './pathview.js';
import { actionsFor, stateMenuFor } from './thing-actions.js';

export { pathStepper, pathTree, crumbs } from './pathview.js';
const IRI_HOUSE = 'https://w3id.org/rete/cad/fzk-haus/';
export const iriOf = sel => {
  if (!sel) return null;
  if (sel.surface) return (app.systems && app.systems.base || IRI_HOUSE + 'sys/') + sel.surface.id;
  if (sel.pick) return (app.systems && app.systems.base || IRI_HOUSE + 'sys/') + sel.id;
  if (sel.n) return IRI_HOUSE + sel.n;
  return null;
};

// ---------- small helpers ----------
let curKind = 'thing';   // what the sections now drawn belong to: their open state is remembered per kind
const openMap = () => (ui.insOpen && typeof ui.insOpen === 'object' ? ui.insOpen : (ui.insOpen = {}));
const sec = (title, body, { count, def = true, cls = '' } = {}) => {
  if (!body) return '';
  const m = openMap(), k = curKind + '|' + title, o = k in m ? m[k] : def;
  return `<details class="sec ${cls}" data-t="${esc(title)}" data-k="${esc(k)}" ${o ? 'open' : ''}><summary>${esc(title)}${count != null ? ` <span class="badge">${count}</span>` : ''}</summary><div class="sec-b">${body}</div></details>`;
};
const lnk = (id, label, kind = 'g') => `<button type="button" class="lnk" data-go="${esc(id)}" data-kind="${kind}">${esc(label)}</button>`;
const code = (text, copy = true) => `<span class="mono"><code>${esc(text)}</code>${copy ? `<button type="button" class="ins-cp" data-copy="${esc(text)}" title="${esc(t('Copy id'))}" aria-label="${esc(t('Copy id'))}">${icon('copy')}</button>` : ''}</span>`;
// a number with its unit apart (the numbers line up in the grid), or text
const NUMU = /^(-?\d[\d.,]*)\s*([^\d\s].{0,9})?$/;
const row = (k, v, o = {}) => {
  if (v == null || v === '') return '';
  if (o.html) return `<dt>${esc(k)}</dt><dd class="t">${v}</dd>`;
  const s = String(v), m = o.unit !== undefined ? [0, s, o.unit] : NUMU.exec(s);
  return m ? `<dt>${esc(k)}</dt><dd class="n">${esc(m[1])}</dd><dd class="u">${esc(m[2] || '')}</dd>` : `<dt>${esc(k)}</dt><dd class="t">${esc(s)}</dd>`;
};
const props = (rows, head) => { const r = rows.filter(Boolean).join(''); return r ? `${head ? `<h4 class="pgh">${esc(head)}</h4>` : ''}<dl class="props">${r}</dl>` : ''; };
// a property list in groups: [group, rowHtml]; a heading only when there are several groups
const GROUP_ORDER = ['Electrical', 'Hydraulics', 'Geometry', 'Material', 'Thermal', 'General'];
const groups = items => {
  const by = new Map(); for (const [g, h] of items) if (h) (by.get(g) || by.set(g, []).get(g)).push(h);
  const names = GROUP_ORDER.filter(g => by.has(g)); return names.map(g => props(by.get(g), names.length > 1 ? t(g) : '')).join('');
};
const groupOf = k => (/^(rating|power|peak|volt|phase|dc$|cable|circuit|efficien|capacity|sensitiv|curve|poles|load|current|battery|inverter)/i.test(k) ? 'Electrical'
  : /^(dn$|flow|medium|slope|pressure|laying|sleeve|refrigerant|direction|vlan|ring|depth)/i.test(k) ? 'Hydraulics'
    : /(length|height|width|size|area|diameter|span|spacing|sag|tilt|azimuth|thickness|volume|tributary|^b$|^h$|^row$|^col$|^iy|^iz|penetrat)/i.test(k) ? 'Geometry'
      : /^(material|strength|ifcName)/i.test(k) ? 'Material' : /(uvalue|temp|setpoint|heat|thermal|cop$)/i.test(k) ? 'Thermal' : 'General');
const UNITS = [[/(^|[a-z])W$/, 'W'], [/KW$/, 'kW'], [/A$/, 'A'], [/Mm$/, 'mm'], [/M3h$/, 'm³/h'], [/M$/, 'm'], [/L$/, 'l'], [/Lmin$/, 'l/min'], [/C$/, '°C'], [/V$/, 'V'], [/mA$/, 'mA']];
const niceKey = k => k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
const guidName = v => { const n = app.nodeByGuid && app.nodeByGuid.get(v); if (n) return houseName(n); const r = app.systems && app.systems.rooms && app.systems.rooms.find(x => x.guid === v); return r ? nameOf(r, r.label) : v; };
// one property of the data: its label, its value in the page language and its unit from the key's ending
function propRow(k, v, d) {
  if (v == null || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v))) return '';
  if (Array.isArray(v)) v = v.join(', ');
  const label = t(niceKey(k));
  if (typeof v === 'boolean') return row(label, v ? t('yes') : t('no'));
  if (typeof v !== 'number') {
    if (k === 'operatedWith' && app.poolDrain && app.poolDrain.toolName) return row(label, app.poolDrain.toolName(String(v)));   // the tool that turns the valve: its name, not its id
    if (k === 'accessFrom' || k === 'wall') return row(label, guidName(String(v)));   // a pull box: the wall it sits in and the room its cover is in (2026-12-03), by name, not by guid
    const s = k === 'role' ? dn('roles', v, v) : k === 'opening' ? thingName(v, v) : k === 'openingLabel' ? thingName(d.props && d.props.opening, v) : k === 'ifcName' ? thingName(d.guid || d.id, v) : textName(String(v));
    return row(label, s);
  }
  const u = UNITS.find(([re]) => re.test(k));
  return row(label, lang === 'en' ? String(v) : nf(v), { unit: u ? u[1] : '' });
}
const constrName = id => { const th = app.systems && app.systems.thermal, c = th && [...(th.constructions || []), ...(th.glazings || [])].find(x => x.id === id); return c ? nameOf(c, id) : id; };
const structEls = () => (app.systems && app.systems.structure && app.systems.structure.elements) || [];
const labelOfKey = key => { const n = app.nodeByGuid.get(key); if (n) return houseName(n); const th = app.svc && app.svc.thingFor(key); if (th) return nameOf(th.d); const e = structEls().find(x => x.id === key); return e ? nameOf(e, e.name || e.id) : key; };
const kindName = k => (k === 'cable' ? t('cable') : k === 'pipe' ? t('pipe') : dn('nodeTypes', k, k));
const typeName = d => (d.type ? dl('nodeTypes', d.type, d.type) : kindName(d.kind));   // the data's own name, in English too ("Ceiling light", not light-ceiling)
const storeyName = i => { const s = app.graph && app.graph.storeys[i]; return s ? dn('storeys', i, s.l || String(i)) : null; };
const toneOf = v => (/^(on|open|ok|live|tilted)$/.test(v) ? 'ok' : 'off');
const chip = (text, tone = '') => `<span class="chip cs ${tone}">${esc(text)}</span>`;
const VERB = { open: 'Open', closed: 'Close', tilted: 'Tilt', vent: 'Ventilate', on: 'Turn on', off: 'Turn off', connected: 'Connect', disconnected: 'Disconnect', lit: 'Light the fire', out: 'Put out', standby: 'Standby', aligned: 'Align', misaligned: 'Knock out of line' };
const notify = m => { try { app.notify && app.notify(m); } catch { /* no status bar */ } };

// chips for related things, wrapped, with "+n more"
function relChips(items, cap = 8) {
  if (!items.length) return '';
  const one = (it, i) => `<button type="button" class="rel" ${it.attr}${i >= cap ? ' hidden data-extra' : ''} title="${esc(it.name + (it.sub ? ' · ' + it.sub : ''))}">${kindIcon(it.icon || 'generic')}<span>${esc(it.name)}</span>${it.sub ? `<em>${esc(it.sub)}</em>` : ''}</button>`;
  return `<div class="rels">${items.map(one).join('')}${items.length > cap ? `<button type="button" class="rel more" data-more-rel>${esc(t('+ {n} more', { n: items.length - cap }))}</button>` : ''}</div>`;
}
const relBlock = (title, items, cap) => (items.length ? `<div class="svc-h">${esc(title)} <span class="badge">${items.length}</span></div>${relChips(items, cap)}` : '');
const thingChip = id => { const x = app.svc && app.svc.thingFor(id); return { attr: `data-go="${esc(id)}"`, name: x ? nameOf(x.d) : labelOfKey(id), sub: x ? typeName(x.d) : '', icon: x ? iconKeyOf(x.d.type, x.d.kind) : 'generic' }; };

// ---------- state of a path ----------
const blockingOf = type => { if (app.svc && app.svc.GATING && !app.svc.GATING.has(type)) return []; const r = app.systems && app.systems.rules && app.systems.rules.find(x => x.kind === 'supply-propagation'); return (r && r.blockingStates && r.blockingStates[type]) || []; };
function stateChipOf(x) {   // {text, tone} of a service thing that has a state
  if (!x || !x.hasState) return null; const s = app.svc.stateOf(x); if (s == null) return null;
  return { text: stateName(s), tone: blockingOf(x.d.type).includes(s) ? 'warn' : toneOf(s) };
}
const whyOf = id => { const svc = app.svc, x = svc.thingFor(id); if (!x || x.live) return null; const w = svc.names && svc.names.why ? svc.names.why(id) : null; return { text: (w && (typeof w === 'string' ? w : w.text)) || (x.why && x.why.text) || '', by: (w && w.by) || (x.why && x.why.by) || null }; };

// ---------- the path of a service thing ----------
const svcDir = new Map(), structDir = new Map();
let hoverTimer = 0, hoverSet = null;
function hoverThing(id) {   // the thing under the pointer in a path lights up in the 3D view (the selection tint), when the layer offers it
  const svc = app.svc; if (!svc || !svc.tints || !svc.retint) return;
  cancelAnimationFrame(hoverTimer);
  hoverTimer = requestAnimationFrame(() => {
    try {
      const s = app.selectedInfo && app.selectedInfo(), keep = s && svc.has(s.id) ? [s.id] : [];
      const want = id && svc.has(id) ? [...keep, id] : keep;
      if (!id && !hoverSet) return; hoverSet = id ? want : null;
      svc.tints.select = new Set(want); svc.retint(); app.requestRender && app.requestRender();
    } catch { /* no tints */ }
  });
}
const goTo = (select, id) => { try { select(id); } catch { notify(t('Not a thing in the 3D model: {id}', { id })); } };
function runText(r) {
  const p = r.d.props || {}, parts = [];
  parts.push(p.cable ? String(p.cable).replace(/(\d)x(\d)/g, '$1×$2') : p.dn != null ? 'DN ' + p.dn : kindName(r.d.kind));
  if (p.material && !p.cable) parts.push(textName(String(p.material)));
  if (p.conduitSize) parts.push(p.spare ? t('spare conduit {size}', { size: p.conduitSize }) : t('conduit {size}', { size: p.conduitSize }));   // 2026-12-03: the conduit a data or antenna cable lies in
  if (p.lengthM != null) parts.push(fmt.len(p.lengthM));
  return parts.join(' · ');
}
function runBetween(a, b, th) {
  const svc = app.svc; if (th && th.kind === 'run' && ((th.d.from === a && th.d.to === b) || (th.d.from === b && th.d.to === a))) return th;
  return svc.runs.find(r => (r.d.from === a && r.d.to === b) || (r.d.from === b && r.d.to === a)) || null;
}
function treeOf(startId, next, th) {
  const svc = app.svc, onPath = new Set();
  const build = (id, depth) => {
    const x = svc.thingFor(id); onPath.add(id);
    const kids = depth < 8 ? next(id).filter(k => !onPath.has(k) && svc.thingFor(k)).map(k => build(k, depth + 1)) : [];
    onPath.delete(id);
    return { id, name: x ? nameOf(x.d) : id, type: x ? typeName(x.d) : '', icon: x ? iconKeyOf(x.d.type, x.d.kind) : 'generic', state: stateChipOf(x), dim: !!x && !x.live, children: kids, count: kids.reduce((n, k) => n + 1 + k.count, 0) };
  };
  return build(startId, 0);
}
function svcPath(th, select) {
  const svc = app.svc, isRun = th.kind === 'run', sysId = th.system, sys = svc.sys.get(sysId), drain = sysId === 'drainage';
  const parentsOf = id => svc.parents.get(id) || [], childrenOf = id => svc.children.get(id) || [];
  const start = isRun ? th.d.to : th.id, startUp = isRun ? th.d.from : th.id;
  const dirDefault = drain || (!isRun && !parentsOf(th.id).length) ? 'down' : 'up';
  const dir = svcDir.get(th.id) || dirDefault;
  const trunk = (id, next) => { const out = [], seen = new Set([id]); let x = id; while (out.length < 12) { const nx = next(x).filter(y => !seen.has(y) && svc.thingFor(y)); if (nx.length !== 1) return { out, last: x, n: nx.length }; x = nx[0]; seen.add(x); out.push(x); } return { out, last: x, n: 1 }; };
  let ids = [], tree = null, title, sub, branchLabel = '', treeRoot = null;
  if (dir === 'up' && !drain) {
    const tr = svc.trace(th.id); ids = tr.path.slice();   // svc.trace answers from the source to where the trace starts
    if (isRun) ids.push(th.d.to);
    const src = sys && sys.sources.includes(ids[0]) && ids.length > 1 ? svc.thingFor(ids[0]) : null;
    title = t('Supply path'); sub = src ? t('From {source} to this', { source: nameOf(src.d) }) : t('Back to the first feeder');
  } else if (dir === 'down') {
    const tk = trunk(start, childrenOf); ids = (isRun ? [th.d.from, th.d.to] : [th.id]).concat(tk.out);
    if (tk.n > 1) { treeRoot = tk.last; tree = treeOf(tk.last, childrenOf, th); branchLabel = t('Feeds'); }
    title = drain ? t('Drainage path') : t('Feeds'); sub = drain ? t('Down to the sewer') : t('What this supplies');
  } else {   // drainage, upstream: what drains into this
    ids = isRun ? [th.d.from, th.d.to] : [th.id]; treeRoot = startUp; tree = treeOf(startUp, parentsOf, th); branchLabel = t('Fed by');
    title = t('Drainage path'); sub = t('What drains into this');
  }
  let cutIdx = ids.findIndex(id => { const x = svc.thingFor(id); return x && !x.live; });
  const lastI = ids.length - 1, flowEnd = dir === 'down' && !tree && ids.length > 1 && !childrenOf(ids[lastI]).length;
  const steps = ids.map((id, i) => {
    const x = svc.thingFor(id), d = x ? x.d : {}, roles = [];
    if (id === th.id && !isRun) roles.push('self');
    if (i === cutIdx) roles.push('cut');
    if (i === 0 && dir === 'up' && !drain && sys && sys.sources.includes(id) && ids.length > 1) roles.push('source');
    if (i === lastI && flowEnd) roles.push('end');
    const w = i === cutIdx ? whyOf(id) : null;
    return { id, name: x ? nameOf(d) : labelOfKey(id), type: x ? typeName(d) : '', icon: iconKeyOf(d.type, d.kind), role: roles.join(' '), dim: cutIdx >= 0 && i > cutIdx, state: stateChipOf(x), reason: w ? w.text : null };
  });
  steps.forEach((s, i) => { if (i < lastI) { const r = runBetween(ids[i], ids[i + 1], th); if (r) s.link = { text: runText(r), id: r.id, selected: r.id === th.id, title: nameOf(r.d) }; } });
  const box = document.createElement('div'); box.className = 'pv-block';
  const dirs = [{ id: 'up', label: t('Upstream'), icon: 'up', on: dir === 'up' }, { id: 'down', label: t('Downstream'), icon: 'down', on: dir === 'down' }];
  const hv = hoverThing, onDir = d => { svcDir.set(th.id, d); app.refreshInfo && app.refreshInfo(); };
  box.append(pathStepper(steps, { title, sub, dirs, onDir, onSelect: id => goTo(select, id), onHover: hv, aria: title, current: isRun ? undefined : th.id, empty: t('Nothing on the way.') }));
  if (tree && tree.children.length) {
    const wrap = document.createElement('div'); wrap.className = 'pv-branch';
    const h = document.createElement('div'); h.className = 'svc-h'; h.innerHTML = `${esc(branchLabel)} <span class="badge">${tree.count}</span>`; wrap.append(h);
    wrap.append(pathTree(tree, { hideRoot: true, onSelect: id => goTo(select, id), onHover: hv, aria: branchLabel, cap: 8 })); box.append(wrap);
  }
  const bar = document.createElement('div'); bar.className = 'pv-acts';
  bar.innerHTML = `<button type="button" class="btn sm" data-act="trace" data-id="${esc(th.id)}">${esc(t('Trace to source'))}</button>${svc.lastTrace ? `<button type="button" class="btn sm" data-act="cleartrace">${esc(t('Clear trace'))}</button>` : ''}`;
  box.append(bar);
  return box;
}

// ---------- the load path of a structural element ----------
let structPathOn = false;
function loadPath(key, select) {
  const els = structEls(), byKey = new Map(els.map(e => [e.guid || e.id, e])), dir = structDir.get(key) || 'down';
  const up = new Map(); for (const e of els) for (const b of e.bearsOn || []) (up.get(b) || up.set(b, []).get(b)).push(e.guid || e.id);
  const state = (() => { try { return app.structure.state(); } catch { return { removed: [], unsupported: [] }; } })();
  const removed = new Set(state.removed), unsup = new Map(state.unsupported.map(u => [u.id, u]));
  const nameOfKey = k => (app.structure && app.structure.names ? app.structure.names.element(k) : labelOfKey(k));
  const roleOf = k => { const e = byKey.get(k); if (e) return dn('roles', e.role, e.role); const x = app.svc && app.svc.thingFor(k); return x ? typeName(x.d) : ''; };
  const iconOf = k => { const e = byKey.get(k); return e ? iconKeyOf(e.role, e.ifcClass) : iconKeyOf(k); };
  const stateOf = k => (removed.has(k) ? { text: t('removed'), tone: 'warn' } : unsup.has(k) ? { text: t('no support'), tone: 'bad' } : null);
  let ids = [key], tree = null;
  if (dir === 'down') {   // the shortest chain to the ground: the element first, the ground last
    const prev = new Map([[key, null]]), q = [key];
    while (q.length) { const a = q.shift(); if (a === 'ground') break; for (const b of (byKey.get(a) || {}).bearsOn || []) if (!prev.has(b)) { prev.set(b, a); q.push(b); } }
    if (prev.has('ground')) { ids = []; for (let a = 'ground'; a != null; a = prev.get(a)) ids.unshift(a); }
  } else {
    const seen = new Set();
    const build = (k, depth) => { seen.add(k); const kids = depth < 6 ? (up.get(k) || []).filter(x => !seen.has(x)).map(x => build(x, depth + 1)) : []; seen.delete(k); return { id: k, name: nameOfKey(k), type: roleOf(k), icon: iconOf(k), state: stateOf(k), children: kids, count: kids.reduce((n, c) => n + 1 + c.count, 0) }; };
    tree = build(key, 0);
  }
  const cutIdx = ids.findIndex(k => removed.has(k) || unsup.has(k)), lastI = ids.length - 1;
  const steps = ids.map((k, i) => {
    const e = byKey.get(k), also = e && (e.bearsOn || []).length > 1 && dir === 'down' && i < lastI ? (e.bearsOn || []).length - 1 : 0, roles = [];
    if (k === key) roles.push('self'); if (i === cutIdx) roles.push('cut'); if (dir === 'down' && k === 'ground') roles.push('end');
    const u = unsup.get(k);
    return { id: k, name: nameOfKey(k), type: roleOf(k), icon: iconOf(k), role: roles.join(' '), dim: cutIdx >= 0 && i > cutIdx, state: stateOf(k), reason: u ? t('Lost its support: {reason}', { reason: u.reason || '' }) : null, note: also ? t('Also bears on {n} more', { n: also }) : null };
  });
  const box = document.createElement('div'); box.className = 'pv-block';
  const dirs = [{ id: 'down', label: t('Down'), icon: 'down', on: dir === 'down' }, { id: 'up', label: t('Up'), icon: 'up', on: dir === 'up' }];
  const title = dir === 'down' ? t('Load path') : t('Bears'), sub = dir === 'down' ? t('Down to the ground') : t('What rests on this');
  box.append(pathStepper(steps, { title, sub, dirs, onDir: d => { structDir.set(key, d); app.refreshInfo && app.refreshInfo(); }, onSelect: id => goTo(select, id), onHover: hoverThing, aria: title, current: key }));
  if (tree && tree.children.length) {
    const wrap = document.createElement('div'); wrap.className = 'pv-branch';
    const h = document.createElement('div'); h.className = 'svc-h'; h.innerHTML = `${esc(t('{n} rest on it', { n: tree.count }))}`; wrap.append(h);
    wrap.append(pathTree(tree, { hideRoot: true, onSelect: id => goTo(select, id), onHover: hoverThing, aria: title, cap: 8 })); box.append(wrap);
  } else if (tree) { const p = document.createElement('p'); p.className = 'pv-empty'; p.textContent = t('Nothing rests on it.'); p.style.margin = '4px 0 0 20px'; box.append(p); }
  const bar = document.createElement('div'); bar.className = 'pv-acts';
  const noLp = `disabled title="${esc(t('Load path: not available yet'))}"`, ok = has('structure.tracePath');
  bar.innerHTML = `<button class="btn sm" type="button" data-trace="${esc(key)}" data-dir="${dir}" ${ok ? '' : noLp}>${esc(dir === 'down' ? t('Trace load path') : t('What bears on it'))}</button>${structPathOn && has('structure.clearPath') ? `<button class="btn sm" type="button" data-act="clearpath">${esc(t('Clear trace'))}</button>` : ''}`;
  box.append(bar);
  return box;
}

// ---------- the structure section (what it is made of, what it bears on) ----------
function structureBlock(key) {
  const el = structEls().find(e => (e.guid || e.id) === key); if (!el) return null;
  const carries = structEls().filter(e => (e.bearsOn || []).includes(key)).map(e => e.guid || e.id);
  const p = el.props || {};
  const api = has('structure.remove'), removed = has('structure.stateOf') ? (() => { try { return app.structure.stateOf(key) === 'removed'; } catch { return false; } })() : false;
  const unsup = has('structure.state') ? (() => { try { return app.structure.state().unsupported.find(u => u.id === key || u.guid === key); } catch { return null; } })() : null;
  const chips = ids => ids.map(id => { const e = structEls().find(x => (x.guid || x.id) === id); const x = app.svc && app.svc.thingFor(id); return { attr: `data-go="${esc(id)}"`, name: labelOfKey(id), sub: '', icon: e ? iconKeyOf(e.role, e.ifcClass) : x ? iconKeyOf(x.d.type) : 'generic' }; });
  const html = `${props([row(t('Role'), dn('roles', el.role, el.role)), row(t('Material'), textName(p.material)), p.thicknessM != null ? row(t('Thickness'), fmt.len(p.thicknessM)) : '', p.volumeM3 != null ? row(t('Volume'), fx(p.volumeM3, 2) + ' m³') : '', p.selfWeightKN != null ? row(t('Self weight'), fx(p.selfWeightKN, 1) + ' kN') : '', p.loadBearing != null ? row(t('Load bearing'), p.loadBearing ? t('yes') : t('no')) : '', row(t('Origin'), el.fromIfc ? t('IFC element') : t('designed addition'))])}
    ${relBlock(t('Bears on'), chips(el.bearsOn || []))}${relBlock(t('Carries'), chips(carries))}
    ${unsup ? `<div class="live-bad" style="margin-top:6px">${esc(t('Lost its support: {reason}', { reason: unsup.reason || '' }))}</div>` : ''}
    <div class="pv-acts"><button class="btn sm" type="button" data-rm="${esc(key)}" ${api ? '' : `disabled title="${esc(t('Remove: not available yet'))}"`}>${removed ? esc(t('Restore')) : esc(t('Remove'))}</button></div>`;
  return { html: sec(t('Structure'), html), removed, unsup, el };
}

function roomBlocks(n) {
  const sys = app.systems; if (!sys) return '';
  const z = sys.thermal && sys.thermal.zones.find(x => x.room === n.n), r = sys.rooms && sys.rooms.find(x => x.guid === n.n);
  const out = [];
  if (z || r) out.push(sec(t('Zone'), props([row(t('Floor area'), fmt.area(z ? z.floorAreaM2 : r.area)), row(t('Volume'), (z ? z.volumeM3 : r.volumeM3) + ' m³'), row(t('Set point'), z ? fmt.temp(z.setpointC) : ''), row(t('Design heat load'), z ? z.heatLoadW + ' W' : r && r.heatLoadW + ' W'), row(t('Air changes'), z ? t('{a} per h ({b} with heat recovery)', { a: (+z.airChangesPerHour).toLocaleString(app.i18n.locale), b: (+z.effectiveAirChangesPerHour).toLocaleString(app.i18n.locale) }) : ''), row(t('Internal gains'), z ? z.internalGainsW + ' W' : '')])));
  const defs = applicable('room'), items = defs.map(d => ({ d, id: n.n, ctx: {} }));
  if (items.length) out.push(sec(t('State variables'), '<div data-vars="room"></div>', { count: items.length }));
  const surfs = sys.thermal ? sys.thermal.surfaces.filter(s => s.room === n.n) : [];
  if (surfs.length) out.push(sec(t('Surfaces'), `<ul class="svc-list" style="max-height:200px">${surfs.map(s => `<li data-surf="${esc(s.id)}" tabindex="0" role="button"><span>${esc(dn('surfaceKinds', s.kind, s.kind))} · ${esc(dn('boundaryKinds', s.boundary, s.boundary))}${s.otherRoom ? ' → ' + esc(labelOfKey(s.otherRoom)) : ''}</span><span class="m">${t('{a} m² · U {u}', { a: fx(s.areaM2, 1), u: s.uValue != null ? s.uValue : '—' })}</span></li>`).join('')}</ul>`, { count: surfs.length, def: false }));
  if (app.svc) { const things = app.svc.find({ room: n.l }).filter(x => x.kind === 'node'); if (things.length) out.push(sec(t('Devices in the room'), relChips(things.map(th => thingChip(th.id)), 12), { count: things.length, def: false })); }
  return { html: out.join(''), items };
}

// ---------- "see it in the model": the eye ----------
// Where a thing is in the 3D model: {objs: [Object3D | Box3], n, st (storey index or null), id}. A thing has its own object; a circuit, a zone or a system
// stands for its members; a surface for the element it belongs to (or its room). null when there is nothing to go to.
function viewTargets(id, sel) {
  if (id == null) return null;
  const svc = app.svc; let objs = [], st = null;
  const th = svc && svc.thingFor ? svc.thingFor(id) : null;
  if (th && th.obj) { objs = [th.obj]; st = th.d && th.d.storey != null ? th.d.storey : null; }
  else if (app.meshByGuid.has(id)) { objs = [app.meshByGuid.get(id)]; const n = app.nodeByGuid.get(id); st = n && n.st >= 0 ? n.st : null; }
  else {
    const s = (sel && sel.surface) || (app.systems && app.systems.thermal && app.systems.thermal.surfaces.find(x => x.id === id));
    if (s) { const o = app.meshByGuid.get(s.element) || app.meshByGuid.get(s.room); if (o) objs = [o]; else { const r = app.roomByGuid.get(s.room); if (r && r.box) objs = [r.box]; } }
    else if (svc) {
      const g = svc.data && svc.data.groups && svc.data.groups.find(x => x.id === id);
      const ms = g ? g.members : svc.sys && svc.sys.has && svc.sys.has(id) ? svc.nodes.filter(x => x.system === id).map(x => x.id) : [];
      objs = ms.map(m => svc.thingFor(m)).filter(x => x && x.obj).map(x => x.obj);
    }
    if (!objs.length) { const r = app.roomByGuid.get(id); if (r && r.box) objs = [r.box]; }
  }
  return objs.length ? { objs, n: objs.length, st, id } : null;
}
const eyeLabel = tg => (tg && tg.n > 1 ? t('Go to its {n} parts', { n: tg.n }) : app.mode === 'walk' ? t('Walk to it') : app.mode === 'fly' ? t('Fly to it') : t('Go to it'));
const eyeBtn = (id, tg) => `<button type="button" class="ibtn ins-ab ins-eye" data-act="eye" data-id="${esc(id)}" title="${esc(eyeLabel(tg))}" aria-label="${esc(eyeLabel(tg))}">${icon('eye')}</button>`;
const boxOfObj = o => { if (o.isBox3) return o.clone(); o.updateWorldMatrix(true, true); return new THREE.Box3().setFromObject(o); };
const storeyAt = z => { let k = 0; (app.graph ? app.graph.storeys : []).forEach((s, i) => { if (+s.el <= z + 0.3) k = i; }); return k; };
const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
let pulseT = [];
// the selection tint blinks for about a second (a few single re-renders, no loop); a hidden thing shows through x-ray for the blink only
function pulse(tg) {
  pulseT.forEach(clearTimeout); pulseT = [];
  const svc = app.svc, th = svc && svc.thingFor ? svc.thingFor(tg.id) : null, at = (ms, f) => pulseT.push(setTimeout(f, ms));
  if (th && svc.tints && svc.retint) {
    const keep = new Set(svc.tints.select), hi = new Set([th.id]), none = new Set([...keep].filter(x => x !== th.id));
    const wasX = !!(svc.isXray && svc.isXray()), wanted = !!svc.xrayWanted, hidden = !!(app.mode === 'orbit' && (th.room || (th.meshes || []).some(m => m.userData && m.userData.under)));
    if (hidden && !wasX && svc.setXray) svc.setXray(true);
    const set = s => { svc.tints.select = new Set(s); svc.retint(); app.requestRender && app.requestRender(); };
    at(350, () => set(none)); at(610, () => set(hi)); at(870, () => set(none)); at(1130, () => set(hi));
    at(1400, () => { set(keep); if (hidden && !wasX && svc.setXray) svc.setXray(wanted); });
  } else if (app.paint && app.restyle) {
    const os = tg.objs.filter(o => !o.isBox3), on = () => { os.forEach(o => app.paint(o, { color: 0xffffff, opacity: 1, emissive: 0xffffff })); app.requestRender && app.requestRender(); }, off = () => { app.restyle(); app.requestRender && app.requestRender(); };
    at(350, on); at(610, off); at(870, on); at(1130, off);
  }
}
async function goWalk(boxes, tg) {
  const w = app.walk; if (!w || !w.teleport) return;
  const cam = app.camera.position;
  let bi = 0, bd = 1e9; boxes.forEach((b, i) => { const c = b.getCenter(new THREE.Vector3()), d = Math.hypot(c.x - cam.x, c.y - cam.y); if (d < bd) { bd = d; bi = i; } });   // several parts: the nearest one
  const box = boxes[bi], c = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
  const st = tg.st != null && tg.n === 1 ? tg.st : storeyAt(c.z), blocked = w.blocked ? (x, y) => w.blocked(x, y, st) : () => false;
  const r0 = clampN(Math.hypot(size.x, size.y) / 2 + 0.7, 1.3, 2.0);
  let best = null;
  for (const r of [r0, r0 + 0.25, r0 - 0.15]) {
    for (let a = 0; a < 360; a += 15) { const x = c.x + Math.cos(a * Math.PI / 180) * r, y = c.y + Math.sin(a * Math.PI / 180) * r; if (blocked(x, y)) continue; const d = Math.hypot(x - cam.x, y - cam.y); if (!best || d < best.d) best = { x, y, d }; }
    if (best) break;
  }
  if (!best) { const p = w.findFree ? await w.findFree(c.x + r0, c.y, st) : [c.x + r0, c.y]; best = { x: p[0], y: p[1] }; }
  const fz = app.graph && app.graph.storeys[st] ? +app.graph.storeys[st].el : 0, eye = fz + 1.65, hd = Math.hypot(c.x - best.x, c.y - best.y) || 0.01;
  await w.teleport(best.x, best.y, { storey: st, yaw: Math.atan2(-(c.x - best.x), c.y - best.y), pitch: clampN(Math.atan2(c.z - eye, hd), -1.2, 1.2) });   // no glide in the walker: it is a jump
}
function goFly(box) {
  const f = app.fly; if (!f || !f.enter) return;
  const c = box.getCenter(new THREE.Vector3()), d = Math.max(3, box.getSize(new THREE.Vector3()).length() * 1.5 + 1.5);
  const p = c.clone().addScaledVector(new THREE.Vector3(0.8, -0.9, 0.5).normalize(), d), v = c.clone().sub(p);
  f.enter({ position: [p.x, p.y, p.z], yaw: Math.atan2(-v.x, v.y), pitch: Math.asin(clampN(v.z / v.length(), -1, 1)) });
}
// go to a thing: orbit: the soft framing move; first person: on foot to a free spot in front of it, looking at it; fly: a few metres away, looking at it.
// A storey the user has filtered out is switched on (nothing else is changed); the four-view panes centre on it too.
export async function viewIt(id, sel) {
  const tg = viewTargets(id, sel);
  if (!tg) { notify(t('Not a thing in the 3D model: {id}', { id })); return false; }
  const boxes = tg.objs.map(boxOfObj).filter(b => !b.isEmpty()); if (!boxes.length) return false;
  const all = boxes.reduce((a, b) => a.union(b), new THREE.Box3()), c = all.getCenter(new THREE.Vector3());
  try {
    const st = tg.st != null && tg.n === 1 ? tg.st : null, vis = app.getVisibility ? app.getVisibility() : null;
    if (st != null && vis && vis.storeys.length < app.graph.storeys.length && !vis.storeys.includes(st) && app.setStoreyVisible) app.setStoreyVisible(st, true);
  } catch { /* no filter */ }
  if (app.mode === 'walk') await goWalk(boxes, tg);
  else if (app.mode === 'fly') goFly(all);
  else if (app.focus) app.focus(tg.n === 1 && !tg.objs[0].isBox3 ? tg.objs[0] : all);
  try { const V = app.viewport; if (V && V.setView) for (const [p, ctr] of [['plan', [c.x, c.y]], ['front', [c.x, c.z]], ['side', [c.y, c.z]]]) { try { V.setView(p, { centre: ctr }); } catch { /* not a pane now */ } } } catch { /* none */ }
  pulse(tg); app.requestRender && app.requestRender();
  return true;
}
// a small eye at the right of each step of a path: go to that step (selects it, then goes); in the markup after the stepper has drawn itself
function addEyes(root) {
  root.querySelectorAll('.pv-row[data-pid]').forEach(b => {
    const nx = b.nextElementSibling; if (nx && nx.classList.contains('pv-eye')) return;
    const id = b.dataset.pid, tg = viewTargets(id); if (!tg) return;
    const e = document.createElement('button'); e.type = 'button'; e.className = 'pv-eye'; e.tabIndex = -1; e.dataset.act = 'eye'; e.dataset.id = id; e.title = eyeLabel(tg); e.setAttribute('aria-label', eyeLabel(tg)); e.innerHTML = icon('eye');
    b.after(e);
  });
}
function watchEyes(el) {
  if (el._eyeObs) { el._eyeObs.disconnect(); el._eyeObs = null; }
  const blk = el.querySelector('.pv-block'); if (!blk) return;
  addEyes(blk);
  const mo = new MutationObserver(() => { if (blk.querySelector('.pv-row[data-pid]:not(:has(+ .pv-eye))')) { mo.disconnect(); addEyes(blk); mo.observe(blk, { childList: true, subtree: true }); } });
  mo.observe(blk, { childList: true, subtree: true }); el._eyeObs = mo;
}

// ---------- the header ----------
const actBtn = (act, ic, label, o = {}) => `<button type="button" class="ibtn ins-ab" data-act="${act}"${o.data || ''} title="${esc(label)}" aria-label="${esc(label)}"${o.pressed != null ? ` aria-pressed="${o.pressed}"` : ''}${o.disabled ? ' disabled' : ''}>${kindIcon(ic)}</button>`;
function actions(id, o) {
  const out = []; let vals = [], cur;
  try { vals = app.states ? app.states(id) : []; cur = app.getState ? app.getState(id) : undefined; } catch { vals = []; }
  const prim = [];
  if (vals.length > 1 && cur != null) { const off = stateMenuFor(id, vals, cur); vals = off.includes(cur) ? off : [cur, ...off]; }   // what the drive can do now (thing-actions.js); the module's own verbs come below
  if (vals.length > 1 && cur != null && app.setState && !o.noToggle) {
    const next = vals[(vals.indexOf(cur) + 1) % vals.length], label = VERB[next] ? t(VERB[next]) : t('Set to {state}', { state: stateName(next) });
    prim.push(`<button type="button" class="btn sm ins-prim" data-act="toggle" data-id="${esc(id)}" data-next="${esc(next)}" title="${esc(label)}">${kindIcon(/^(on|off)$/.test(next) ? 'power' : o.icon || 'door')}${esc(label)}</button>`);
  }
  { const tg = viewTargets(id); if (tg) out.push(eyeBtn(id, tg)); }   // the eye comes first: go to it
  if (app.tv && app.tv.actions) for (const x of app.tv.actions(id)) prim.push('<button type="button" class="btn sm ins-prim" data-act="tv" data-id="' + esc(id) + '" data-verb="' + x.id + '">' + esc(x.label) + '</button>');   // the television's remote
  for (const x of actionsFor(id)) prim.push('<button type="button" class="btn sm ins-prim" data-act="thing" data-id="' + esc(id) + '" data-verb="' + esc(x.id) + '">' + esc(x.label) + '</button>');   // what a module adds to a thing (thing-actions.js)
  if (o.trace === 'svc') out.push(actBtn('trace', 'route', t('Trace supply'), { data: ` data-id="${esc(id)}"`, pressed: !!(app.svc && app.svc.lastTrace && app.svc.lastTrace.id === id) }));
  if (o.trace === 'struct') out.push(actBtn('loadpath', 'route', t('Trace load path'), { data: ` data-id="${esc(id)}"`, pressed: structPathOn }));
  if (app.readings && app.readings.has && app.readings.has(id)) out.push(actBtn('readings', 'chart', t('Show readings'), { data: ` data-id="${esc(id)}"` }));
  out.push(actBtn('graph', 'graph', t('Show in graph')));
  return `<div class="ins-act">${prim.join('')}${out.join('')}</div>`;
}
const headHtml = h => `<header class="ins-head"><div class="ins-top"><span class="ins-ico">${kindIcon(h.icon)}</span><div class="ins-tt"><div class="t">${esc(h.title)}</div>${h.sub.length ? `<div class="ins-sub">${esc(h.sub.filter(Boolean).join(' · '))}</div>` : ''}${h.orig && h.orig !== h.title ? `<div class="ins-orig" data-model-name>${esc(t('Name in the model:'))} <code>${esc(h.orig)}</code></div>` : ''}</div></div><div class="ins-chips">${h.chips.join('')}</div>${h.why || ''}${h.acts || ''}</header>`;

// ---------- the location ----------
function focusObjs(objs) { try { const l = objs.filter(Boolean); if (l.length && app.focus && app.mode === 'orbit') app.focus(l); } catch { /* no focus */ } }
function crumbRow(o, deps) {
  const items = [{ id: '@site', label: t('Site') }, { id: '@building', label: 'FZK-Haus' }];
  if (o.st != null && o.st >= 0 && storeyName(o.st)) items.push({ id: '@storey:' + o.st, label: storeyName(o.st) });
  if (o.room) items.push({ id: o.room.id, label: o.room.label });
  return crumbs(items, { aria: t('Location'), onSelect: id => {
    if (id === '@site') { try { app.reset ? app.reset('view') : focusObjs([app.house]); } catch { /* no reset */ } }
    else if (id === '@building') { try { app.clearSelection && app.clearSelection(); } catch { /* none */ } }
    else if (id.startsWith('@storey:')) { const i = +id.slice(8); focusObjs(app.graph.nodes.filter(n => n.k === 'Space' && n.st === i).map(n => app.meshByGuid.get(n.n))); }
    else goTo(deps.select, id);
  } });
}

// ---------- render ----------
const hist = { list: [], at: -1, nav: false };
function emptyHtml() {
  const recent = [...new Set(hist.list.slice().reverse())].slice(0, 6).map(id => ({ attr: `data-go="${esc(id)}"`, name: thingName(id), icon: iconKeyOf((app.nodeByGuid.get(id) || {}).c, ((app.svc && app.svc.thingFor(id)) || { d: {} }).d.type) }));
  const k = s => `<kbd>${s}</kbd>`;
  return `<div class="ins ins-empty"><div class="empty">${esc(t('Nothing selected. Click something in the 3D view, or search with Ctrl+K.'))}</div>
    <ul class="ins-tips"><li>${kindIcon('door')}<span>${esc(t('Click a wall, door, room or device in the 3D view.'))}</span></li>
    <li>${kindIcon('search')}<span>${k('Ctrl')} ${k('K')} ${esc(t('search by name'))}</span></li>
    <li>${kindIcon('route')}<span>${esc(t('A device shows its supply path, a beam its load path.'))}</span></li>
    <li>${kindIcon('chevronLeft')}<span>${k('Alt')} ${k('←')} ${k('→')} ${esc(t('back and forward through what you selected'))}</span></li></ul>
    ${recent.length ? `<div class="svc-h">${esc(t('Recent'))}</div>${relChips(recent, 6)}` : ''}</div>`;
}

export function renderInspector(el, sel, deps) {
  injectPathCss(); injectCss();
  if (el._rd) { el._rd.dispose(); el._rd = null; }   // the readings block of the thing shown before lets go of the page's events
  if (el._eyeObs) { el._eyeObs.disconnect(); el._eyeObs = null; }
  const { providers, relatedOf, nodeAt, floorOf, pretty, select } = deps;
  if (!sel) { el.innerHTML = emptyHtml(); el._ins = { select, nodeAt }; const sc0 = el.closest('.pane-body'); if (sc0) sc0.scrollTop = 0; syncHist(); return; }
  const pick = !!sel.pick, surface = sel.surface;
  const iri = iriOf(sel), fills = [];
  let orig = '', title = '', icon0 = 'generic', sub = [], chips = [], whyHtml = '', acts = '', secs = [], varItems = [], crumbRow0 = null, id0 = null, source = '', more = true;
  const th = pick && app.svc ? app.svc.thingFor(sel.id) : null;
  curKind = surface ? 'surface' : pick ? (th ? (th.kind === 'run' ? 'run' : th.system === 'structure' ? 'structure' : 'device') : 'item') : sel.k === 'Space' ? 'room' : structEls().some(e => (e.guid || e.id) === sel.n) ? 'structure' : 'element';
  const sourceChip = (ifc, note) => `<div class="ins-src">${chip(ifc ? t('From the IFC model') : t('Designed, not in the IFC'))}${note ? `<span class="note">${esc(note)}</span>` : ''}</div>`;
  const note1 = t('A designed example, not part of the original IFC model.');
  if (surface) {
    const s = surface; id0 = s.id; icon0 = 'wall';
    title = app.statevars && app.statevars.names ? app.statevars.names.thing(s.id) : t('Surface {id}', { id: s.id });
    sub = [dn('surfaceKinds', s.kind, s.kind), dn('boundaryKinds', s.boundary, s.boundary)];
    chips = [chip(dn('surfaceKinds', s.kind, s.kind)), chip(dn('boundaryKinds', s.boundary, s.boundary))];
    const rn = (app.nodeByGuid.get(s.room) || {});
    crumbRow0 = crumbRow({ st: rn.st, room: { id: s.room, label: labelOfKey(s.room) }, self: title }, deps);
    secs.push(sec(t('Surface'), `${props([row(t('Room'), lnk(s.room, labelOfKey(s.room)), { html: true }), s.element ? row(t('Element'), lnk(s.element, labelOfKey(s.element)), { html: true }) : '', row(t('Other side'), s.otherRoom ? lnk(s.otherRoom, labelOfKey(s.otherRoom)) : dn('boundaryKinds', s.boundary, s.boundary), { html: !!s.otherRoom }), row(t('Area'), fmt.area(s.areaM2)), row(t('Azimuth'), s.azimuthDeg != null ? t('{n}° from true north', { n: Math.round(s.azimuthDeg) }) : ''), row(lang === 'en' ? 'Tilt' : t('Tilt angle'), s.tiltDeg != null ? nf(s.tiltDeg) + '°' : ''), row(t('Construction'), constrName(s.construction)), row(t('U-value'), s.uValue != null ? nf(s.uValue) + ' W/m²K' : ''), row(t('g-value'), s.gValue != null ? nf(s.gValue) : s.gValue)])}`));
    varItems = applicable('surface', s).map(d => ({ d, id: s.id, ctx: {} }));
    if (varItems.length) secs.push(sec(t('State variables'), '<div data-vars="surface"></div>', { count: varItems.length }));
    source = sourceChip(false, note1); acts = `<div class="ins-act">${(() => { const tg = viewTargets(s.id, sel); return tg ? eyeBtn(s.id, tg) : ''; })()}${actBtn('graph', 'graph', t('Show in graph'))}</div>`; more = false;
  } else if (pick) {
    id0 = sel.id; const obj = sel.obj;
    if (th) {
      const svc = app.svc, d = th.d, sysName = dn('systems', th.system, svc.sys.get(th.system).label), isRun = th.kind === 'run', isStruct = th.system === 'structure';
      title = nameOf(d, sel.l); orig = d.label || sel.l; icon0 = iconKeyOf(d.type, d.kind);
      const rid = !isRun && d.room ? { id: d.room, label: th.room ? roomLabel(th.room) : '' } : null;
      sub = [typeName(d), !isRun ? storeyName(d.storey) : sysName, th.room ? roomLabel(th.room) : null];
      chips.push(`<span class="chip cs"><i style="background:${esc(svc.sys.get(th.system).color)}"></i>${esc(sysName)}</span>`);
      const sc = stateChipOf(th); if (sc) chips.unshift(chip(sc.text, sc.tone));
      if (!isStruct) {
        const w = whyOf(th.id);
        if (th.live) chips.push(chip(t('live'), 'ok')); else if (w && w.by && w.by !== th.id) chips.push(chip(t('cut off'), 'bad'));
        const sw = (svc.controlledBy.get(th.id) || []).map(c => svc.thingFor(c)).find(c => c && c.hasState && svc.stateOf(c) === 'off');
        if (sw && th.hasState && svc.stateOf(th) === 'off') whyHtml = `<div class="ins-why warn" role="note">${esc(t('Switched off by {name}', { name: nameOf(sw.d) }))} · ${lnk(sw.id, t('go to it'))}</div>`;
        else if (w && w.by && w.by !== th.id) whyHtml = `<div class="ins-why live-bad" role="note">${esc(w.text)} · ${lnk(w.by, t('go to it'))}</div>`;
      }
      crumbRow0 = crumbRow({ st: isRun ? null : d.storey, room: rid && rid.label ? rid : null, self: title }, deps);
      acts = actions(th.id, { icon: iconKeyOf(d.type), obj: th.obj || obj, trace: isStruct ? 'struct' : 'svc', noToggle: isStruct });
      // the path: the first thing after the header
      secs.push(`<section class="ins-path" aria-label="${esc(isStruct ? t('Load path') : t('Supply path'))}"><div data-slot="path"></div></section>`);
      fills.push(['path', isStruct ? loadPath(th.id, select) : svcPath(th, select)]);
      // state and supply
      if (th.hasState) {
        const s = svc.stateOf(th), vals = app.states(th.id);
        const live = th.live ? `<span class="live-ok">${esc(t('live'))}</span>` : `<span class="live-bad">${esc(t('not live'))}</span>`;
        secs.push(sec(isStruct ? t('State') : t('State and supply'), `<div class="kv st-row"><b>${esc(t('State:'))}</b> <span class="stnow">${esc(stateName(s))}</span></div><div class="stbtns">${vals.map(v => `<button class="btn sm${v === s ? ' on' : ''}" type="button" data-st="${esc(v)}" data-sid="${esc(th.id)}" aria-pressed="${v === s}">${esc(cap(stateName(v)))}</button>`).join('')}</div>${isStruct ? '' : `<div class="kv st-row"><b>${esc(t('Supply:'))}</b> ${live}</div>`}`));
      }
      // properties
      const skip = isStruct ? new Set(['material', 'thicknessM', 'volumeM3', 'selfWeightKN', 'role', 'ifcName']) : new Set();
      const items = [];
      if (!isRun) { items.push(['General', row(t('IFC class'), dn('ifcClasses', d.ifc, d.ifc))]); if (d.p) items.push(['Geometry', row(t('Position (m)'), d.p.map(v => v.toFixed(2)).join(', '), { unit: '' })]); }
      else { items.push(['General', row(t('Kind'), kindName(d.kind))], ['Geometry', row(t('Diameter'), (d.d * 1000).toFixed(0), { unit: 'mm' })]); if (d.kind === 'cable') items.push(['Geometry', `<dt></dt><dd class="t note">${esc(t('(drawn thicker)'))}</dd>`]); }
      for (const [k, v] of Object.entries(d.props || {})) if (!skip.has(k)) items.push([groupOf(k), propRow(k, v, d)]);
      secs.push(sec(t('Properties'), groups(items)));
      let sb = null;
      if (isStruct) { sb = structureBlock(th.id); if (sb) secs.push(sb.html); }
      // relations
      if (isRun) secs.push(sec(t('Relations'), `<div class="svc-h">${esc(t('From'))}</div>${relChips([thingChip(d.from)])}<div class="svc-h">${esc(t('To'))}</div>${relChips([thingChip(d.to)])}`));
      else if (!isStruct) {
        const rel = [relBlock(t('Fed by'), (svc.parents.get(th.id) || []).map(thingChip)), relBlock(t('Feeds'), (svc.children.get(th.id) || []).map(thingChip)), relBlock(t('Controls'), (svc.controls.get(th.id) || []).map(thingChip)), relBlock(t('Controlled by'), (svc.controlledBy.get(th.id) || []).map(thingChip))].filter(Boolean);
        if (rel.length) secs.push(sec(t('Relations'), rel.join(''), { def: false, count: (svc.parents.get(th.id) || []).length + (svc.children.get(th.id) || []).length + (svc.controls.get(th.id) || []).length + (svc.controlledBy.get(th.id) || []).length }));
      }
      // circuit, loop, zone
      const gs = svc.groupsOf.get(th.id) || [];
      if (gs.length) secs.push(sec(t('Belongs to'), gs.map(gr => {
        const p = gr.props || {}; let extra = '', bar = '';
        if (p.loadW != null && p.ratingA) { const pct = Math.round(100 * p.loadW / (p.ratingA * 230)); extra = ' · ' + t('{w} W on {a} A ({pct} % of {max} W)', { w: p.loadW, a: p.ratingA, pct, max: p.ratingA * 230 }); bar = `<div class="ins-meter" role="img" aria-label="${pct} %"><i style="width:${Math.min(100, pct)}%" class="${pct > 80 ? 'hi' : ''}"></i></div>`; }
        else if (p.heatLoadW != null) extra = ' · ' + t('design heat load {w} W, set point {c} °C', { w: p.heatLoadW, c: p.setpointC });
        return `<div class="kv">${esc(nameOf(gr) + extra)}${p.breaker && svc.has(p.breaker) ? ' · ' + lnk(p.breaker, t('breaker')) : ''}</div>${bar}`;
      }).join('')));
      // rules
      const rules = (app.systems && app.systems.rules) || [], rr = [];
      if (!isStruct && !isRun) {
        const sr = rules.find(x => x.kind === 'supply-propagation'), blocks = blockingOf(d.type);
        if (sr && (blocks.length || !th.live)) rr.push([sr, !th.live, blocks.length ? t('Cut when it is {states}', { states: blocks.map(stateName).join(', ') }) : '']);
        for (const cr of rules.filter(x => x.kind === 'control')) if ((cr.controllerTypes || []).includes(d.type) || ((svc.controlledBy.get(th.id) || []).length && cr.controllerTypes && (svc.controlledBy.get(th.id) || []).some(c => cr.controllerTypes.includes((svc.thingFor(c) || { d: {} }).d.type)))) rr.push([cr, (svc.controlledBy.get(th.id) || []).some(c => app.svc.stateOf(svc.thingFor(c)) === 'off'), '']);
      } else if (isStruct) { const br = rules.find(x => x.kind === 'bearing'); if (br) rr.push([br, !!(sb && sb.unsup), '']); }
      if (rr.length) secs.push(sec(t('Rules'), `<ul class="ins-rules">${rr.map(([r, on, extra]) => `<li><b>${esc(nameOf(r))}</b>${on ? ' ' + chip(t('in effect'), 'warn') : ''}${extra ? `<div class="note">${esc(extra)}</div>` : ''}<div class="note">${esc(L(r.descriptions, r.description))}</div></li>`).join('')}</ul>`, { def: false, count: rr.length }));
      source = sourceChip(isStruct && sb ? !!sb.el.fromIfc : false, isStruct && sb && sb.el.fromIfc ? '' : note1);
    } else {
      title = sel.l; orig = sel.l; icon0 = 'generic'; sub = [sel.meta && sel.meta.kind ? dn('nodeTypes', sel.meta.kind, sel.meta.kind) : t('item')]; chips = [chip(sub[0])];
      acts = actions(sel.id, { obj, icon: 'generic' }); source = '';
    }
  } else {
    const n = sel, isRoom = n.k === 'Space', rel = relatedOf(n), o = app.meshByGuid.get(n.n); id0 = n.n;
    const sb = !isRoom ? structureBlock(n.n) : null, isStruct = !!sb;
    title = houseName(n); orig = n.l; icon0 = isRoom ? 'room' : iconKeyOf(n.c, sb && sb.el.role);
    sub = [isRoom ? t('Room') : ifcName(n.c), n.st >= 0 ? floorOf(n) : null];
    const st = app.getState(n.n);
    chips = [chip(isRoom ? t('room') : t('element'))]; if (st) chips.push(chip(stateName(st), toneOf(st)));
    if (isStruct) chips.push(chip(dn('roles', sb.el.role, sb.el.role)));
    const oneRoom = !isRoom && rel.rooms.length === 1 ? nodeAt(rel.rooms[0]) : null;
    crumbRow0 = crumbRow({ st: n.st, room: oneRoom ? { id: oneRoom.n, label: houseName(oneRoom) } : null, self: title }, deps);
    acts = actions(n.n, { icon: iconKeyOf(n.c), obj: o, trace: isStruct ? 'struct' : null, noToggle: isStruct });
    if (isStruct) { secs.push(`<section class="ins-path" aria-label="${esc(t('Load path'))}"><div data-slot="path"></div></section>`); fills.push(['path', loadPath(n.n, select)]); }
    if (st) secs.push(sec(t('State'), `<div class="kv st-row"><b>${esc(t('State:'))}</b> <span class="stnow">${esc(stateName(st))}</span></div>${app.states(n.n).length > 1 ? `<div class="stbtns">${app.states(n.n).map(v => `<button class="btn sm${v === st ? ' on' : ''}" type="button" data-st="${v}" aria-pressed="${v === st}">${v === 'closed' ? esc(t('Close')) : v === 'open' ? esc(t('Open')) : esc(t('Tilt'))}</button>`).join('')}</div>` : '<p class="note">' + esc(t('Fixed: it has one state and cannot be opened.')) + '</p>'}`));
    let centre = '', size = ''; if (o) { const b = new THREE.Box3().setFromObject(o), c = b.getCenter(new THREE.Vector3()), s = b.getSize(new THREE.Vector3()); centre = [c.x, c.y, c.z].map(v => v.toFixed(2)).join(', '); size = [s.x, s.y, s.z].map(v => v.toFixed(2)).join(' × '); }
    const ft = fmt.len(0).includes('ft') ? 'ft' : 'm';
    secs.push(sec(t('Properties'), groups([['General', row(t('Floor'), n.st >= 0 ? floorOf(n) : '—')], ['Material', row(t('Material'), textName(n.mt))], ['Geometry', n.ar ? row(t('Floor area'), fmt.area(n.ar)) : ''], ['Geometry', row(t('Centre'), centre, { unit: ft })], ['Geometry', row(t('Size'), size, { unit: ft })], ['General', row(t('IFC GUID'), code(n.n), { html: true })]])));
    if (isRoom) { const rb = roomBlocks(n); secs.push(rb.html); varItems = rb.items; }
    else if (sb) secs.push(sb.html);
    const relList = (title, idxs, lab, ic) => idxs.length ? sec(title, relChips(idxs.map(i => { const nb = nodeAt(i); return { attr: `data-i="${i}"`, name: houseName(nb), sub: lab(nb), icon: ic(nb) }; }), isRoom ? 10 : 8), { count: idxs.length, def: isRoom || idxs.length <= 4 }) : '';
    secs.push(isRoom ? relList(t('Adjacent rooms'), rel.rooms, nb => floorOf(nb), () => 'room') + relList(t('Enclosed by'), rel.elems, nb => ifcName(nb.c), nb => iconKeyOf(nb.c)) : relList(t('Encloses rooms'), rel.rooms, nb => floorOf(nb), () => 'room'));
    source = sourceChip(true, '');
  }
  // the readings of the thing, live, right under the header (readings.js panel): value, level, band bar, sparkline; it follows the page's events while this thing stays shown
  let readSec = '';
  { const rdId = surface ? null : pick ? (th ? th.id : sel.id) : sel.n;
    if (rdId && app.readings && app.readings.panel && app.readings.has(rdId)) { try { const p = app.readings.panel(rdId, { max: 5 }); if (p) { el._rd = p; readSec = sec(t('Readings'), '<div data-slot="readings"></div>', { count: p.count }); fills.push(['readings', p.el]); } } catch (e) { console.warn('[building] readings', e); } } }
  // the build-up and the materials of the element (materials section of the services file): filled when the Materials module has loaded
  let matSec = ''; const matId = surface ? null : pick ? sel.id : sel.n;
  { const M0 = app.systems && app.systems.materials; if (matId && M0 && M0.byElement && M0.byElement[matId]) matSec = sec(t('Material'), '<div data-slot="material"></div>', { def: true }); }
  const head = headHtml({ icon: icon0, title, orig, sub, chips, why: whyHtml, acts });
  const srcBody = `${source}${iri ? `<div class="ins-iri">${code(iri)}</div>` : ''}${iri ? `<div class="ins-src-act"><button class="btn sm" type="button" data-act="copy" title="${esc(t('Copy the IRI'))}">${icon('copy')}IRI</button>${sel.n || pick || surface ? `<button class="btn sm" type="button" data-act="turtle" title="${esc(t('Download the facts of this thing as Turtle'))}">${icon('download')}Turtle</button>` : ''}</div>` : ''}`;
  const srcSec = srcBody ? sec(t('Source'), srcBody, { def: false }) : '';
  const facts = iri ? sec(t('Facts'), '<div id="facts"><p class="note">' + esc(t('Opens the triples of this thing from the graph.')) + '</p></div>', { def: false, cls: 'facts-sec' }) : '';
  el.innerHTML = `<div class="ins ins-${curKind}"><div data-slot="crumbs"></div>${head}${readSec}${secs.join('')}${matSec}${more ? '<div class="x"></div>' : ''}${srcSec}${facts}</div>`;
  if (crumbRow0) el.querySelector('[data-slot="crumbs"]').replaceWith(crumbRow0); else el.querySelector('[data-slot="crumbs"]').remove();
  for (const [name, node] of fills) { const s = el.querySelector(`[data-slot="${name}"]`); if (s && node) s.replaceWith(node); }
  watchEyes(el);
  if (matSec && app.loadMaterials) app.loadMaterials().then(u => { const slot = el.querySelector('[data-slot="material"]'), n = slot && u.sectionFor(matId); if (n && el._ins && el._ins.id === matId) slot.replaceWith(n); else if (slot && !n) slot.closest('details.sec').remove(); }).catch(() => {});
  // providers of other modules (rows of the energy system, the stop valve ...)
  if (more && (pick || sel.n)) {
    const slot = el.querySelector('.x'), holder = document.createElement('div'); holder.className = 'ins-more';
    const thing = pick ? { id: sel.id, kind: 'pickable', object: sel.obj, meta: sel.meta, label: sel.l } : { id: sel.n, kind: sel.k === 'Space' ? 'room' : 'element', node: sel, object: app.meshByGuid.get(sel.n), label: sel.l };
    for (const fn of providers) { try { const out = fn(thing); if (out == null || out === '') continue; if (typeof out === 'string') holder.insertAdjacentHTML('beforeend', out); else if (out instanceof Node) holder.append(out); else if (Array.isArray(out)) out.forEach(x => { if (x instanceof Node) holder.append(x); else if (x) holder.insertAdjacentHTML('beforeend', String(x)); }); } catch (e) { console.error('[building] info provider failed', e); } }
    if (slot) { if (holder.childNodes.length) slot.replaceWith(holder); else slot.remove(); }
  }
  // the variable controls
  const vbox = el.querySelector('[data-vars]');
  if (vbox) { const id = surface ? surface.id : pick ? sel.id : sel.n; renderVars(vbox, varItems.map(x => ({ ...x, id }))); }
  // state buttons
  el.querySelectorAll('[data-st]').forEach(b => b.onclick = () => { const id = b.dataset.sid || sel.n; if (b.dataset.sid && app.svc && app.svc.has(id)) { try { app.svc.setState(id, b.dataset.st); } catch (e) { notify(String(e.message || e)); } } else app.setState(id, b.dataset.st); });
  el.querySelectorAll('details.sec').forEach(d => d.addEventListener('toggle', () => { openMap()[d.dataset.k] = d.open; saveUi(); if (d.classList.contains('facts-sec') && d.open) loadFacts(el, iri); }));
  const sc = el.closest('.pane-body'); if (sc && (!el._ins || el._ins.id !== id0)) sc.scrollTop = 0;   // a new thing starts at the top; a refresh of the same one stays where it is
  el._ins = { iri, title, select, nodeAt, id: id0 };
  const f = el.querySelector('details.facts-sec[open]'); if (f) loadFacts(el, iri);
  syncHist();
}

// ---------- events: one listener for all renders ----------
function copyText(text, msg) {
  const done = () => notify(msg || t('Copied: {id}', { id: text }));
  try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(done, () => notify(text)); return; } } catch { /* fall through */ }
  notify(text);
}
export function bindInspector(el) {
  injectPathCss(); injectCss();
  el.addEventListener('click', e => {
    const c = el._ins; if (!c) return;
    const a = e.target.closest('[data-go],[data-i],[data-surf],[data-trace],[data-rm],[data-act],[data-copy],[data-more-rel]'); if (!a || !el.contains(a)) return;
    if (a.dataset.moreRel != null) { const box = a.closest('.rels'); box.querySelectorAll('[data-extra]').forEach(b => { b.hidden = false; }); a.remove(); return; }
    if (a.dataset.copy) { copyText(a.dataset.copy); return; }
    if (a.dataset.i != null) c.select(c.nodeAt(+a.dataset.i)); else if (a.dataset.surf) inspectSurface(a.dataset.surf);
    else if (a.dataset.go) { try { c.select(a.dataset.go); } catch { app.notify(t('Not a thing in the 3D model: {id}', { id: a.dataset.go })); } }
    else if (a.dataset.trace) { try { app.structure.tracePath(a.dataset.trace, a.dataset.dir || 'down'); } catch (err) { app.notify(String(err.message || err)); } }
    else if (a.dataset.rm) { try { const k = a.dataset.rm; app.structure.stateOf(k) === 'removed' ? app.structure.restore(k) : app.structure.remove(k); app.refreshInfo(); } catch (err) { app.notify(String(err.message || err)); } }
    else if (a.dataset.act === 'graph') showInGraph(c.iri);
    else if (a.dataset.act === 'copy') { navigator.clipboard && navigator.clipboard.writeText(c.iri).then(() => app.notify(t('IRI copied')), () => app.notify(c.iri)); }
    else if (a.dataset.act === 'turtle') exportTurtle(c.iri, c.title);
    else if (a.dataset.act === 'thing') { try { const x = actionsFor(a.dataset.id).find(v => v.id === a.dataset.verb); if (x) { x.run(); if (app.refreshInfo) app.refreshInfo(); } } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'tv') { try { const x = app.tv.actions(a.dataset.id).find(v => v.id === a.dataset.verb); if (x) { x.run(); if (app.refreshInfo) app.refreshInfo(); } } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'toggle') { try { app.setState(a.dataset.id, a.dataset.next); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'trace') { try { const svc = app.svc; if (a.getAttribute('aria-pressed') === 'true') svc.clearTrace(); else svc.showTrace(a.dataset.id); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'loadpath') { try { if (a.getAttribute('aria-pressed') === 'true') app.structure.clearPath(); else app.structure.tracePath(a.dataset.id, 'down'); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'cleartrace') { try { app.svc.clearTrace(); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'clearpath') { try { app.structure.clearPath(); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'eye') { const id = a.dataset.id; if (a.classList.contains('pv-eye')) { try { c.select(id, { focus: false }); } catch { /* not selectable */ } } viewIt(id); }
    else if (a.dataset.act === 'readings') { try { const r = a.getBoundingClientRect(); app.readings.open(a.dataset.id, { beside: (a.closest('#inspector') || a).getBoundingClientRect(), y: Math.max(48, r.top - 60) }); } catch (err) { notify(String(err.message || err)); } }
    else if (a.dataset.act === 'focus') { try { const id = a.dataset.id, n = app.nodeByGuid.get(id), th = app.svc && app.svc.thingFor(id); const obj = n ? app.meshByGuid.get(id) : th && th.obj ? th.obj : null; if (obj) app.focus(obj); } catch (err) { notify(String(err.message || err)); } }
  });
  el.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('li[tabindex]')) { e.preventDefault(); e.target.click(); } });
  // G (go to it): the thing shown, or the step of a path that has the focus; the eye's tooltip follows the camera mode
  el.addEventListener('keydown', e => {
    if ((e.key !== 'g' && e.key !== 'G') || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input,textarea,select,[contenteditable]')) return;
    const row = e.target.closest && e.target.closest('[data-pid]'), c = el._ins, id = row ? row.dataset.pid : c && c.id; if (!id) return;
    e.preventDefault(); e.stopPropagation();
    if (row) { try { c.select(id, { focus: false }); } catch { /* not selectable */ } }
    viewIt(id);
  });
  app.on('mode', () => { el.querySelectorAll('.ins-eye,.pv-eye').forEach(b => { const l = eyeLabel(viewTargets(b.dataset.id)); b.title = l; b.setAttribute('aria-label', l); }); });
  // history: back and forward through what was selected (the two arrows in the header, Alt+Left and Alt+Right)
  const clear = document.getElementById('insClear');
  if (clear && !document.getElementById('insBack')) {
    const mk = (id, ic, label, f) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'ibtn'; b.id = id; b.title = label; b.setAttribute('aria-label', label); b.innerHTML = icon(ic); b.onclick = f; b.disabled = true; return b; };
    clear.before(mk('insBack', 'chevronLeft', t('Back'), () => stepHist(-1)), mk('insFwd', 'chevronRight', t('Forward'), () => stepHist(1)));
  }
  app.on('select', e => { if (e && e.id && !hist.nav) { if (hist.list[hist.at] !== e.id) { hist.list = hist.list.slice(0, hist.at + 1); hist.list.push(e.id); if (hist.list.length > 40) hist.list.shift(); hist.at = hist.list.length - 1; } } syncHist(); });
  document.addEventListener('keydown', e => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    const tg = e.target; if (tg && (tg.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(tg.tagName))) return;
    const insp = document.getElementById('inspector'); if (!insp || insp.hidden) return;
    const d = e.key === 'ArrowLeft' ? -1 : 1; if (hist.at + d < 0 || hist.at + d >= hist.list.length) return;
    e.preventDefault(); stepHist(d);
  });
}
function stepHist(d) {
  const i = hist.at + d; if (i < 0 || i >= hist.list.length) return;
  hist.at = i; hist.nav = true; try { app.select(hist.list[i]); } catch (e) { notify(String(e.message || e)); } finally { hist.nav = false; } syncHist();
}
function syncHist() {
  const b = document.getElementById('insBack'), f = document.getElementById('insFwd');
  if (b) b.disabled = hist.at <= 0; if (f) f.disabled = hist.at < 0 || hist.at >= hist.list.length - 1;
}
app.on && app.on('structurepath', p => { structPathOn = !!p; const s = app.selectedInfo && app.selectedInfo(); if (s && app.refreshInfo && structEls().some(e => (e.guid || e.id) === s.id)) app.refreshInfo(); });
// the readings module arrives a moment after the page is interactive: a thing already shown gets its readings then
app.on && app.on('readings-ready', () => { const el = document.getElementById('info'), s = app.selectedInfo && app.selectedInfo(); if (el && el._ins && !el._rd && s && el._ins.id === s.id && app.refreshInfo) app.refreshInfo(); });

export function showInGraph(iri, grouping) {
  if (!iri) return; app.shell.openTab('graph'); return app.graphTab ? app.graphTab.focus(iri, grouping) : import('./graph-tab.js').then(m => m.focusIri(iri, grouping));
}
async function loadFacts(el, iri) {
  const box = el.querySelector('#facts'); if (!box || box.dataset.iri === iri) return; box.dataset.iri = iri; box.innerHTML = '<p class="note">' + esc(t('Asking the graph…')) + '</p>';
  try {
    const { describeIri } = await import('./queries.js'); const d = await describeIri(iri);
    const row = (a, b) => `<tr><td>${esc(shortTerm(a))}</td><td>${esc(shortTerm(b))}</td></tr>`;
    box.innerHTML = `<table class="facts">${d.out.map(x => row(x.p, x.o)).join('')}</table>${d.in.length ? `<div class="svc-h">${esc(t('Pointing here'))} <span class="badge">${d.in.length}</span></div><table class="facts">${d.in.map(x => row(x.p, x.s)).join('')}</table>` : ''}<p class="note">${esc(t('{out} outgoing{cut}, {in} incoming. A DESCRIBE-like query on {src}.', { out: d.out.length, cut: d.truncated ? t(' (first 200)') : '', in: d.in.length, src: d.source }))}</p>`;
  } catch (e) { box.innerHTML = `<p class="note" style="color:var(--bad)">${esc(e.message || e)}</p>`; }
}
export async function exportTurtle(iri, name = 'thing') {
  try {
    const { describeIri, toTurtle } = await import('./queries.js'); const d = await describeIri(iri);
    const text = toTurtle(iri, d); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/turtle' })); a.download = String(name).replace(/[^\w.-]+/g, '_').slice(0, 40) + '.ttl'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    app.notify(t('Saved {n} facts as Turtle', { n: d.out.length + d.in.length }));
  } catch (e) { app.notify(t('Turtle export failed: {m}', { m: e.message || e })); }
}
// a surface is not a pickable of the 3D scene: show it in the inspector, and light up the element it belongs to
export function inspectSurface(id) {
  const s = app.systems && app.systems.thermal && app.systems.thermal.surfaces.find(x => x.id === id); if (!s) throw new Error('No surface "' + id + '".');
  app.inspectSurface = s; const el = document.getElementById('info');
  renderInspector(el, { surface: s }, app._inspDeps); app.shell.openInspector(); app.emit('inspect', { kind: 'surface', id });
  return s;
}
export { levelChip, levelOf, valueOf, defsAll };

// ---------- the look of the inspector (the page's tokens, one accent) ----------
let cssOn = false;
function injectCss() {
  if (cssOn || document.getElementById('inspectorStyle')) { cssOn = true; return; } cssOn = true;
  const st = document.createElement('style'); st.id = 'inspectorStyle';
  st.textContent = `
.ins{min-width:0;font-size:var(--fs-sm);color:var(--ink)}
.ins .crumbs{padding:var(--sp-2) var(--sp-3) 0}
.ins .ins-head{padding:var(--sp-2) var(--sp-3) var(--sp-3)}
.ins .ins-top{display:flex;gap:10px;align-items:flex-start}
.ins .ins-ico{flex:none;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:var(--r3);background:var(--accent-weak);color:var(--accent)}
.ins .ins-ico .ico{width:20px;height:20px}
.ins .ins-tt{min-width:0;flex:1}
.ins .ins-head .t{font-size:var(--fs-lg);font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.ins .ins-sub{font-size:var(--fs-xs);color:var(--dim);margin-top:1px;overflow-wrap:anywhere}
.ins .ins-chips{display:flex;flex-wrap:wrap;gap:var(--sp-1) 6px;margin-top:var(--sp-2)}
.ins .ins-chips:empty{display:none}
.ins .ins-chips .chip i{width:8px;height:8px}
.ins .ins-why{margin:var(--sp-2) 0 0;padding:4px 0 4px 8px;border-left:2px solid var(--bad);font-size:var(--fs-sm);line-height:1.4}.ins .ins-why.warn{border-left-color:var(--warn);color:var(--ink2)}
.ins .ins-act{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:var(--sp-2) 0 0}
.ins .ins-prim{gap:6px;font-weight:600;background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}.ins .ins-prim:hover{filter:brightness(1.08);background:var(--accent)}
.ins .ins-prim .ico{width:14px;height:14px}
.ins .ins-ab{border:1px solid var(--line);background:var(--s2);width:calc(var(--hit) - 2px);height:calc(var(--hit) - 2px)}.ins .ins-ab:hover{background:var(--s3);color:var(--ink);border-color:var(--line2)}
.ins .ins-ab[aria-pressed="true"]{background:var(--accent-weak);border-color:var(--accent);color:var(--accent)}.ins .ins-ab:disabled{opacity:.45}
.ins .ins-path{padding:var(--sp-3);border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--s1)}
.ins .pv-branch{margin:var(--sp-2) 0 0 20px}.ins .pv-branch .svc-h{margin:0 0 2px}
.ins .pv-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:var(--sp-2)}
.ins .sec>summary{padding-left:var(--sp-3)}
.ins .sec-b{padding:2px var(--sp-3) var(--sp-3)}
.ins .st-row{display:flex;align-items:center;gap:6px;margin:3px 0}
.ins .stnow{font-weight:600}
.ins .pgh{margin:var(--sp-2) 0 2px;font-size:var(--fs-xs);font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}.ins .pgh:first-child{margin-top:0}
.ins .props{display:grid;grid-template-columns:minmax(64px,38%) minmax(0,1fr) minmax(2ch,max-content);column-gap:6px;row-gap:3px;margin:0;align-items:baseline}
.ins .props dt{grid-column:1;color:var(--dim);margin:0;overflow-wrap:anywhere}
.ins .props dd{margin:0;min-width:0}
.ins .props dd.n{grid-column:2;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.ins .props dd.u{grid-column:3;color:var(--dim)}
.ins .props dd.t{grid-column:2/4;overflow-wrap:anywhere}
.ins .props dd.t.note{margin:0}
.ins .mono{display:inline-flex;align-items:center;gap:4px;max-width:100%}
.ins code{font-family:var(--mono);font-size:var(--fs-xs);overflow-wrap:anywhere;background:var(--code-bg);padding:1px 4px;border-radius:var(--r1)}
.ins .ins-cp{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;background:none;border:0;border-radius:var(--r1);color:var(--dim);cursor:pointer}
.ins .ins-cp:hover{background:var(--s3);color:var(--ink)}.ins .ins-cp .ico{width:13px;height:13px}
.ins .rels{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 2px}
.ins .rel{display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:24px;padding:0 8px 0 6px;background:var(--s2);border:1px solid var(--line);border-radius:99px;color:var(--ink);font:inherit;font-size:var(--fs-xs);cursor:pointer}
.ins .rel:hover{background:var(--s3);border-color:var(--line2)}.ins .rel:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.ins .rel[hidden]{display:none}
.ins .rel .ico{width:13px;height:13px;color:var(--ink2)}.ins .rel>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}.ins .rel em{font-style:normal;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ins .rel.more{color:var(--ink2);padding:0 10px;border-style:dashed}
.ins .svc-h{display:flex;align-items:center;gap:6px;margin:var(--sp-3) 0 2px}.ins .svc-h:first-child{margin-top:0}
.ins .ins-meter{height:4px;border-radius:2px;background:var(--s3);margin:2px 0 6px;overflow:hidden}.ins .ins-meter i{display:block;height:100%;background:var(--accent)}.ins .ins-meter i.hi{background:var(--warn)}
.ins .ins-rules{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--sp-2)}.ins .ins-rules .note{margin:2px 0 0}
.ins .ins-src{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;margin:0 0 var(--sp-2)}.ins .ins-src .note{margin:0;flex:1 1 140px}
.ins .ins-orig{margin:2px 0 0;font-size:var(--fs-xs,11px);color:var(--dim)}.ins .ins-orig code{font-size:11px}.ins .ins-iri{margin:0 0 var(--sp-2)}.ins .ins-src-act{display:flex;gap:6px;flex-wrap:wrap}
.ins .ins-more:not(:empty){border-top:1px solid var(--line)}
.ins .ins-more>.sec{margin:0 !important}
.ins .live-ok{color:var(--ok)}.ins .live-bad{color:var(--bad)}
.ins .svc-list li{padding:3px 4px}
.ins.ins-empty{padding:var(--sp-3)}.ins .ins-empty .empty,.ins.ins-empty .empty{padding:0 0 var(--sp-2)}
.ins .ins-tips{list-style:none;margin:0 0 var(--sp-3);padding:0;display:flex;flex-direction:column;gap:var(--sp-2);color:var(--ink2)}
.ins .ins-tips li{display:flex;gap:var(--sp-2);align-items:flex-start;line-height:1.4}.ins .ins-tips .ico{margin-top:2px;color:var(--dim)}
.ins kbd{font-family:var(--mono);font-size:var(--fs-xs);padding:0 5px;border:1px solid var(--line2);border-bottom-width:2px;border-radius:var(--r1);background:var(--s2);color:var(--ink)}
@media (pointer:coarse){.ins .rel{min-height:34px}.ins .ins-cp{width:32px;height:32px}}
.ins .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media (max-width:300px){.ins .props{grid-template-columns:minmax(56px,34%) minmax(0,1fr) minmax(2ch,max-content)}}
.ins .ins-eye{color:var(--accent)}
.ins .pv-step .pv-row{padding-right:34px}
.ins .pv-eye{position:absolute;right:4px;top:3px;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;padding:0;background:var(--s2);border:1px solid var(--line);border-radius:var(--r2);color:var(--accent);cursor:pointer;opacity:0}
.ins .pt-row>.pv-eye{position:static;flex:none;margin-left:2px}
.ins .pv-step:hover>.pv-eye,.ins .pv-step:focus-within>.pv-eye,.ins .pt-row:hover>.pv-eye,.ins .pt-row:focus-within>.pv-eye,.ins .pv-eye:focus-visible{opacity:1}
.ins .pv-eye:hover{background:var(--s3)}.ins .pv-eye:focus-visible{outline:2px solid var(--accent)}.ins .pv-eye .ico{width:14px;height:14px}
@media (hover:none){.ins .pv-eye{opacity:1}}
.ins .sec .rdp{padding-top:2px}
`;
  document.head.appendChild(st);
}
