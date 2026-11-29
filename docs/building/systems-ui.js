// The services layer in the shell: the system rows with x-ray and isolate (Services panel), the device list (States
// panel), the info rows of a pick (Inspector), the search entries, the Scenarios tab and the second group of ready
// SPARQL queries.
import { app } from './app.js';
import { PRE_SERVICES, runSparql, toResult, nameOf, dn, houseName, stateName, cap, roomLabel, nf, thingName, textName } from './queries.js';
import { $, esc, has, ui, saveUi } from './shared.js';
import { codeBlock } from './console.js';
import { t, L, lang } from './i18n.js';
import { injectGroupCss } from './statevars-ui.js';


// ui.js builds the flat list of doors and windows (#statesList); this puts its rows, unchanged, into one group per kind
function groupDoorsAndWindows() {
  const box = $('statesList'); if (!box || box.dataset.grouped) return;
  const rows = [...box.querySelectorAll(':scope > .strow')]; if (!rows.length) return;
  injectGroupCss(); box.dataset.grouped = '1';
  const kindOf = new Map(app.stateList().map(s => [s.id, s.kind]));
  const open = () => (ui.devOpen && typeof ui.devOpen === 'object' ? ui.devOpen : (ui.devOpen = {}));
  const groups = [];
  for (const [kind, label, openLabel, closeLabel] of [['door', t('Doors'), t('Open all doors'), t('Close all doors')], ['window', t('Windows'), t('Open all windows'), t('Close all windows')]]) {
    const mine = rows.filter(r => kindOf.get(r.dataset.id) === kind); if (!mine.length) continue;
    const key = 'st|' + kind, d = document.createElement('details'); d.className = 'dgrp'; d.dataset.key = key; d.open = open()[key] !== false;
    d.innerHTML = '<summary><span class="dn">' + esc(label) + '</span><span class="badge">' + mine.length + '</span><span class="dsum"></span></summary><div class="dgb"><div class="dact"></div></div>';
    d.addEventListener('toggle', () => { open()[key] = d.open; saveUi(); });
    const act = d.querySelector('.dact'), body = d.querySelector('.dgb');
    for (const [v, text] of [['open', openLabel], ['closed', closeLabel]]) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = text; b.onclick = () => { for (const r of mine) { const id = r.dataset.id; try { if (app.states(id).includes(v)) app.setState(id, v); } catch { /* fixed */ } } }; act.append(b); }
    mine.forEach(r => body.append(r)); box.append(d); groups.push({ d, mine });
  }
  const sum = () => { for (const g of groups) g.d.querySelector('.dsum').textContent = t('{n} open', { n: g.mine.filter(r => { const s = app.getState(r.dataset.id); return s != null && s !== 'closed'; }).length }); };
  app.on('state', e => { if (kindOf.has(e.id)) sum(); }); sum();
}

