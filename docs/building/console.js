// The SPARQL console and the results table.
//   app.results = { show(r, {open}), clear(), get(), csv(), json(), sortBy(col, dir), filter(text), rows() }
//   app.console = { run(q?), setText(q), getText(), history(), runExample(k) }
// Results of any origin (a ready query, a scenario, the console, an agent's run_sparql) come through app.showResult(r),
// which ends here. A result is { label, cols:[{k,h}], rows:[{...}], idxs, picks, query?, ms?, source? }; a row may carry
// __i (house element index), __p (service thing id) and __ref {var: {i}|{p}} for the cells that are things of the model.
import { app } from './app.js';
import { $, esc, shortTerm, prefixLines, PREFIXES } from './shared.js';
import { icon } from './icons.js';
import { QNS, PRE_SERVICES, runSparql, toResult, nf, getStore, setStore, storeInfo, exampleAvailable, sessionStale, rebuildStore } from './queries.js';
import { CATEGORIES } from './examples.js';
import { t, lang, locale } from './i18n.js';

const KW = 'SELECT|CONSTRUCT|DESCRIBE|ASK|WHERE|FROM|NAMED|GRAPH|OPTIONAL|UNION|MINUS|FILTER|BIND|VALUES|SERVICE|GROUP|BY|ORDER|HAVING|LIMIT|OFFSET|DISTINCT|REDUCED|AS|ASC|DESC|PREFIX|BASE|IN|NOT|EXISTS|COUNT|SUM|MIN|MAX|AVG|SAMPLE|GROUP_CONCAT|SEPARATOR|STR|LANG|LANGMATCHES|DATATYPE|BOUND|IF|COALESCE|REGEX|REPLACE|SUBSTR|STRLEN|UCASE|LCASE|CONTAINS|STRSTARTS|STRENDS|ROUND|CEIL|FLOOR|ABS|isIRI|isURI|isBLANK|isLITERAL|sameTerm|CONCAT|a';
const TOK = new RegExp(`(#[^\\n]*)|(<[^<>"{}|^\`\\\\\\s]*>)|("(?:[^"\\\\\\n]|\\\\.)*"|'(?:[^'\\\\\\n]|\\\\.)*')|([?$][A-Za-z_][\\w]*)|(\\b\\d+(?:\\.\\d+)?\\b)|(\\b(?:${KW})\\b)`, 'gi');
export function highlight(text) {
  let out = '', last = 0;
  text.replace(TOK, (m, cmt, iri, str, v, num, kw, off) => {
    out += esc(text.slice(last, off)); last = off + m.length;
    const c = cmt ? 'cmt' : iri ? 'iri' : str ? 'str' : v ? 'var' : num ? 'num' : 'kw';
    out += `<span class="tk-${c}">${esc(m)}</span>`; return m;
  });
  return out + esc(text.slice(last)) + '\n';
}

