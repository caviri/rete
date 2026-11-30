// The Scenarios tab: the overview of every scenario (cards, table, by room, by system), the result of the one that runs, and the door to the editor
// (scenario-editor.js). The model is scenarios.js (app.scenarios); this file only draws and listens.
//   cards     an icon and the colour of the category, the name and a line, a small plan of the two floors with the rooms tinted by how much of each is affected,
//             chips (things, systems, rooms, expectation), Run / Stop, Edit (Duplicate for a scenario of the data), the SPARQL
//   table     sortable columns, a filter, category chips, CSV
//   by room   each room and the scenarios that touch it;  by system   each system and the scenarios that touch it
// The impact of every scenario is computed once, lazily, in small chunks after the tab first opens (scenarios.js summary()); hovering a card lights its
// affected set in 3D without applying it.
import { app } from './app.js';
import { $, esc, shortTerm } from './shared.js';
import { icon, hasIcon } from './icons.js';
import { t, lang } from './i18n.js';
import { codeBlock } from './console.js';
import { nameOf, dn, houseName, nf, roomLabel, thingName, toResult, runSparql } from './queries.js';
import * as S from './scenarios.js';

const CSS = `
#tp-scenarios{min-height:0}#tp-scenarios.on{display:flex;flex-direction:column}
#tp-scenarios .scen-grid{grid-template-columns:minmax(0,1.5fr) minmax(0,1fr)}
#tp-scenarios .scen-grid.solo{grid-template-columns:minmax(0,1fr)}#tp-scenarios .scen-grid.solo .scen-out{display:none}
html[data-dock="right"] #tp-scenarios .scen-grid.solo{grid-template-rows:minmax(0,1fr)}
html[data-dock="right"] #tp-scenarios .scen-grid{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,58%) minmax(0,1fr)}
@media (max-width:760px){#tp-scenarios .scen-grid{display:block;overflow:auto}#tp-scenarios .scen-list{border-right:0;border-bottom:1px solid var(--line);overflow:visible}#tp-scenarios .scen-out{overflow:visible}}
.scv-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px}
.scv-seg{display:inline-flex;border:1px solid var(--line);border-radius:var(--r2);overflow:hidden}
.scv-seg button{background:var(--s2);color:var(--ink2);border:0;border-right:1px solid var(--line);padding:0 10px;min-height:calc(var(--hit) - 4px);font-size:var(--fs-sm)}
.scv-seg button:last-child{border-right:0}.scv-seg button:hover{background:var(--s3)}.scv-seg button[aria-pressed="true"]{background:var(--accent-weak);color:var(--ink);box-shadow:inset 0 -2px 0 var(--accent)}
.scv-bar .inp{flex:1 1 120px;min-width:90px}
.scv-cats{display:flex;flex-wrap:wrap;gap:5px;margin:0 0 8px}
.scv-cat{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:99px;background:var(--s2);border:1px solid var(--line);color:var(--ink2);font-size:var(--fs-xs);line-height:18px;cursor:pointer}
.scv-cat i{width:8px;height:8px;border-radius:50%;flex:none}.scv-cat:hover{border-color:var(--line2)}.scv-cat[aria-pressed="true"]{border-color:var(--accent);background:var(--accent-weak);color:var(--ink)}.scv-cat b{font-weight:600;font-variant-numeric:tabular-nums}
.sc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(228px,1fr));gap:8px}
.sc-card{position:relative;display:flex;flex-direction:column;gap:6px;padding:9px 10px 8px;background:var(--s2);border:1px solid var(--line);border-radius:var(--r3);min-width:0;border-left:3px solid var(--cat,var(--line2))}
.sc-card:hover,.sc-card:focus-within{border-color:var(--line2);border-left-color:var(--cat)}
.sc-card.on{border-color:var(--bad);border-left-color:var(--bad);background:var(--s3)}
.sc-head{display:flex;gap:8px;align-items:flex-start;min-height:42px}
.sc-ico{flex:none;width:26px;height:26px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--cat) 22%,var(--s1));color:var(--cat);border:1px solid color-mix(in srgb,var(--cat) 45%,transparent)}
.sc-ico svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.sc-name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-weight:600;font-size:var(--fs-md);line-height:1.25;color:var(--ink);overflow-wrap:anywhere}
.sc-cat{display:block;font-size:var(--fs-xs);color:var(--dim)}
.sc-desc{margin:0;font-size:var(--fs-xs);line-height:1.4;color:var(--ink2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.8em}
.sc-plan{border:1px solid var(--line);border-radius:var(--r2);background:var(--code-bg);padding:3px}
.sc-plan svg{display:block;width:100%;height:auto;max-height:72px}
.sc-plan path{stroke:var(--line2);stroke-width:.05;fill:var(--s3);vector-effect:non-scaling-stroke}
.sc-plan .g{fill:none;stroke:var(--line);stroke-dasharray:.25 .25;stroke-width:.04}
.sc-chips{display:flex;flex-wrap:wrap;gap:4px;min-height:19px}
.sc-chips .chip b{font-variant-numeric:tabular-nums}
.sc-chips .chip.ok{color:var(--ok)}.sc-chips .chip.no{color:var(--bad)}
.sc-act{display:flex;flex-wrap:wrap;gap:4px;margin-top:auto}
.sc-act .btn{flex:1 1 auto}
.sc-card .scen-btn{display:inline-flex;width:auto;margin:0;text-align:center;justify-content:center;align-items:center;gap:5px;flex:2 1 70px;min-height:calc(var(--hit) - 6px);padding:0 var(--sp-2);font-weight:600}
.sc-card .scen-btn.on{background:var(--bad);border-color:var(--bad);color:#fff}
.sc-card .scen-btn svg{width:12px;height:12px}
.sc-tag{position:absolute;top:6px;right:8px;font-size:10px;padding:0 6px;border-radius:99px;background:var(--accent-weak);color:var(--ink2);line-height:15px}
.sc-bars{display:flex;height:9px;min-width:60px;border-radius:3px;overflow:hidden;background:var(--s3)}
.sc-bars i{display:block;height:100%}
.sc-tbl{width:100%}.sc-tbl td,.sc-tbl th{white-space:nowrap}.sc-tbl td.w{white-space:normal;min-width:130px}
.sc-tbl tbody tr{cursor:pointer}.sc-tbl tbody tr:focus{outline:2px solid var(--accent);outline-offset:-2px}.sc-tbl tr.on td{background:var(--accent-weak)}
.sc-tbl td.num,.sc-tbl th.num{text-align:right}
.sc-grp{margin:4px 0}.sc-grp summary{display:flex;gap:8px;align-items:center;cursor:pointer;padding:3px 0}.sc-grp summary i{width:9px;height:9px;border-radius:50%;flex:none}
.sc-row{display:flex;gap:6px;align-items:center;padding:2px 0 2px 16px;font-size:var(--fs-sm)}.sc-row .scen-btn{flex:1;margin:0;display:flex;justify-content:space-between;gap:8px;min-width:0}.sc-row .scen-btn span{overflow:hidden;text-overflow:ellipsis}
.sc-empty{padding:18px 6px;color:var(--dim);text-align:center}
.sc-pend{opacity:.55}
.sc-exp{margin:6px 0}.sc-exp ul{margin:2px 0 0;padding-left:16px}.sc-exp li{cursor:pointer}.sc-exp li:hover{text-decoration:underline}
.scv-ed{flex:1;min-height:0;overflow:auto}
`;
if (typeof document !== 'undefined' && !document.getElementById('scv-css')) { const st = document.createElement('style'); st.id = 'scv-css'; st.textContent = CSS; document.head.appendChild(st); }