export function initSystemsUi(svc) {
  const data = svc.data;
  const absent = $('svcAbsent'); if (absent) absent.remove();

  // names that come from the data, in the language of the page (English keeps the data's own text)
  const sysName = s => dn('systems', s.id, s.label);
  const kindName = k => (k === 'cable' ? t('cable') : k === 'pipe' ? t('pipe') : k);
  const typeName = d => (d.type ? dn('nodeTypes', d.type, d.type) : kindName(d.kind));
  const thingName = id => { const th = svc.thingFor(id); return th ? nameOf(th.d) : id; };
  const OUTSIDE = 'Outside or no room';   // the key systems.js groups by; shown through t()
  const roomName = r => (r === OUTSIDE ? t('Outside or no room') : roomLabel(r));

  // ---------- layers, x-ray, isolate ----------
  const lay = $('layers');
  const head = document.createElement('div');
  head.innerHTML = `<p class="note">${esc(t('A designed example, not part of the original IFC: electrical, lighting, network, water, drainage, heating, ventilation, cooling, safety and structure. Cables are drawn thicker than they are so they read.'))}</p>
    <div class="bar"><button class="btn sm" type="button" id="svcAll">${esc(t('All'))}</button><button class="btn sm" type="button" id="svcNone">${esc(t('None'))}</button></div>
    <label class="opt"><input type="checkbox" id="xrayCb"><span>${esc(t('X-ray: see through walls, floors and roof'))}</span></label>
    <div class="row"><span>${esc(t('Isolate one system'))}</span><select id="isoSel" class="sel" style="width:130px" aria-label="${esc(t('Isolate one system'))}"><option value="">${esc(t('all systems'))}</option>${svc.sysList.map(s => `<option value="${s.id}">${esc(sysName(s))}</option>`).join('')}</select></div>
    <label class="opt"><input type="checkbox" id="flowCb" ${typeof svc.setFlowAnimation === 'function' ? '' : `disabled title="${esc(t('not available yet'))}"`}><span>${esc(t('Animate flow'))}</span></label>
    <details class="dgrp" id="tapsBox" style="margin-top:4px"><summary><span class="dn">${esc(t('Taps'))}</span><span class="badge" id="tapsCount"></span></summary><div class="dgb" id="tapsBody"></div></details>
    <div class="svc-h" style="margin-top:10px">${esc(t('Systems'))}</div>`;
  lay.prepend(head);
  $('layersSec').querySelector('summary').textContent = t('Building services');
  for (const s of svc.sysList) {
    const h = app.registerLayer({ id: 'svc-' + s.id, label: sysName(s), color: s.color, group: svc.sysGroup.get(s.id), count: svc.counts(s.id), visible: s.id !== 'structure' });
    svc.layers.set(s.id, h);
  }
  // water: animated flow, the taps (an open tap makes water and drains flow) and the underfloor loops next to the heating layer
  const flowCb = $('flowCb');
  if (typeof svc.setFlowAnimation === 'function') { flowCb.checked = !!svc.isFlowAnimation(); flowCb.onchange = e => { try { svc.setFlowAnimation(e.target.checked); } catch (err) { app.notify(String(err.message || err)); } }; app.on('flow', () => { flowCb.checked = !!svc.isFlowAnimation(); }); }
  const tapsBox = $('tapsBox'), tapsBody = $('tapsBody');
  if (typeof svc.tapList === 'function' && typeof svc.setTap === 'function') {
    const taps = svc.tapList(); $('tapsCount').textContent = String(taps.length);
    tapsBody.innerHTML = taps.map(x => `<label class="opt"><input type="checkbox" data-tap="${esc(x.id)}" ${x.open ? 'checked' : ''}><span>${esc(lang === 'en' ? x.label : thingName(x.id))}</span></label>`).join('') + `<p class="note" style="margin:2px 0 0">${esc(t('An open tap makes water and drains flow.'))}</p>`;
    tapsBody.onchange = e => { const id = e.target.dataset.tap; if (id) { try { svc.setTap(id, e.target.checked); } catch (err) { app.notify(String(err.message || err)); } } };
    const syncTaps = () => { for (const x of svc.tapList()) { const cb = tapsBody.querySelector('[data-tap="' + CSS.escape(x.id) + '"]'); if (cb) cb.checked = x.open; } };
    app.on('svclive', syncTaps); app.on('flow', syncTaps);
    tapsBox.open = !!(ui.tapsOpen); tapsBox.addEventListener('toggle', () => { ui.tapsOpen = tapsBox.open; saveUi(); });
  } else { tapsBox.querySelector('summary').title = t('not available yet'); tapsBox.querySelector('summary').style.opacity = '.55'; tapsBody.innerHTML = `<p class="note">${esc(t('not available yet'))}</p>`; }
  const heatRow = svc.layers.get('heating');
  if (heatRow && heatRow.el && typeof svc.setFloorLoops === 'function') {
    const lab = document.createElement('label'); lab.className = 'opt'; lab.style.marginLeft = '18px';
    lab.innerHTML = `<input type="checkbox" id="loopsCb"><span>${esc(t('Underfloor heating loops'))}</span>`; heatRow.el.after(lab);
    const cb = lab.querySelector('input'); const sync = () => { try { cb.checked = !!svc.floorLoopsVisible(); } catch { /* none */ } };
    cb.onchange = e => { try { svc.setFloorLoops(e.target.checked); } catch (err) { app.notify(String(err.message || err)); } }; app.on('floorloops', sync); sync();
  }
  $('svcAll').onclick = () => svc.layers.forEach(l => l.setVisible(true));
  $('svcNone').onclick = () => svc.layers.forEach(l => l.setVisible(false));
  $('xrayCb').onchange = e => svc.setXray(e.target.checked);
  app.on('xray', e => { $('xrayCb').checked = svc.xrayWanted || e.on; });
  $('isoSel').onchange = e => svc.isolate(e.target.value || null);
  app.on('isolate', e => { $('isoSel').value = e.system || ''; });

  // ---------- the info of a pick ----------
  // The inspector (inspector.js) draws a device, a run or a structural element itself: header, the supply path as a stepper (pathview.js),
  // state, properties, relations, readings, rules. Other modules still add rows through app.registerInfo.
  const refreshIfSelected = () => { const s = app.selectedInfo(); if (s && s.kind === 'pickable' && svc.has(s.id)) app.refreshInfo(); };
  app.on('svclive', refreshIfSelected); app.on('trace', refreshIfSelected);

  // ---------- search ----------
  app.registerSearch(q => svc.find({ text: q }).map(x => ({ label: nameOf(x.d), tag: dn('systems', x.system, svc.sys.get(x.system).label) + ' · ' + typeName(x.d), run: () => app.select(x.id) })));

  // ---------- the devices with a state (States panel), in collapsible groups ----------
  // group by system (then type), room (then type) or type; a header shows the count and how many are live and off; a group with
  // states in common gets its own buttons (on/off, open/closed); the open groups are remembered (ui.devOpen).
  injectGroupCss();
  const devs = svc.nodes.filter(x => x.hasState).sort((a, b) => a.d.type.localeCompare(b.d.type) || a.d.label.localeCompare(b.d.label));
  const db = $('devBody'); $('devCount').textContent = `(${devs.length})`;
  const BY = [['system', t('System')], ['room', t('Room')], ['type', t('Type')]];
  if (!BY.some(x => x[0] === ui.devGroupBy)) ui.devGroupBy = 'room';
  db.innerHTML = `<div style="display:flex;gap:6px;margin-bottom:6px"><input class="inp" id="devFilter" type="search" placeholder="${esc(t('Filter by name or type'))}" aria-label="${esc(t('Filter devices'))}" style="flex:1;min-width:0"><select class="sel" id="devBy" aria-label="${esc(t('Group devices by'))}" title="${esc(t('Group devices by'))}" style="width:auto">${BY.map(([v, n]) => `<option value="${v}">${esc(t('by {name}', { name: n }))}</option>`).join('')}</select></div>
    <div class="bar" style="margin-bottom:4px"><button class="btn sm" type="button" id="devOpenAll">${esc(t('Expand all'))}</button><button class="btn sm" type="button" id="devCloseAll">${esc(t('Collapse all'))}</button></div><div id="devList" style="max-height:340px;overflow:auto"></div>`;
  $('devBy').value = ui.devGroupBy;
  const OPEN = () => (ui.devOpen && typeof ui.devOpen === 'object' ? ui.devOpen : (ui.devOpen = {}));
  const isOff = x => /^(off|closed)$/.test(svc.stateOf(x));
  const sumText = items => `${t('{n} live', { n: items.filter(x => x.live).length })} · ${t('{n} off', { n: items.filter(isOff).length })}`;
  const roomOfDev = x => (x.room ? roomLabel(x.room) : t('Outside or no room'));
  const sysOrder = new Map(svc.sysList.map((s, i) => [s.id, i]));
  const cmpName = (a, b) => a.name.localeCompare(b.name, lang);
  // [{key, name, items, children?}]
  const buildGroups = (pool, by) => {
    const bucket = (list, keyOf, nameFn) => { const m = new Map(); for (const x of list) { const k = keyOf(x); let g = m.get(k); if (!g) m.set(k, g = { key: k, name: nameFn(x), items: [] }); g.items.push(x); } return [...m.values()]; };
    const byType = list => bucket(list, x => x.d.type, x => cap(typeName(x.d))).sort(cmpName);
    if (by === 'type') return byType(pool);
    const top = by === 'system' ? bucket(pool, x => x.system, x => sysName(svc.sys.get(x.system))).sort((a, b) => (sysOrder.get(a.key) ?? 99) - (sysOrder.get(b.key) ?? 99))
      : bucket(pool, x => x.room || '', roomOfDev).sort((a, b) => (a.key === '' ? 1 : b.key === '' ? -1 : cmpName(a, b)));
    for (const g of top) g.children = byType(g.items);
    return top;
  };
  let filtering = false;
  const groupEl = (path, name, items) => {
    const key = ui.devGroupBy + '|' + path, d = document.createElement('details'); d.className = 'dgrp'; d.dataset.key = key; d._items = items;
    d.open = filtering || !!OPEN()[key];
    d.innerHTML = `<summary><span class="dn" title="${esc(name)}">${esc(name)}</span><span class="badge">${items.length}</span><span class="dsum"></span></summary>`;
    d.querySelector('.dsum').textContent = sumText(items);
    d.addEventListener('toggle', () => { if (filtering) return; OPEN()[key] = d.open; saveUi(); });
    const body = document.createElement('div'); body.className = 'dgb'; d.append(body);
    // buttons for the states every member has
    const vs = items.map(x => app.states(x.id)), all = v => vs.every(a => a.includes(v));
    const pair = all('on') && all('off') ? [['on', t('All on')], ['off', t('All off')]] : all('open') && all('closed') ? [['open', t('Open all')], ['closed', t('Close all')]] : null;
    if (pair && items.length > 1) {
      const bar = document.createElement('div'); bar.className = 'dact';
      for (const [v, label] of pair) { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = label; b.setAttribute('aria-label', `${label}: ${name}`); b.onclick = () => { for (const x of items) { try { svc.setState(x.id, v); } catch { /* not a state of this one */ } } }; bar.append(b); }
      body.append(bar);
    }
    d._body = body; return d;
  };
  const rowEl = dv => {
    const row = document.createElement('div'); row.className = 'strow'; row.dataset.dev = dv.id;
    row.innerHTML = `<button class="lnk stl" type="button" title="${esc(nameOf(dv.d))}">${esc(nameOf(dv.d).split(',')[0])}</button><button class="btn sm stb" type="button" aria-label="${esc(t('Change the state of {name}', { name: nameOf(dv.d) }))}">${esc(stateName(svc.stateOf(dv)))}</button>`;
    row.querySelector('.stl').onclick = () => app.select(dv.id); row.querySelector('.stb').onclick = () => { const vs = app.states(dv.id), i = vs.indexOf(svc.stateOf(dv)); svc.setState(dv.id, vs[(i + 1) % vs.length]); };
    return row;
  };
  const drawDevs = () => {
    const f = $('devFilter').value.trim().toLowerCase(), box = $('devList'), by = ui.devGroupBy; box.innerHTML = ''; filtering = !!f;
    const pool = devs.filter(x => !f || x.d.label.toLowerCase().includes(f) || x.d.type.includes(f) || (lang !== 'en' && (nameOf(x.d).toLowerCase().includes(f) || typeName(x.d).toLowerCase().includes(f))));
    if (!pool.length) { const p = document.createElement('p'); p.className = 'note'; p.textContent = t('Nothing matches.'); box.append(p); filtering = false; return; }
    for (const g of buildGroups(pool, by)) {
      const el = groupEl(g.key, g.name, g.items);
      if (g.children) for (const c of g.children) { const ce = groupEl(g.key + '|' + c.key, c.name, c.items); c.items.forEach(x => ce._body.append(rowEl(x))); el._body.append(ce); }
      else g.items.forEach(x => el._body.append(rowEl(x)));
      box.append(el);
    }
    filtering = false;
  };
  const setAll = open => { document.querySelectorAll('#devList details').forEach(d => { d.open = open; OPEN()[d.dataset.key] = open; }); saveUi(); };
  $('devFilter').oninput = drawDevs; $('devBy').onchange = e => { ui.devGroupBy = e.target.value; saveUi(); drawDevs(); };
  $('devOpenAll').onclick = () => setAll(true); $('devCloseAll').onclick = () => setAll(false);
  drawDevs();
  let sumQ = false; const refreshSums = () => { if (sumQ) return; sumQ = true; queueMicrotask(() => { sumQ = false; document.querySelectorAll('#devList details.dgrp').forEach(d => { const s = d.querySelector(':scope > summary .dsum'); if (s && d._items) s.textContent = sumText(d._items); }); }); };
  app.on('state', e => { if (!svc.has(e.id)) return; const b = document.querySelector(`.strow[data-dev="${CSS.escape(e.id)}"] .stb`); if (b) b.textContent = stateName(e.state); refreshSums(); });
  app.on('svclive', refreshSums);
  groupDoorsAndWindows();

  // ---------- result highlight ----------
  app.on('result', e => { svc.tints.select = new Set(); svc.setTint('result', e.picks || []); });
  app.on('resultclear', () => { svc.tints.select = new Set(); svc.setTint('result', []); });

  // ---------- scenarios (the Scenarios tab) ----------
  const tp = $('tp-scenarios'); const emptyMsg = $('scEmpty'); if (emptyMsg) emptyMsg.remove();
  const kinds = [['supply', t('Supply: what loses power or water')], ['structure', t('Structure: what loses its support')]];
  tp.innerHTML = `<div class="scen-grid"><div class="scen-list" id="scenList" role="group" aria-label="${esc(t('Scenarios'))}"></div><div class="scen-out" id="scenOut"><p class="muted">${esc(t('Switch something off or remove a wall, and see what is affected. The answer is also a SPARQL query on the graph.'))}</p></div></div>`;
  const list = $('scenList');
  for (const [k, title] of kinds) {
    const items = data.scenarios.filter(s => (s.kind || 'supply') === k); if (!items.length) continue;
    const h = document.createElement('div'); h.className = 'svc-h'; h.textContent = `${title} (${items.length})`; list.append(h);
    for (const s of items) { const b = document.createElement('button'); b.type = 'button'; b.className = 'scen-btn'; b.dataset.id = s.id; b.dataset.kind = k; b.innerHTML = `${esc(nameOf(s))}<small>${esc(s.affectedCount != null ? t('{n} affected', { n: s.affectedCount }) : '')}${k === 'structure' ? ' ' + esc(t('(exact)')) : ''}</small>`; b.onclick = () => applyScenario(s.id); list.append(b); }
  }
  const rb = document.createElement('div'); rb.className = 'bar'; rb.style.marginTop = '10px'; rb.innerHTML = `<button class="btn sm" type="button" id="scenReset">${esc(t('Reset all states'))}</button>`; list.append(rb);
  $('scenReset').onclick = () => { resetAll(); };
  const scenSide = $('scenSide'); if (scenSide) scenSide.innerHTML = `<button class="btn sm" type="button" id="scenOpen">${esc(t('Open the scenarios'))}</button>`;
  const so = $('scenOpen'); if (so) so.onclick = () => app.shell.openTab('scenarios');

  const resetAll = () => { svc.resetStates(); return true; };   // clears either kind and restores removed elements
  const applyScenario = id => svc.applyScenario(id);          // both kinds, the same result shape (structure.js computes what loses its support)
  app.scenarioApi = { apply: applyScenario, reset: resetAll };
  app.on('scenario', r => {
    list.querySelectorAll('.scen-btn').forEach(b => { const on = !!r && b.dataset.id === r.id; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    if (!r) $('scenOut').innerHTML = '<p class="muted">' + esc(t('No scenario applied.')) + '</p>'; else showScenario(r);
  });
  function showScenario(r) {
    const groups = svc.byRoom(r.affected), out = $('scenOut'); const structural = r.kind === 'structure'; const sc0 = data.scenarios.find(x => x.id === r.id) || {};
    const rLabel = lang === 'en' ? r.label : nameOf(sc0, r.label), rDesc = lang === 'en' ? r.description : L(sc0.descriptions, r.description);
    const off = r.off.map(id => { const x = svc.thingFor(id), n = app.nodeByGuid.get(id); return x ? nameOf(x.d) : n ? houseName(n) : id; });
    const verdict = (ok, yes, no) => `<span class="${ok ? 'scen-ok' : 'scen-no'}">${esc(ok ? yes : no)}</span>`;
    out.innerHTML = `<div class="svc-h" style="margin-top:0">${esc(rLabel)}</div><div class="muted" style="font-size:12px;margin-bottom:4px">${esc(rDesc)}</div>
      <div class="kv"><b>${esc(structural ? t('Removed') : t('Switched off'))}:</b> ${esc(off.join(', '))}</div>
      <div class="kv"><b>${esc(t('Affected'))}:</b> ${esc(t('{n} things', { n: r.affected.length }))}${structural ? '' : ` ${esc(t('({n} cables or pipes dim too)', { n: r.affectedRuns.length }))}`} <span class="${r.same ? 'scen-ok' : 'scen-no'}">${esc(structural ? '· ' + t('the exact set from the data') : r.same ? '· ' + t('same as the stored answer') : '· ' + t('differs from the stored answer ({e})', { e: r.expected }))}</span></div>
      <div id="scenGroups"></div>
      <details><summary class="muted">${esc(t('The SPARQL for this'))}</summary>${codeBlock(r.sparql, { pretty: true, label: t('The SPARQL for this') })}${structural && sc0.sparqlNote ? `<div class="note"><b>${esc(t('Approximation.'))}</b> ${esc(sc0.sparqlNote)}</div>` : ''}</details>
      <div class="bar" style="margin-top:6px"><button class="btn sm" type="button" id="scenRun">${esc(t('Run on the graph'))}</button></div><div id="scenRes" class="muted" style="font-size:12px"></div>`;
    const gbox = $('scenGroups');
    Object.keys(groups).sort().forEach(room => {
      const d = document.createElement('details'); d.innerHTML = `<summary>${esc(roomName(room))} <span class="badge">${groups[room].length}</span></summary>`;
      const ul = document.createElement('ul'); ul.className = 'svc-list';
      groups[room].forEach(id => { const x = svc.thingFor(id); const li = document.createElement('li'); li.tabIndex = 0; li.setAttribute('role', 'button'); li.innerHTML = `<span>${esc(x ? nameOf(x.d) : id)}</span><span class="m">${esc(x ? typeName(x.d) : '')}</span>`; li.onclick = () => app.select(id); ul.appendChild(li); });
      d.appendChild(ul); gbox.appendChild(d);
    });
    $('scenRun').onclick = async () => {
      const res = $('scenRes'); res.textContent = t('running on the graph…');
      try {
        const q = await svc.runScenarioQuery(r.id);
        res.innerHTML = q.approximate
          ? `${t('Graph (an approximation): {g} things bear on the removed element · exact set: {m} · {r}', { g: `<b>${nf(q.graphCount)}</b>`, m: `<b>${nf(q.modelCount)}</b>`, r: verdict(q.same, t('the exact set is inside the graph answer'), t('the exact set is not inside the graph answer')) })}`
          : `${t('Graph: {g} · model: {m} · {r}', { g: `<b>${nf(q.graphCount)}</b>`, m: `<b>${nf(q.modelCount)}</b>`, r: verdict(q.same, t('the same set of things'), t('different sets')) })}<br><span class="muted">${esc((q.graphUrl || '').split('/').pop())}</span>`;
        app.showResult(q.result, { open: true }); app.scenarioQuery = { id: r.id, graphCount: q.graphCount, modelCount: q.modelCount, same: q.same, approximate: !!q.approximate };
        if (app.log) app.log('info', 'scenario', t('Graph answer for "{label}": {g} things, model {m}, {same}{approx}', { label: rLabel, g: q.graphCount, m: q.modelCount, same: q.same ? t('same') : t('different'), approx: q.approximate ? ' ' + t('(approximation)') : '' }));
      } catch (e) { res.textContent = t('Query error: {m}', { m: e.message || e }); }
    };
  }

  // ---------- the second group of ready queries ----------
  // The labels of the systems data exist in English, Spanish and German for every thing, so the language of the page can
  // stand in for "en" in these queries without changing a row count. The house graph's own room names are German only: not used here.
  const Q = (label, desc, q) => ({ label, desc, q, pre: PRE_SERVICES });
  const bath = (data.rooms || []).find(x => x.labels && x.labels.en === 'Bathroom');
  const bathLit = bath && bath.labels[lang] ? `"${bath.labels[lang]}"@${lang}` : '"Bathroom"@en';
  app.addExamples('Building services (SPARQL on the graph)', [
    Q(t('Sockets per room'), t('How many wall sockets each room has (sys:nodeType "socket"); the rooms light up.'),
      `SELECT ?r ?room (COUNT(?s) AS ?sockets) WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; bot:containsElement ?s .\n  ?s sys:nodeType "socket" . FILTER(LANG(?room) = "${lang}")\n} GROUP BY ?r ?room ORDER BY DESC(?sockets)`),
    Q(t('Load per circuit against its breaker'), t('Connected load of every circuit against what its breaker allows at 230 V; the breakers light up.'),
      `SELECT ?cb ?label ?loadW ?ratingA (ROUND(100 * ?loadW / (?ratingA * 230)) AS ?percent) WHERE {\n  ?g a sys:Circuit ; rdfs:label ?label ; sys:loadW ?loadW ; sys:ratingA ?ratingA ; sys:breaker ?cb . FILTER(LANG(?label) = "${lang}")\n} ORDER BY DESC(?loadW)`),
    Q(t('What the kitchen breaker feeds'), t('Everything downstream of breaker C10 by brick:feeds, with its room.'),
      `SELECT ?thing ?label ?room WHERE {\n  s:cb-10 brick:feeds+ ?thing . ?thing rdfs:label ?label . FILTER(LANG(?label) = "${lang}")\n  OPTIONAL { ?r bot:containsElement ?thing . ?r rdfs:label ?room . FILTER(LANG(?room) = "${lang}") }\n} ORDER BY ?thing`),
    Q(t('What RCD 1 protects, by kind'), t('Counts of things behind RCD 1, by type.'),
      `SELECT ?type (COUNT(?thing) AS ?n) WHERE {\n  s:rcd-1 brick:feeds+ ?thing . ?thing sys:nodeType ?type .\n} GROUP BY ?type ORDER BY DESC(?n)`),
    Q(t('South-facing windows: area and g-value'), t('Windows whose outward normal points between 135 and 225 degrees from true north, with area and solar transmittance; the windows light up.'),
      `SELECT ?w ?label ?az ?area ?g WHERE {\n  ?s a sys:Surface ; sys:kind "window" ; sys:azimuthDeg ?az ; sys:areaM2 ?area ; sys:gValue ?g ; sys:element ?w .\n  ?w rdfs:label ?label . FILTER(?az >= 135 && ?az <= 225 && LANG(?label) = "${lang}")\n} ORDER BY ?az`),
    Q(t('Surfaces of the bathroom with U-values'), t('Every surface that bounds the bathroom: kind, what is on the other side, area and U-value; the walls and slabs light up.'),
      `SELECT ?e ?kind ?boundary ?area ?u WHERE {\n  ?room rdfs:label ${bathLit} .\n  ?s sys:room ?room ; sys:kind ?kind ; sys:boundary ?boundary ; sys:areaM2 ?area .\n  OPTIONAL { ?s sys:uValue ?u } OPTIONAL { ?s sys:element ?e }\n} ORDER BY ?kind`),
    Q(t('Rooms by design heat load'), t('Design heat load and floor area of each room (simplified EN 12831), largest first.'),
      `SELECT ?r ?label ?load ?area WHERE {\n  ?z a sys:Zone ; sys:room ?r ; sys:heatLoadW ?load ; sys:floorAreaM2 ?area .\n  ?r rdfs:label ?label . FILTER(LANG(?label) = "${lang}")\n} ORDER BY DESC(?load)`),
    Q(t('Fixtures that drain to the sewer'), t('Which fixtures reach the sewer connection through the drainage network.'),
      `SELECT ?fixture ?label WHERE {\n  ?fixture sys:drainsTo ?d . ?d brick:feeds+ s:sewer-connection .\n  ?fixture rdfs:label ?label . FILTER(LANG(?label) = "${lang}")\n}`),
  ]);
}