// ---------- the table, shared by Results and the console preview ----------
function cellText(row, k) { const v = row[k]; return v == null ? '' : String(v); }
const shortCell = s => (/^https?:\/\//.test(s) ? shortTerm('<' + s + '>') : s);
const isNum = s => s !== '' && !isNaN(+s) && /^-?[\d.]+(e[+-]?\d+)?$/i.test(s);
function refOf(row, k) { const r = row.__ref && row.__ref[k]; if (r) return r; return null; }
export function selectRef(ref) {
  if (!ref) return false;
  try { if (ref.i != null) app.select(app.graph.nodes[ref.i]); else if (ref.p) app.select(ref.p); return true; } catch (e) { app.notify && app.notify(String(e.message || e)); return false; }
}
function tableHtml(cols, rows, { sort, sortable = !!sort, cap = 500, numbers = true } = {}) {   // sortable: the headers are buttons (aria-sort), also while nothing is sorted yet
  const head = `<thead><tr>${numbers ? `<th class="rn" aria-label="${esc(t('Row'))}">#</th>` : ''}${cols.map(c => `<th data-k="${esc(c.k)}" ${sortable ? `aria-sort="${sort && sort.k === c.k ? (sort.dir > 0 ? 'ascending' : 'descending') : 'none'}" tabindex="0" role="columnheader"` : ''}>${esc(c.h)}</th>`).join('')}</tr></thead>`;
  const body = rows.slice(0, cap).map((r, n) => {
    const rowRef = r.__i != null ? { i: r.__i } : r.__p ? { p: r.__p } : null;
    return `<tr data-n="${r.__n}" ${rowRef ? 'data-row-ref="1"' : ''}>${numbers ? `<td class="rn">${n + 1}</td>` : ''}${cols.map(c => {
      const raw = cellText(r, c.k), ref = refOf(r, c.k), txt = shortCell(raw);
      return `<td class="${isNum(raw) ? 'num' : ''}${ref ? ' ref' : ''}" ${ref ? `data-ref='${esc(JSON.stringify(ref))}'` : ''} title="${esc(raw)}">${esc(txt)}</td>`;
    }).join('')}</tr>`;
  }).join('');
  return head + `<tbody>${body}</tbody>`;
}

// ---------- results ----------
let res = null, view = [], sortSt = null, filterTxt = '';
const CAP = 500;
function recompute() {
  if (!res) { view = []; return; }
  let rows = res.rows;
  if (filterTxt) { const ft = filterTxt.toLowerCase(); rows = rows.filter(r => res.cols.some(c => cellText(r, c.k).toLowerCase().includes(ft))); }
  if (sortSt) { const k = sortSt.k, d = sortSt.dir; rows = rows.slice().sort((a, b) => { const x = cellText(a, k), y = cellText(b, k); const nx = isNum(x) && isNum(y); return d * (nx ? +x - +y : x.localeCompare(y, lang === 'en' ? 'en' : locale, { numeric: true })); }); }
  view = rows;
}
function drawResults() {
  const tbl = $('results'), empty = $('resEmpty');
  if (!res) { tbl.hidden = true; empty.hidden = false; $('footer-title').textContent = t('Results'); $('footer-count').textContent = ''; return; }
  recompute(); empty.hidden = true; tbl.hidden = false;
  tbl.innerHTML = tableHtml(res.cols, view, { sort: sortSt, sortable: true, cap: CAP });
  $('footer-title').textContent = res.label || t('Result');
  $('footer-count').textContent = `${filterTxt ? (res.rows.length === 1 ? t('{n} of {total} row', { n: nf(view.length), total: nf(res.rows.length) }) : t('{n} of {total} rows', { n: nf(view.length), total: nf(res.rows.length) })) : (res.rows.length === 1 ? t('{n} row', { n: nf(res.rows.length) }) : t('{n} rows', { n: nf(res.rows.length) }))}${view.length > CAP ? ` · ${t('showing {n}', { n: CAP })}` : ''}${res.ms != null ? ` · ${res.ms} ms` : ''}`;
}
function bindResultsTable() {
  const tbl = $('results');
  const sortBy = th => { if (!th || !th.dataset.k) return; const k = th.dataset.k; sortSt = sortSt && sortSt.k === k ? (sortSt.dir > 0 ? { k, dir: -1 } : null) : { k, dir: 1 }; drawResults(); };
  tbl.addEventListener('click', e => {
    const th = e.target.closest('th'); if (th) { sortBy(th); return; }
    const td = e.target.closest('td'); if (!td) return;
    if (td.dataset.ref) { selectRef(JSON.parse(td.dataset.ref)); markRow(td.parentElement); return; }
    const tr = td.parentElement; if (tr.dataset.rowRef) { const r = res.rows[+tr.dataset.n]; selectRef(r.__i != null ? { i: r.__i } : { p: r.__p }); markRow(tr); }
  });
  tbl.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('th')) { e.preventDefault(); sortBy(e.target); } });
  $('resFilter').addEventListener('input', e => { filterTxt = e.target.value.trim(); drawResults(); });
  $('resClear').onclick = () => app.clearResult();
  $('resCsv').onclick = () => copy(toCsv(), t('CSV copied'));
  $('resJson').onclick = () => copy(toJson(), t('JSON copied'));
}
const markRow = tr => { $('results').querySelectorAll('tr.sel').forEach(x => x.classList.remove('sel')); tr.classList.add('sel'); };
async function copy(text, ok) { try { await navigator.clipboard.writeText(text); app.notify(ok); } catch { app.notify(t('Could not copy to the clipboard')); } }
export function toCsv() { if (!res) return ''; recompute(); const q = v => { v = String(v ?? ''); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }; return [res.cols.map(c => q(c.h)).join(','), ...view.map(r => res.cols.map(c => q(cellText(r, c.k))).join(','))].join('\n'); }
export function toJson() { if (!res) return '[]'; recompute(); return JSON.stringify(view.map(r => Object.fromEntries(res.cols.map(c => [c.h, cellText(r, c.k)]))), null, 1); }
function showResultTable(r, opts = {}) {
  res = { ...r, rows: r.rows.map((x, n) => { x.__n = n; return x; }) }; sortSt = null; filterTxt = ''; $('resFilter').value = '';
  drawResults();
  const n = res.rows.length; app.shell && app.shell.setBadge('results', n > 999 ? '999+' : String(n), true);
  if (opts.open || (app.shell && !app.shell.state().bottom)) app.shell.openTab('results');
  else if (app.shell && app.shell.state().bottom === 'results') app.shell.setBadge('results', null);
  consolePreview();
}