const CAT_ICON = { electrical: 'bolt', water: 'cloud', climate: 'thermal', network: 'graph', structure: 'layers', weather: 'sun', energy: 'plug', mixed: 'services' };
const VIEWS = [['cards', 'Cards'], ['table', 'Table'], ['room', 'By room'], ['system', 'By system']];
const PREF = 'reteBuilding.scenarioView.v1';
const loadPref = () => { try { return JSON.parse(localStorage.getItem(PREF) || '{}') || {}; } catch { return {}; } };
const savePref = p => { try { localStorage.setItem(PREF, JSON.stringify(p)); } catch { /* private window */ } };
let mounted = null;

export function initScenarioView(svc) {
  if (mounted) return mounted;
  const data = svc.data, A = app.scenarios, tp = $('tp-scenarios'), pref = loadPref();
  const vs = { view: VIEWS.some(v => v[0] === pref.view) ? pref.view : 'cards', cat: '', q: '', sort: { k: 'name', dir: 1 } };
  const sysColor = id => (svc.sys.get(id) || {}).color || '#8895aa';
  const roomName = r => roomLabel(r);
  const expCache = new Map(), seen = new Set();

  tp.innerHTML = `<div class="scen-grid" id="scenGrid"><div class="scen-list" id="scenList" role="group" aria-label="${esc(t('Scenarios'))}"></div><div class="scen-out" id="scenOut"><p class="muted">${esc(t('Switch something off or remove a wall, and see what is affected. The answer is also a SPARQL query on the graph.'))}</p></div></div><div class="scv-ed" id="scvEd" hidden></div>`;
  const list = $('scenList');
  list.innerHTML = `<div class="scv-bar"><div class="scv-seg" role="group" aria-label="${esc(t('View'))}">${VIEWS.map(([v, l]) => `<button type="button" data-view="${v}" aria-pressed="${v === vs.view}">${esc(t(l))}</button>`).join('')}</div>
    <input class="inp" id="scvFilter" type="search" placeholder="${esc(t('Filter scenarios'))}" aria-label="${esc(t('Filter scenarios'))}"></div>
    <div class="scv-bar"><button class="btn sm primary" type="button" id="scvNew">${esc(t('New scenario'))}</button><button class="btn sm" type="button" id="scvRec" title="${esc(t('Record what you do in the page as a new scenario'))}">${esc(t('Record'))}</button><button class="btn sm" type="button" id="scvImp">${esc(t('Import'))}</button><button class="btn sm" type="button" id="scenReset">${esc(t('Reset all states'))}</button><button class="btn sm" type="button" id="scvCsv" title="${esc(t('Copy the table as CSV'))}">CSV</button><input type="file" id="scvFile" accept=".json,.ttl,.scenario.json" hidden></div>
    <div class="scv-cats" id="scvCats" role="group" aria-label="${esc(t('Category'))}"></div><div id="scvBody"></div>`;
  const body = $('scvBody');

  // ---------- what the cards need
  const docs = () => A.list();
  const sum = d => A.summary(d);
  const catColor = d => S.catOf(d).color;
  const matches = d => {
    if (vs.cat === 'mine' ? d.source !== 'mine' : vs.cat && S.docCategory(d) !== vs.cat) return false;
    const q = vs.q.trim().toLowerCase(); if (!q) return true;
    return [S.docName(d), S.docDesc(d), d.id, t(S.catOf(d).label)].some(x => String(x || '').toLowerCase().includes(q));
  };
  const causeText = d => {
    const st = d.steps || []; if (!st.length) return '—';
    const one = s => {
      if (s.param) return s.param.weather ? t('weather {x}', { x: S.presetName(s.param.weather.preset || 'custom') }) : s.param.time ? t('time {x}', { x: s.param.time.date + ' ' + s.param.time.time }) : t('energy what-if');
      const state = dn('stateValues', s.set && s.set.state, s.set && s.set.state), ids = (s.select && s.select.ids) || [];
      if (s.select && s.select.sparql != null) return t('query → {state}', { state });
      return (ids.length === 1 ? (S.thingMeta(ids[0]) ? S.thingMeta(ids[0]).label.split(',')[0] : ids[0]) : t('{n} things', { n: ids.length })) + ' → ' + state;
    };
    return st.length > 2 ? one(st[0]) + ' ' + t('+ {n} more', { n: st.length - 1 }) : st.map(one).join(' · ');
  };
  const expOf = d => { if (!(d.expect && d.expect.shaclTurtle && d.expect.shaclTurtle.trim())) return null; const hit = expCache.get(d.id); return hit && hit.sig === JSON.stringify([d.steps, d.expect.shaclTurtle, A.active() && A.active().id === d.id]) ? hit.r : undefined; };
  async function loadExp(d) {
    if (!(d.expect && d.expect.shaclTurtle && d.expect.shaclTurtle.trim())) return;
    const sig = JSON.stringify([d.steps, d.expect.shaclTurtle, A.active() && A.active().id === d.id]); const hit = expCache.get(d.id); if (hit && hit.sig === sig) return;
    try { const r = await A.expect(d.id); expCache.set(d.id, { sig, r }); } catch (e) { expCache.set(d.id, { sig, r: { error: String(e.message || e) } }); }
    render();
  }
  const expChip = d => {
    const e = expOf(d); if (e === null) return ''; if (e === undefined) return `<span class="chip sc-pend">${esc(t('Checking…'))}</span>`;
    if (e.error) return `<span class="chip no" title="${esc(e.error)}">✗ ${esc(t('error'))}</span>`;
    if (e.skipped) return '';
    return e.conforms ? `<span class="chip ok">✓ ${esc(t('Holds'))}</span>` : `<span class="chip no">✗ ${esc(e.count === 1 ? t('{n} violation', { n: e.count }) : t('{n} violations', { n: e.count }))}</span>`;
  };
  const expText = d => { const e = expOf(d); return e == null || e.skipped ? '' : e.error ? t('error') : e.conforms ? '✓' : '✗ ' + e.count; };

  // ---------- the plan of the two floors
  const rooms = data.rooms, ext = (() => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const r of rooms) for (const [x, y] of r.polygon) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } return { x0, y0, x1, y1 }; })();
  const storeys = [...new Set(rooms.map(r => r.storey))].sort((a, b) => a - b);
  const planSvg = s => {
    const W = ext.x1 - ext.x0, H = ext.y1 - ext.y0, gap = W * 0.14, fr = (s && s.roomFrac) || {}, m = 0.3;
    const paths = rooms.map(r => {
      const ox = storeys.indexOf(r.storey) * (W + gap), f = fr[r.label] || 0;
      const d = 'M' + r.polygon.map(([x, y]) => (x - ext.x0 + ox).toFixed(2) + ' ' + (ext.y1 - y).toFixed(2)).join('L') + 'Z';
      const pct = f ? Math.round(30 + 65 * f) : 0;
      return `<path d="${d}"${f ? ` style="fill:color-mix(in srgb,#ff5a5a ${pct}%,var(--s3))"` : ''}><title>${esc(roomName(r.label))}${f ? ' · ' + Math.round(f * 100) + '%' : ''}</title></path>`;
    }).join('');
    const ghost = storeys.slice(1).map((_, i) => `<rect class="g" x="${(i + 1) * (W + gap)}" y="0" width="${W}" height="${H}"/>`).join('');
    return `<svg viewBox="${-m} ${-m} ${storeys.length * W + (storeys.length - 1) * gap + 2 * m} ${H + 2 * m}" role="img" aria-label="${esc(t('Plan of the floors with the affected rooms tinted'))}" preserveAspectRatio="xMidYMid meet">${ghost}${paths}</svg>`;
  };
  const sysChips = s => {
    const ent = Object.entries(s.bySystem).sort((a, b) => b[1] - a[1]), top = ent.slice(0, 3);
    return top.map(([id, n]) => `<span class="chip" title="${esc(S.systemName(id))}"><i style="background:${sysColor(id)}"></i>${esc(S.systemName(id))} <b>${n}</b></span>`).join('') + (ent.length > 3 ? `<span class="chip">+${ent.length - 3}</span>` : '');
  };

  // ---------- views
  const runBtn = (d, sm) => { const on = isOn(d.id); return `<button type="button" class="btn${sm ? ' sm' : ''} scen-btn${on ? ' on' : ''}" data-id="${esc(d.id)}" data-kind="${esc(d.kind || 'supply')}" aria-pressed="${on}">${on ? esc(t('Stop')) : icon('play') + esc(t('Run'))}</button>`; };
  const isOn = id => { const a = A.active(); return !!a && a.id === id; };
  const visible = () => docs().filter(matches);
  const card = d => {
    const s = sum(d), cat = S.catOf(d), on = isOn(d.id), ic = CAT_ICON[cat.id] && hasIcon(CAT_ICON[cat.id]) ? CAT_ICON[cat.id] : 'bolt';
    const chips = s ? `<span class="chip"><b>${nf(s.things)}</b> ${esc(s.things === 1 ? t('thing') : t('things'))}</span><span class="chip"><b>${s.systems.length}</b> ${esc(s.systems.length === 1 ? t('system') : t('systems'))}</span><span class="chip"><b>${s.rooms.length}</b> ${esc(s.rooms.length === 1 ? t('room') : t('rooms'))}</span>${s.params ? `<span class="chip">${esc(t('+ {n} settings', { n: s.params }))}</span>` : ''}` : `<span class="chip sc-pend">${esc(S.hasQuery(d) ? t('Needs the graph…') : t('Counting…'))}</span>`;
    return `<article class="sc-card${on ? ' on' : ''}" data-id="${esc(d.id)}" style="--cat:${cat.color}" aria-label="${esc(S.docName(d))}">
      ${d.source === 'mine' ? `<span class="sc-tag">${esc(t('Mine'))}</span>` : ''}
      <div class="sc-head"><span class="sc-ico">${icon(ic)}</span><div><span class="sc-name">${esc(S.docName(d))}</span><span class="sc-cat">${esc(t(cat.label))}</span></div></div>
      <p class="sc-desc">${esc(S.docDesc(d))}</p><div class="sc-plan">${planSvg(s)}</div>
      <div class="sc-chips">${chips}${sysChips(s || { bySystem: {} })}${expChip(d)}</div>
      <div class="sc-act">${runBtn(d)}<button type="button" class="btn sm" data-act="${d.source === 'mine' ? 'edit' : 'dup'}" data-id="${esc(d.id)}">${esc(d.source === 'mine' ? t('Edit') : t('Duplicate'))}</button><button type="button" class="btn sm" data-act="sparql" data-id="${esc(d.id)}" aria-label="${esc(t('Show the SPARQL'))}">SPARQL</button></div></article>`;
  };
  const cardsView = () => {
    let ds = visible(); if (!ds.length) return `<p class="sc-empty">${esc(t('No scenario matches.'))}</p>`;
    const act = A.active(), first = d => (act && act.id === d.id ? 0 : 1);
    ds = ds.slice().sort((a, b) => first(a) - first(b) || (a.source === b.source ? 0 : a.source === 'mine' ? -1 : 1));
    const mineN = ds.filter(d => d.source === 'mine').length;
    if (mineN && mineN < ds.length) return `<div class="svc-h">${esc(t('My scenarios'))} (${mineN})</div><div class="sc-grid">${ds.filter(d => d.source === 'mine' || (act && act.id === d.id)).map(card).join('')}</div><div class="svc-h">${esc(t('Scenarios of the data'))} (${ds.length - mineN})</div><div class="sc-grid">${ds.filter(d => d.source !== 'mine' && !(act && act.id === d.id)).map(card).join('')}</div>`;
    return `<div class="sc-grid">${ds.map(card).join('')}</div>`;
  };
  const COLS = [['name', 'Name', d => S.docName(d).toLowerCase()], ['cat', 'Category', d => t(S.catOf(d).label)], ['cause', 'Cause', d => causeText(d)], ['things', 'Things', d => (sum(d) || {}).things ?? -1, 'num'], ['sys', 'By system', d => (sum(d) || { systems: [] }).systems.length, 'num'], ['rooms', 'Rooms', d => (sum(d) || { rooms: [] }).rooms.length, 'num'], ['exp', 'Expectation', d => expText(d)], ['src', 'Source', d => d.source]];
  const sortedDocs = () => { const c = COLS.find(x => x[0] === vs.sort.k) || COLS[0]; return visible().sort((a, b) => { const x = c[2](a), y = c[2](b); return vs.sort.dir * (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), lang)); }); };
  const barsHtml = s => { if (!s) return ''; const tot = Math.max(1, Object.values(s.bySystem).reduce((a, b) => a + b, 0)); return `<div class="sc-bars" title="${esc(Object.entries(s.bySystem).map(([i, n]) => S.systemName(i) + ' ' + n).join(', '))}">${Object.entries(s.bySystem).filter(([, n]) => n).map(([i, n]) => `<i style="width:${(100 * n / tot).toFixed(1)}%;background:${sysColor(i)}"></i>`).join('')}</div>`; };
  const tableView = () => {
    const ds = sortedDocs(); if (!ds.length) return `<p class="sc-empty">${esc(t('No scenario matches.'))}</p>`;
    return `<div style="overflow:auto"><table class="tbl sc-tbl" id="scvTable"><thead><tr>${COLS.map(([k, h, , cls]) => `<th data-k="${k}" class="${cls || ''}" tabindex="0" role="columnheader" aria-sort="${vs.sort.k === k ? (vs.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">${esc(t(h))}</th>`).join('')}<th></th></tr></thead><tbody>${ds.map(d => { const s = sum(d), on = isOn(d.id), cat = S.catOf(d);
      return `<tr tabindex="0" data-id="${esc(d.id)}" class="${on ? 'on' : ''}"><td class="w"><b>${esc(S.docName(d))}</b></td><td><span class="chip"><i style="background:${cat.color}"></i>${esc(t(cat.label))}</span></td><td class="w">${esc(causeText(d))}</td><td class="num">${s ? nf(s.things) : '…'}</td><td>${barsHtml(s)}</td><td class="num">${s ? s.rooms.length : '…'}</td><td>${esc(expText(d))}</td><td>${esc(d.source === 'mine' ? t('Mine') : t('Data'))}</td><td>${runBtn(d, true)}</td></tr>`; }).join('')}</tbody></table></div>`;
  };
  const groupView = by => {
    const ds = visible(); const keys = by === 'room' ? rooms.slice().sort((a, b) => a.storey - b.storey || a.label.localeCompare(b.label)).map(r => r.label) : svc.sysList.map(s => s.id);
    const out = [];
    for (const k of keys) {
      const rows = ds.map(d => { const s = sum(d); if (!s) return null; const n = by === 'room' ? s.byRoom[k] : s.bySystem[k]; return n == null ? null : { d, n }; }).filter(Boolean).sort((a, b) => b.n - a.n);
      if (!rows.length) continue;
      out.push(`<details class="sc-grp" open><summary><i style="background:${by === 'system' ? sysColor(k) : 'var(--accent)'}"></i><b>${esc(by === 'room' ? roomName(k) : S.systemName(k))}</b><span class="badge">${rows.length}</span></summary>${rows.map(({ d, n }) => `<div class="sc-row"><button type="button" class="btn scen-btn${isOn(d.id) ? ' on' : ''}" data-id="${esc(d.id)}" aria-pressed="${isOn(d.id)}"><span>${esc(S.docName(d))}</span><small>${esc(t('{n} things', { n })) }</small></button></div>`).join('')}</details>`);
    }
    return out.length ? out.join('') : `<p class="sc-empty">${esc(docs().some(d => !sum(d)) ? t('Counting…') : t('No scenario matches.'))}</p>`;
  };
  function drawCats() {
    const ds = docs(), mineN = ds.filter(d => d.source === 'mine').length;
    $('scvCats').innerHTML = `<button type="button" class="scv-cat" data-cat="" aria-pressed="${vs.cat === ''}">${esc(t('All'))} <b>${ds.length}</b></button>` + S.CATS.map(c => ({ c, n: ds.filter(d => S.docCategory(d) === c.id).length })).filter(x => x.n).map(({ c, n }) => `<button type="button" class="scv-cat" data-cat="${c.id}" aria-pressed="${vs.cat === c.id}"><i style="background:${c.color}"></i>${esc(t(c.label))} <b>${n}</b></button>`).join('') + (mineN ? `<button type="button" class="scv-cat" data-cat="mine" aria-pressed="${vs.cat === 'mine'}">${esc(t('Mine'))} <b>${mineN}</b></button>` : '');
  }
  let rq = 0;
  function render() {
    if (rq) return; rq = requestAnimationFrame(() => {
      rq = 0; const keep = document.activeElement && document.activeElement.closest && document.activeElement.closest('#scvBody'), fid = keep && keep.dataset ? keep.dataset.id : null, ftag = keep ? keep.tagName : null;
      drawCats(); const scroll = list.scrollTop;
      body.innerHTML = vs.view === 'cards' ? cardsView() : vs.view === 'table' ? tableView() : groupView(vs.view);
      list.scrollTop = scroll;
      if (fid && ftag === 'TR') { const r = body.querySelector(`tr[data-id="${CSS.escape(fid)}"]`); if (r) r.focus({ preventScroll: true }); }
      list.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === vs.view)));
    });
  }

  // ---------- precompute: every scenario's impact, in small chunks, off the first frame
  let pre = null;
  const precompute = () => pre || (pre = (async () => {
    const todo = docs().filter(d => !sum(d)), idle = () => new Promise(r => setTimeout(r, 0));
    let n = 0; for (const d of docs()) { try { if (S.hasQuery(d)) await S.summaryAsync(d); else sum(d); } catch { /* an error shows when the scenario is opened */ } if (++n % 4 === 0) { render(); await idle(); } }
    render(); for (const d of docs()) await loadExp(d).catch(() => {});
    pre = null; return todo.length;
  })());

  // ---------- actions
  const toggle = async id => {
    try { if (isOn(id)) { A.stop(); } else { A.clearPreview(); await A.run(id); } } catch (e) { app.notify(String(e.message || e)); }
  };
  const showSparql = id => { const d = A.get(id), sc = d && d._data; const q = sc ? sc.sparql : (A.active() && A.active().id === id ? A.active().result.sparql : null); app.shell.openTab('scenarios'); solo(false); const out = $('scenOut'); out.innerHTML = `<div class="svc-h" style="margin-top:0">${esc(S.docName(d))}</div>${q ? codeBlock(q, { pretty: true, label: t('The SPARQL for this') }) : `<p class="muted">${esc(t('This scenario has no SPARQL over the supply links: run it to see one.'))}</p>`}`; };
  list.addEventListener('click', async e => {
    const seg = e.target.closest('[data-view]'); if (seg) { vs.view = seg.dataset.view; savePref({ view: vs.view }); render(); return; }
    const cat = e.target.closest('[data-cat]'); if (cat) { vs.cat = cat.dataset.cat; render(); return; }
    const th = e.target.closest('th[data-k]'); if (th) { const k = th.dataset.k; vs.sort = vs.sort.k === k ? { k, dir: -vs.sort.dir } : { k, dir: 1 }; render(); return; }
    const act = e.target.closest('[data-act]');
    if (act) { const id = act.dataset.id; if (act.dataset.act === 'sparql') showSparql(id); else if (act.dataset.act === 'edit') edit(id); else if (act.dataset.act === 'dup') { const c = A.duplicate(id); edit(null, { doc: c }); } return; }
    const b = e.target.closest('.scen-btn'); if (b) { toggle(b.dataset.id); return; }
    const row = e.target.closest('tr[data-id]'); if (row) toggle(row.dataset.id);
  });
  list.addEventListener('keydown', e => {
    const row = e.target.closest && e.target.closest('tr[data-id]'); if (!row || e.target.closest('button')) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(row.dataset.id); }
    else if (e.key === 'e') { const d = A.get(row.dataset.id); if (d && d.source === 'mine') edit(d.id); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const rs = [...body.querySelectorAll('tbody tr')], i = rs.indexOf(row), n = rs[i + (e.key === 'ArrowDown' ? 1 : -1)]; if (n) n.focus(); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); const rs = body.querySelectorAll('tbody tr'); (e.key === 'Home' ? rs[0] : rs[rs.length - 1]).focus(); }
  });
  list.addEventListener('keydown', e => { const th = e.target.closest && e.target.closest('th[data-k]'); if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); th.click(); } });
  $('scvFilter').oninput = e => { vs.q = e.target.value; render(); };
  $('scenReset').onclick = () => { A.reset(); };
  $('scvNew').onclick = () => edit(null);
  $('scvRec').onclick = () => edit(null, { record: true });
  $('scvImp').onclick = () => $('scvFile').click();
  $('scvFile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { const d = A.import(await f.text(), f.name); edit(null, { doc: d, imported: true }); } catch (err) { app.notify(String(err.message || err)); } };
  $('scvCsv').onclick = async () => {
    const q = v => { v = String(v ?? ''); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }, ds = sortedDocs();
    const csv = [[t('Name'), t('Category'), t('Cause'), t('Things'), t('By system'), t('Rooms'), t('Expectation'), t('Source')].map(q).join(','), ...ds.map(d => { const s = sum(d) || {}; return [S.docName(d), t(S.catOf(d).label), causeText(d), s.things ?? '', Object.entries(s.bySystem || {}).map(([i, n]) => S.systemName(i) + ':' + n).join(' '), (s.rooms || []).length, expText(d), d.source].map(q).join(','); })].join('\n');
    try { await navigator.clipboard.writeText(csv); app.notify(t('CSV copied')); } catch { app.notify(t('Could not copy to the clipboard')); }
  };
  // hover or focus: the affected set in 3D, nothing applied
  let hov = null, hovTok = 0;
  const over = e => { const c = e.target.closest('.sc-card, tr[data-id], .sc-row'); const id = c ? (c.dataset.id || (c.querySelector('[data-id]') || {}).dataset.id) : null; if (id === hov) return; hov = id; const tok = ++hovTok; if (!id) { A.clearPreview(); return; } setTimeout(() => { if (tok === hovTok && hov === id && !isOn(id)) A.preview(id).catch(() => {}); }, 90); };
  list.addEventListener('mouseover', over); list.addEventListener('focusin', over);
  list.addEventListener('mouseleave', () => { hov = null; hovTok++; A.clearPreview(); }); list.addEventListener('focusout', e => { if (!list.contains(e.relatedTarget)) { hov = null; hovTok++; A.clearPreview(); } });

  // ---------- the editor
  const edit = async (id, o) => (await import('./scenario-editor.js')).openEditor(id, o);

  // ---------- the result of the scenario that runs
  const out = () => $('scenOut');
  const solo = on => $('scenGrid').classList.toggle('solo', on);
  async function showResult(r) {
    const mineDoc = r.source === 'mine' ? A.get(r.id) : null, sc0 = data.scenarios.find(x => x.id === r.id) || {}, structural = r.kind === 'structure';
    const groups = svc.byRoom(r.affected), rLabel = mineDoc ? S.docName(mineDoc) : lang === 'en' ? r.label : nameOf(sc0, r.label), rDesc = mineDoc ? S.docDesc(mineDoc) : lang === 'en' ? r.description : S.docDesc(A.get(r.id) || { description: r.description });
    const offNames = r.off.map(id => { const x = svc.thingFor(id), n = app.nodeByGuid.get(id); return x ? nameOf(x.d) : n ? houseName(n) : (S.thingMeta(id) || {}).label || id; });
    const verdict = (ok, yes, no) => `<span class="${ok ? 'scen-ok' : 'scen-no'}">${esc(ok ? yes : no)}</span>`;
    const o = out(), d = A.get(r.id); solo(false);
    o.innerHTML = `<div class="svc-h" style="margin-top:0">${esc(rLabel)}</div><div class="muted" style="font-size:12px;margin-bottom:4px">${esc(rDesc)}</div>
      <div class="kv"><b>${esc(structural ? t('Removed') : t('Switched off'))}:</b> ${esc(offNames.join(', ') || '—')}</div>
      <div class="kv"><b>${esc(t('Affected'))}:</b> ${esc(t('{n} things', { n: r.affected.length }))}${structural ? '' : ` ${esc(t('({n} cables or pipes dim too)', { n: r.affectedRuns.length }))}`} ${mineDoc ? '' : `<span class="${r.same ? 'scen-ok' : 'scen-no'}">${esc(structural ? '· ' + t('the exact set from the data') : r.same ? '· ' + t('same as the stored answer') : '· ' + t('differs from the stored answer ({e})', { e: r.expected }))}</span>`}</div>
      <div id="scenGroups"></div><div class="sc-exp" id="scvExp"></div>
      <details><summary class="muted">${esc(t('The SPARQL for this'))}</summary>${r.sparql ? codeBlock(r.sparql, { pretty: true, label: t('The SPARQL for this') }) : `<p class="note">${esc(t('This scenario has no SPARQL over the supply links.'))}</p>`}${structural && sc0.sparqlNote ? `<div class="note"><b>${esc(t('Approximation.'))}</b> ${esc(sc0.sparqlNote)}</div>` : ''}</details>
      <div class="bar" style="margin-top:6px">${r.sparql ? `<button class="btn sm" type="button" id="scenRun">${esc(t('Run on the graph'))}</button>` : ''}<button class="btn sm" type="button" id="scenStop">${esc(t('Stop'))}</button><button class="btn sm" type="button" id="scenEdit">${esc(mineDoc ? t('Edit') : t('Duplicate'))}</button></div><div id="scenRes" class="muted" style="font-size:12px"></div>`;
    const gbox = $('scenGroups');
    Object.keys(groups).sort().forEach(room => {
      const dd = document.createElement('details'); dd.innerHTML = `<summary>${esc(room === 'Outside or no room' ? t('Outside or no room') : roomName(room))} <span class="badge">${groups[room].length}</span></summary>`;
      const ul = document.createElement('ul'); ul.className = 'svc-list';
      groups[room].forEach(id => { const x = svc.thingFor(id); const li = document.createElement('li'); li.tabIndex = 0; li.setAttribute('role', 'button'); li.innerHTML = `<span>${esc(x ? nameOf(x.d) : (S.thingMeta(id) || {}).label || id)}</span><span class="m">${esc(x ? (x.d.type ? dn('nodeTypes', x.d.type, x.d.type) : x.d.kind) : '')}</span>`; li.onclick = () => app.select(id); ul.appendChild(li); });
      dd.appendChild(ul); gbox.appendChild(dd);
    });
    $('scenStop').onclick = () => A.stop();
    $('scenEdit').onclick = () => { if (mineDoc) edit(mineDoc.id); else { const c = A.duplicate(r.id); edit(null, { doc: c }); } };
    const rb = $('scenRun');
    if (rb) rb.onclick = async () => {
      const res = $('scenRes'); res.textContent = t('running on the graph…');
      try {
        if (mineDoc) {
          const j = await runSparql(r.sparql), base = data.base, ids = new Set(); for (const row of j.rows) { const s = String(row.thing || ''); if (s.startsWith('<' + base)) ids.add(s.slice(base.length + 1, -1)); }
          const sup = new Set(r.unsupported || []), model = new Set(r.affected.filter(x => !sup.has(x))), same = ids.size === model.size && [...ids].every(x => model.has(x));
          res.innerHTML = `${t('Graph: {g} · model: {m} · {r}', { g: `<b>${nf(ids.size)}</b>`, m: `<b>${nf(model.size)}</b>`, r: verdict(same, t('the same set of things'), t('different sets')) })}`;
          app.showResult(toResult(rLabel + ' (graph)', j), { open: true }); app.scenarioQuery = { id: r.id, graphCount: ids.size, modelCount: model.size, same, approximate: false };
        } else {
          const q = await svc.runScenarioQuery(r.id);
          res.innerHTML = q.approximate
            ? `${t('Graph (an approximation): {g} things bear on the removed element · exact set: {m} · {r}', { g: `<b>${nf(q.graphCount)}</b>`, m: `<b>${nf(q.modelCount)}</b>`, r: verdict(q.same, t('the exact set is inside the graph answer'), t('the exact set is not inside the graph answer')) })}`
            : `${t('Graph: {g} · model: {m} · {r}', { g: `<b>${nf(q.graphCount)}</b>`, m: `<b>${nf(q.modelCount)}</b>`, r: verdict(q.same, t('the same set of things'), t('different sets')) })}<br><span class="muted">${esc((q.graphUrl || '').split('/').pop())}</span>`;
          app.showResult(q.result, { open: true }); app.scenarioQuery = { id: r.id, graphCount: q.graphCount, modelCount: q.modelCount, same: q.same, approximate: !!q.approximate };
          if (app.log) app.log('info', 'scenario', t('Graph answer for "{label}": {g} things, model {m}, {same}{approx}', { label: rLabel, g: q.graphCount, m: q.modelCount, same: q.same ? t('same') : t('different'), approx: q.approximate ? ' ' + t('(approximation)') : '' }));
        }
      } catch (e) { res.textContent = t('Query error: {m}', { m: e.message || e }); }
    };
    if (d && d.expect && d.expect.shaclTurtle && d.expect.shaclTurtle.trim()) {
      const box = $('scvExp'); box.innerHTML = `<span class="muted">${esc(t('Checking what must still hold…'))}</span>`;
      try {
        const e = await A.expect(d.id), svcBox = $('scvExp'); if (!svcBox) return;
        svcBox.innerHTML = `<b>${esc(t('What must still hold'))}:</b> ${e.conforms ? `<span class="scen-ok">✓ ${esc(t('Holds'))}</span>` : `<span class="scen-no">✗ ${esc(e.count === 1 ? t('{n} violation', { n: e.count }) : t('{n} violations', { n: e.count }))}</span>`}${e.violations && e.violations.length ? `<ul>${e.violations.slice(0, 40).map(v => `<li data-id="${esc(v.id || '')}">${esc(v.id ? S.nameForId(v.id) : shortTerm('<' + v.focus + '>'))} — ${esc(v.message)}</li>`).join('')}</ul>` : ''}`;
        svcBox.querySelectorAll('li[data-id]').forEach(li => { li.onclick = () => { if (li.dataset.id) try { app.select(li.dataset.id); } catch { /* not selectable */ } }; });
        expCache.set(d.id, { sig: JSON.stringify([d.steps, d.expect.shaclTurtle, true]), r: e }); render();
      } catch (err) { const b2 = $('scvExp'); if (b2) b2.textContent = String(err.message || err); }
    }
  }
  app.on('scenario', r => {
    if (!r) { out().innerHTML = '<p class="muted">' + esc(t('No scenario applied.')) + '</p>'; solo(true); A.clearPreview(); render(); return; }
    render(); showResult(r);
  });
  app.on('scenarios', e => { if (e && e.what === 'active') return; for (const k of [...expCache.keys()]) if (!A.get(k)) expCache.delete(k); render(); });

  const act = A.active(); solo(!act); render(); setTimeout(precompute, 30);
  if (act) showResult(act.result);
  mounted = { render, precompute, plan: planSvg, state: () => ({ ...vs }), setView: v => { vs.view = v; savePref({ view: v }); render(); }, showResult, editorHost: () => $('scvEd'), gridHost: () => $('scenGrid') };
  app.scenarioView = mounted;
  return mounted;
}