// ---------- the console ----------
const HIST = []; let ed, gut, hl, ta, busy = false, conEsc = false;
const defaultQuery = `${QNS}\nSELECT ?room ?neighbour WHERE {\n  ?r a bot:Space ; rdfs:label ?room ; cad:adjacentSpace ?n .\n  ?n rdfs:label ?neighbour .\n  FILTER(LANG(?room) = "${lang}" && LANG(?neighbour) = "${lang}")\n} ORDER BY ?room`;
function paintEditor() { hl.innerHTML = highlight(ta.value); const n = ta.value.split('\n').length; gut.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); }
function syncScroll() { hl.scrollTop = ta.scrollTop; hl.scrollLeft = ta.scrollLeft; gut.scrollTop = ta.scrollTop; }
function conMsg(html, cls = '') { const m = $('conMsg'); m.className = 'con-msg ' + cls; m.innerHTML = html; }
function consolePreview() {
  const box = $('conPrev'); if (!box) return;
  if (!res || res.source !== 'console') { box.hidden = true; return; }
  box.hidden = false; const tb = document.createElement('table'); tb.className = 'tbl'; tb.innerHTML = tableHtml(res.cols, res.rows.slice(0, 8), { cap: 8 });
  box.innerHTML = ''; box.append(tb);
  tb.addEventListener('click', e => { const td = e.target.closest('td'); if (td && td.dataset.ref) selectRef(JSON.parse(td.dataset.ref)); });
}
function histDraw() {
  const ul = $('conHist'); ul.innerHTML = '';
  HIST.slice().reverse().forEach(h => {
    const li = document.createElement('li'); li.className = h.ok ? '' : 'bad';
    li.innerHTML = `<span class="q" title="${esc(h.q)}">${esc(h.q.replace(/PREFIX[^\n]*\n/g, '').replace(/\s+/g, ' ').trim().slice(0, 80))}</span><span class="meta">${h.ok ? nf(h.rows) + ' · ' + h.ms + ' ms' : t('error')}</span><button class="ibtn" type="button" title="${esc(t('Run again'))}" aria-label="${esc(t('Run again'))}">${icon('play')}</button><button class="ibtn" type="button" title="${esc(t('Copy the query'))}" aria-label="${esc(t('Copy the query'))}">${icon('copy')}</button>`;
    const [b1, b2] = li.querySelectorAll('button');
    b1.onclick = () => { setText(h.q); run(); }; b2.onclick = () => copy(h.q, t('Query copied'));
    li.querySelector('.q').onclick = () => { setText(h.q); ta.focus(); };
    ul.append(li);
  });
  if (!HIST.length) ul.innerHTML = '<li><span class="q muted">' + esc(t('Nothing run yet.')) + '</span></li>';
}
const setText = q => { ta.value = q; paintEditor(); syncScroll(); };
function graphLabel() {
  const el = $('conGraph'); if (!el) return;
  const st = getStore(), g = app.graphInfo, si = st === 'main' ? null : storeInfo(st);
  const n = v => Number(v).toLocaleString(lang === 'en' ? 'en' : locale);
  if (st === 'main') el.innerHTML = g ? `${icon('graph')}<span><b>${g.combined ? t('House + services') : t('House only')}</b> · ${g.triples != null ? t('{n} triples', { n: n(g.triples) }) : '…'} · ${esc(String(g.url || '').split('/').pop())}</span>` : `${icon('graph')}<span>${esc(t('Graph loads on the first run'))}</span>`;
  else if (st === 'session' || st === 'allsession') {   // what the page computes: built when asked; the merged store is NOT rebuilt on every change
    const stale = sessionStale(st), nm = st === 'session' ? t('Session (computed)') : t('Everything: house + services + weather + session');
    el.innerHTML = `${icon('graph')}<span><b>${esc(nm)}</b> · ${si && si.triples != null ? t('{n} triples', { n: n(si.triples) }) + (si.ms ? ' · ' + t('built in {ms} ms', { ms: si.ms }) : '') : esc(t('Graph loads on the first run'))}${stale ? ' · <b class="warn">' + esc(t('stale: the page changed since')) + '</b> <button type="button" class="btn sm" id="conRebuild">' + esc(t('Rebuild')) + '</button>' : ''}</span>`;
    const rb = $('conRebuild'); if (rb) rb.onclick = async () => { rb.disabled = true; conMsg(esc(t('Rebuilding…'))); try { await rebuildStore(st, m => { if (m) conMsg(esc(m)); }); conMsg(esc(t('Rebuilt.'))); } catch (e) { conMsg(esc(e.message || String(e)), 'err'); } graphLabel(); };
  }
  else el.innerHTML = `${icon('graph')}<span><b>${st === 'all' ? t('House + services + weather') : st === 'analysis' ? t('House + services + analyses') : st === 'land' ? t('Land only') : t('Weather only')}</b> · ${si && si.triples != null ? t('{n} triples', { n: n(si.triples) }) + (si.ms ? ' · ' + t('built in {ms} ms', { ms: si.ms }) : '') : esc(t('Graph loads on the first run'))}</span>`;
}
// the "About this graph" block of the session graph (counts, when built, what it holds, the vocabulary, the two shapes) under the editor while a session store is chosen
let aboutOpen = false;
function aboutDraw() {
  const ab = $('conAbout'); if (!ab) return; const st = getStore();
  if (!((st === 'session' || st === 'allsession') && app.session && app.session.aboutBlock)) { ab.hidden = true; ab.innerHTML = ''; return; }
  ab.hidden = false; ab.innerHTML = ''; const d = document.createElement('details'), sm = document.createElement('summary'); sm.textContent = t('About this graph'); d.open = aboutOpen; d.addEventListener('toggle', () => { aboutOpen = d.open; });
  d.append(sm, app.session.aboutBlock()); ab.append(d);
}
async function run(q) {
  if (busy) return; if (q != null) setText(q);
  const text = ta.value; if (!text.trim()) { conMsg(esc(t('Write a SPARQL query first.'))); return; }
  busy = true; $('conRun').disabled = true; conMsg(esc(t('Running…')));
  const t0 = performance.now();
  try {
    const j = await runSparql(text, m => { if (m) conMsg(esc(m)); });
    const ms = Math.round(performance.now() - t0);
    if (j.kind === 'ask') { conMsg(`ASK → <b>${j.boolean}</b> · ${ms} ms`); HIST.push({ q: text, ok: true, rows: 1, ms }); }
    else if (j.kind === 'select') {
      const r = toResult(t('SPARQL query'), j); r.query = text; r.ms = ms; r.source = 'console';
      app.showResult(r, { highlight: $('conHl').checked });
      const nt = r.idxs.length + (r.picks || []).length, nb = `<b>${nf(j.rows.length)}</b>`;
      conMsg(`${j.rows.length === 1 ? t('{n} row', { n: nb }) : t('{n} rows', { n: nb })} · ${ms} ms · <span class="muted">${nt ? ($('conHl').checked ? t('{n} things of the model highlighted in 3D', { n: nt }) : t('{n} things of the model', { n: nt })) : t('no things of the model in these rows')}</span> <button class="lnk" type="button" id="conToRes">${esc(t('All rows in Results'))}</button>`);
      const b = $('conToRes'); if (b) b.onclick = () => app.shell.openTab('results');
      HIST.push({ q: text, ok: true, rows: j.rows.length, ms });
    } else {
      const rows = (j.triples || j.rows || []).slice(0, 2000); const cols = j.vars ? j.vars.map(v => ({ k: v, h: v })) : [{ k: 's', h: 's' }, { k: 'p', h: 'p' }, { k: 'o', h: 'o' }];
      const rr = rows.map(x => Array.isArray(x) ? { s: shortTerm(x[0]), p: shortTerm(x[1]), o: shortTerm(x[2]) } : x);
      const r = { label: t('SPARQL query ({kind})', { kind: j.kind }), cols, rows: rr, idxs: [], picks: [], query: text, ms, source: 'console' };
      app.showResult(r, { highlight: false }); conMsg(`${t('{n} triples', { n: `<b>${nf(rr.length)}</b>` })} · ${ms} ms`); HIST.push({ q: text, ok: true, rows: rr.length, ms });
    }
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    conMsg(esc(e.message || String(e)), 'err'); HIST.push({ q: text, ok: false, rows: 0, ms });
  } finally { busy = false; $('conRun').disabled = false; if (HIST.length > 50) HIST.shift(); histDraw(); graphLabel(); }
}
// the ready queries: a category select and the examples of that category (the catalogue of examples.js), grouped by category when "All" is chosen
function pickerFill() {
  const sel = $('conPick'), cs = $('conCat'); if (!sel || !cs) return;
  const ex = (app.examples || []).map((e, k) => ({ e, k })).filter(x => exampleAvailable(x.e)), want = cs.value || '';
  const cats = CATEGORIES.filter(c => ex.some(x => x.e.category === c.id)), extra = ex.filter(x => !CATEGORIES.some(c => c.id === x.e.category));
  cs.innerHTML = `<option value="">${esc(t('All'))} (${ex.length})</option>` + cats.map(c => `<option value="${c.id}">${esc(t(c.title))} (${ex.filter(x => x.e.category === c.id).length})</option>`).join('');
  cs.value = cats.some(c => c.id === want) ? want : '';
  let h = '<option value="">' + esc(t('Ready queries…')) + '</option>';
  for (const c of cats) { if (cs.value && cs.value !== c.id) continue; h += `<optgroup label="${esc(t(c.title))}">` + ex.filter(x => x.e.category === c.id).map(x => `<option value="${x.k}">${esc(x.e.title || x.e.label)}</option>`).join('') + '</optgroup>'; }
  if (!cs.value && extra.length) h += `<optgroup label="${esc(t('Other'))}">` + extra.map(x => `<option value="${x.k}">${esc(x.e.label)}</option>`).join('') + '</optgroup>';
  sel.innerHTML = h;
}
// an example that needs the page set first (the hottest day of 2025): a button next to Run sets it, rebuilds the session and runs the query
let prepEx = null;
function prepFor(ex) { prepEx = ex && ex.prepare ? ex : null; const b = $('conPrep'); if (!b) return; b.hidden = !prepEx; if (prepEx) b.textContent = prepEx.prepareLabel || t('Set the date and run'); }
const exampleText = ex => (ex.text != null ? ex.text : QNS + (ex.pre || '') + '\n' + ex.q);
function storeFill() {
  const st = $('conStore'); if (!st) return;
  st.innerHTML = [['main', t('House + services')], ['all', t('House + services + weather')], ['weather', t('Weather only')], ['land', t('Land only')], ['session', t('Session (computed)')], ['allsession', t('Everything: house + services + weather + session')], ['analysis', t('House + services + analyses')]].filter(([v]) => v === 'main' || v === 'analysis' || (v === 'land' ? !!app.land : v === 'session' || v === 'allsession' ? !!app.session : app.weather || !app.WEATHER_RETE)).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('');
  st.value = getStore();
}
// load an example into the editor, on the store it needs
function loadExample(k) {
  const ex = app.examples[k]; if (!ex) return null;
  if (ex.store && (ex.store !== 'main' || getStore() === 'weather' || getStore() === 'land' || getStore() === 'session')) setStore(ex.store);
  setText(exampleText(ex)); prepFor(ex); return ex;
}

export function initConsole() {
  const root = $('tp-console');
  root.innerHTML = `<div class="tp-bar">
      <button class="btn primary" type="button" id="conRun" title="${esc(t('Run (Ctrl+Enter)'))}">${icon('play')}${esc(t('Run'))}</button>
      <select class="sel" id="conCat" aria-label="${esc(t('Category'))}" style="max-width:170px"></select>
      <select class="sel" id="conPick" aria-label="${esc(t('Ready queries'))}" style="max-width:240px"></select>
      <select class="sel" id="conStore" aria-label="${esc(t('Graph to query'))}" title="${esc(t('Which graph the editor queries. The house, the services and the thermal inputs are one file; the weather is another, and the third choice builds one store from both in the browser.'))}" style="max-width:210px"></select>
      <button class="btn" type="button" id="conPrep" hidden></button>
      <button class="btn" type="button" id="conPfx" title="${esc(t('Add the PREFIX lines the query uses'))}">${esc(t('Prefixes'))}</button>
      <button class="btn" type="button" id="conClear">${esc(lang === 'en' ? 'Clear' : t('Clear the editor'))}</button>
      <label class="opt" style="min-height:0"><input type="checkbox" id="conHl" checked>${esc(t('Highlight rows in 3D'))}</label>
      <span class="grow"></span><span class="gsrc" id="conGraph"></span></div>
    <div class="con"><div class="con-main">
      <div class="editor"><div class="ed-gut" id="edGut" aria-hidden="true">1</div><div class="ed-wrap"><pre class="ed-hl" id="edHl" aria-hidden="true"></pre><textarea class="ed-ta" id="edTa" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" aria-label="${esc(t('SPARQL query'))}" aria-describedby="conHint"></textarea></div></div>
      <div class="con-msg" id="conMsg" role="status"></div>
      <div class="con-about" id="conAbout" hidden></div>
      <div class="con-prev" id="conPrev" hidden></div></div>
      <div class="con-side"><h3>${esc(t('History'))}</h3><ul class="hist" id="conHist" aria-label="${esc(t('Query history'))}"></ul><span class="sr" id="conHint">${esc(t('Ctrl or Command plus Enter runs the query. Escape then Tab leaves the editor.'))}</span></div></div>`;
  gut = $('edGut'); hl = $('edHl'); ta = $('edTa');
  ta.value = defaultQuery; paintEditor(); histDraw(); graphLabel(); conMsg(esc(t('Ctrl+Enter runs the query. The rows go to Results and light up in 3D.')));
  ta.addEventListener('input', paintEditor); ta.addEventListener('scroll', syncScroll);
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); return; }
    if (e.key === 'Escape') { conEsc = true; return; }
    if (e.key === 'Tab' && !conEsc) {
      e.preventDefault(); const s = ta.selectionStart, en = ta.selectionEnd;
      if (e.shiftKey) { const ls = ta.value.lastIndexOf('\n', s - 1) + 1; if (ta.value.slice(ls, ls + 2) === '  ') { ta.setRangeText('', ls, ls + 2, 'preserve'); ta.selectionStart = Math.max(ls, s - 2); ta.selectionEnd = Math.max(ls, en - 2); } }
      else ta.setRangeText('  ', s, en, 'end');
      paintEditor(); return;
    }
    conEsc = false;
  });
  ta.addEventListener('blur', () => { conEsc = false; });
  $('conRun').onclick = () => run();
  $('conPrep').onclick = async () => { if (!prepEx || !app.session) return; conMsg(esc(t('Setting the date and rebuilding the session…'))); try { const r = await app.session.prepare(prepEx.prepare); await rebuildStore(getStore()); graphLabel(); conMsg(esc(t('Date set to {d}.', { d: r.date }))); await run(); } catch (e) { conMsg(esc(e.message || String(e)), 'err'); } };
  $('conClear').onclick = () => { setText(''); ta.focus(); };
  $('conPfx').onclick = () => { const add = prefixLines(ta.value); if (!add.length) { app.notify(t('Every prefix the query uses is declared.')); return; } setText(add.join('\n') + '\n' + ta.value); };
  $('conPick').onchange = e => { if (e.target.value === '') return; loadExample(+e.target.value); syncStore(); e.target.value = ''; ta.focus(); };
  $('conCat').onchange = () => pickerFill();
  const syncStore = () => { storeFill(); graphLabel(); aboutDraw(); };
  $('conStore').onchange = e => { setStore(e.target.value); graphLabel(); };
  app.on('graph', graphLabel); app.on('session', () => { graphLabel(); aboutDraw(); }); app.on('store', syncStore); app.on('rendered-examples', pickerFill); pickerFill(); storeFill();
  bindResultsTable();
  app.results = { show: showResultTable, clear() { res = null; drawResults(); consolePreview(); app.shell.setBadge('results', null); }, get: () => res, csv: toCsv, json: toJson, rows: () => view,
    sortBy(k, dir = 1) { sortSt = k ? { k, dir } : null; drawResults(); }, filter(txt) { filterTxt = txt || ''; $('resFilter').value = filterTxt; drawResults(); } };
  app.console = { run, setText, getText: () => ta.value, history: () => HIST.map(h => ({ ...h })), runExample(k) { if (!loadExample(k)) return Promise.resolve(); syncStore(); return run(); }, loadExample(k) { const ex = loadExample(k); syncStore(); return ex; }, syncStore, focus: () => ta.focus(), refreshPicker: pickerFill };
  app.shell.onTab('console', o => { setTimeout(() => { if (!o || o.focus !== false) ta.focus({ preventScroll: true }); }, 0); graphLabel(); });
  app.shell.onTab('results', () => { app.shell.setBadge('results', null); });
  drawResults();
}
export { PRE_SERVICES, PREFIXES };

// A small editor in the same style as the console's (line numbers, highlighted overlay, Tab inserts spaces). Returns {ta, set, get}.
// A read-only block of SPARQL (or Turtle) with the editor's colours and line numbers. `pretty` breaks a one-line query at its clauses.
export function prettySparql(q) {
  return String(q).trim().replace(/\s+/g, ' ').replace(/ (PREFIX|SELECT|ASK|CONSTRUCT|DESCRIBE|WHERE|ORDER BY|GROUP BY|HAVING|LIMIT|OFFSET) /g, '\n$1 ')
    .replace(/\{ /g, '{\n  ').replace(/ \. (?!\})/g, ' .\n  ').replace(/ \}/g, '\n}');
}
export function codeBlock(text, { pretty = false, label = '' } = {}) {
  const src = pretty ? prettySparql(text) : String(text), n = src.split('\n').length;
  return `<div class="codeblk" role="group"${label ? ` aria-label="${esc(label)}"` : ''}><div class="ed-gut" aria-hidden="true">${Array.from({ length: n }, (_, i) => i + 1).join('\n')}</div><pre class="cb-hl" tabindex="0">${highlight(src)}</pre></div>`;
}
if (typeof document !== 'undefined' && !document.getElementById('codeblk-css')) {
  const st = document.createElement('style'); st.id = 'codeblk-css';
  st.textContent = '.codeblk{display:flex;background:var(--code-bg);border:1px solid var(--line);border-radius:6px;overflow:hidden;margin:6px 0;max-height:320px}.codeblk .ed-gut{padding:8px 6px 8px 0;overflow:hidden}.codeblk .cb-hl{flex:1;min-width:0;margin:0;padding:8px 10px;font:12px/1.55 var(--mono);white-space:pre;tab-size:2;overflow:auto;color:var(--ink)}';
  document.head.appendChild(st);
}
export function makeEditor(root, { value = '', label = t('Editor'), onRun } = {}) {
  root.classList.add('editor');
  root.innerHTML = `<div class="ed-gut" aria-hidden="true">1</div><div class="ed-wrap"><pre class="ed-hl" aria-hidden="true"></pre><textarea class="ed-ta" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" aria-label="${esc(label)}"></textarea></div>`;
  const gut = root.querySelector('.ed-gut'), hlp = root.querySelector('.ed-hl'), ta = root.querySelector('.ed-ta'); let esc2 = false;
  const paint = () => { hlp.innerHTML = highlight(ta.value); gut.textContent = Array.from({ length: ta.value.split('\n').length }, (_, i) => i + 1).join('\n'); };
  const sync = () => { hlp.scrollTop = ta.scrollTop; hlp.scrollLeft = ta.scrollLeft; gut.scrollTop = ta.scrollTop; };
  ta.addEventListener('input', paint); ta.addEventListener('scroll', sync); ta.addEventListener('blur', () => { esc2 = false; });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && onRun) { e.preventDefault(); onRun(); return; }
    if (e.key === 'Escape') { esc2 = true; return; }
    if (e.key === 'Tab' && !esc2 && !e.shiftKey) { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); paint(); return; }
    esc2 = false;
  });
  ta.value = value; paint();
  return { ta, set(v) { ta.value = v; paint(); sync(); }, get: () => ta.value };
}
