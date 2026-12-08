// The Equations pane (rail entry `equations`, body #eqSec): every formula the models of the page compute with, from fea/analysis.rete (README "Analysis panes", "Equations").
// Search, a filter by model family (an:domain) and by module, the formula drawn with native MathML, and for each equation its symbols (quantity kind, unit, role, where the value
// comes from, the current value), assumptions, validity, source, the module and function that compute it, the runs of this session that used it and the equations that
// share a quantity kind. The data layer is equations-core.js (app.equations); this file is only the pane. Opened the first time the pane opens; called again on every opening.
import { app } from './app.js';
import { t } from './i18n.js';
import { sourceText } from './source-text.js';
import { equations as E, symbolNode, mathNode, valueText } from './equations-core.js';
import { runSparql, toResult, currentSelection } from './queries.js';

const STYLE = `
.eq-bar{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:var(--sp-2) 0}
.eq-bar .inp{flex:1 1 150px;min-width:0}.eq-bar .sel{flex:1 1 130px;min-width:0}
.eq-item{border:1px solid var(--line);border-radius:var(--r2);margin:6px 0;background:var(--s1)}
.eq-item[hidden]{display:none}
.eq-item>summary{cursor:pointer;padding:6px 8px;list-style:none;display:block}
.eq-item>summary::-webkit-details-marker{display:none}
.eq-title{font-weight:600;overflow-wrap:anywhere}
.eq-dom{display:inline-block;margin-left:6px;padding:0 6px;border:1px solid var(--line);border-radius:var(--r2);font-size:var(--fs-xs);font-weight:400;color:var(--ink2);vertical-align:middle}
.eq-math{overflow-x:auto;max-width:100%;padding:4px 0}
.eq-math math{font-size:1.1em}
.eq-body{padding:0 8px 8px;overflow-wrap:anywhere}
.eq-body h5{margin:10px 0 4px;font-size:var(--fs-sm);color:var(--ink2)}
.eq-meta{margin:4px 0;font-size:var(--fs-sm)}.eq-meta code{font-family:var(--mono);font-size:var(--fs-xs)}
.eq-scroll{overflow-x:auto;max-width:100%}
.eq-tbl{width:100%}
.eq-tbl td,.eq-tbl th{white-space:normal;max-width:none;overflow:visible;overflow-wrap:normal;word-break:normal;hyphens:manual}
.eq-tbl td:nth-child(2){min-width:9em;width:99%}.eq-tbl td:nth-child(3){min-width:6.5em}.eq-tbl td:nth-child(1),.eq-tbl td:nth-child(4){white-space:nowrap;width:1%}
.eq-sym{font-family:serif;font-size:1.05em;white-space:nowrap}
.eq-actions{display:flex;flex-wrap:wrap;gap:var(--sp-2);margin:6px 0}
.eq-latex{margin:4px 0;padding:4px 6px;background:var(--code-bg);border-radius:var(--r2);font-family:var(--mono);font-size:var(--fs-xs);white-space:pre-wrap;overflow-wrap:anywhere}
.eq-link{background:none;border:0;color:var(--accent);padding:0;font:inherit;cursor:pointer;text-decoration:underline}
.eq-chips{display:flex;flex-wrap:wrap;gap:4px;margin:2px 0 6px}
.eq-symlist{margin:4px 0;padding-left:16px;font-size:var(--fs-sm)}
.eq-card .eq-cardeq{margin:6px 0}.eq-cardtitle{margin:2px 0;font-size:var(--fs-sm)}
`;

let root = null, state = { q: '', domain: '', module: '' }, items = new Map(), fulls = new Map(), total = { equations: 0, symbols: 0 }, listSeq = 0;
const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const ROLE = () => ({ input: t('Input'), output: t('Output'), constant: t('Constant of the code'), parameter: t('Parameter'), index: t('Index') });
const local = s => String(s || '').replace(/^.*[#/]/, '');
const context = () => { try { const s = currentSelection(); return s && s.iri ? { element: s.iri } : null; } catch { return null; } };

function suppliedBy(s) {
  if (s.valueFrom) return null;
  if (s.valueSource) return t('read from {x} of the model', { x: s.valueSource });
  if (s.role === 'constant') return t('Constant of the code');
  if (s.role === 'output') return t('computed by this equation');
  if (s.role === 'index') return '';
  return t('set by the model code (no graph property)');
}
async function whereFrom(s) {
  const text = E.whereFromQuery(s);
  try {
    const j = await runSparql(text, null, { store: 'analysis' });
    const r = toResult(t('Where {s} comes from', { s: s.name }), j, { highlight: ['source'] }); r.query = text; r.source = 'ready'; r.store = 'analysis';
    app.showResult(r, { open: true });
  } catch (e) { if (app.notify) app.notify(String(e.message || e)); }
}
function copy(text, btn) {
  const done = ok => { app.equations.lastCopied = ok ? text : null; const old = btn.dataset.label || btn.textContent; btn.dataset.label = old; btn.textContent = ok ? t('Copied') : t('Copy failed'); btn.dataset.copied = ok ? '1' : '0'; setTimeout(() => { btn.textContent = old; }, 1500); };
  const fallback = () => { try { const ta = h('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.append(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); done(ok); } catch { done(false); } };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => done(true), fallback); else fallback();
}

function symbolTable(e) {
  const wrap = h('div', 'eq-scroll'), tb = h('table', 'tbl eq-tbl'); wrap.append(tb);
  const head = [t('Symbol'), t('Meaning'), t('Quantity kind'), t('Unit'), t('Role'), t('Supplied by'), t('Value')];
  const th0 = h('thead'), tr0 = h('tr'); head.forEach(x => tr0.append(h('th', '', x))); th0.append(tr0); tb.append(th0);
  const tbody = h('tbody'); tb.append(tbody); const roles = ROLE();
  for (const s of e.symbols) {
    const tr = h('tr'); tr.dataset.symbol = s.name;
    const c0 = h('td'); c0.append(symbolNode(s.name)); const c1 = h('td', '', s.label); if (s.note) c1.title = s.note;
    const c2 = h('td', '', s.quantityKind ? s.quantityKind.text : '—'), c3 = h('td', '', s.unit ? s.unit.text : '—'), c4 = h('td', '', roles[s.role] || s.role), c5 = h('td'), c6 = h('td', 'eq-val');
    if (s.valueFrom) { const b = h('button', 'eq-link eq-where', local(s.valueFrom.name)); b.type = 'button'; b.dataset.symbol = s.name; b.title = t('Where does this value come from?'); b.onclick = () => whereFrom(s); c5.append(b); }
    else c5.textContent = suppliedBy(s);
    c6.dataset.symbol = s.name; c6.dataset.kind = 'none';
    tr.append(c0, c1, c2, c3, c4, c5, c6); tbody.append(tr);
  }
  return wrap;
}
async function fillValues(e, box) {
  const ctx = context();
  for (const s of e.symbols) {
    if (!s.valueFrom && s.value == null) continue;
    const cell = box.querySelector(`td.eq-val[data-symbol="${CSS.escape(s.name)}"]`); if (!cell) continue;
    try {
      const r = await E.resolve(s.iri, ctx);
      cell.textContent = valueText({ unit: s.unit && s.unit.iri }, r).replace(/^= /, ''); cell.dataset.kind = r.kind;
      if (r.min != null) { cell.dataset.min = String(r.min); cell.dataset.max = String(r.max); } if (r.value != null) cell.dataset.value = String(r.value);
      if (r.n != null) cell.dataset.n = String(r.n); if (r.unit != null) cell.dataset.unit = r.unit;
    } catch (err) { cell.textContent = t('not available'); }
  }
}
function listOf(title, lines) { const d = h('div'); d.append(h('h5', '', title)); const ul = h('ul', 'eq-symlist'); for (const l of lines) ul.append(h('li', '', l)); d.append(ul); return d; }
async function fillUsedBy(e, box) {
  const runsBox = box.querySelector('.eq-runs'), shareBox = box.querySelector('.eq-share');
  const g = fulls.get(e.iri);
  shareBox.textContent = '';
  if (g.sharesQuantityKind.length) {
    for (const s of g.sharesQuantityKind) {
      const row = h('div', 'eq-meta'); row.append(h('span', 'muted', t('{kind} (symbol {sym}): ', { kind: s.kindText, sym: s.symbol })));
      const chips = h('span', 'eq-chips');
      for (const o of s.equations) { const b = h('button', 'eq-link', o.label); b.type = 'button'; b.dataset.target = o.iri; b.onclick = () => focusEquation(o.iri); chips.append(b, document.createTextNode(' · ')); }
      if (s.more) chips.append(h('span', 'muted', t('and {n} more', { n: s.more })));
      row.append(chips); shareBox.append(row);
    }
  } else shareBox.append(h('p', 'note', t('No other equation uses one of its quantity kinds.')));
  try {
    const map = await E.runsUsing([e.iri]), runs = map.get(e.iri) || [];
    runsBox.textContent = '';
    if (!runs.length) runsBox.append(h('p', 'note', t('No run of this session used it yet.')));
    for (const r of runs.slice(0, 12)) runsBox.append(h('div', 'eq-meta', r.id + (r.status ? ' · ' + r.status : '') + (r.startedAt ? ' · ' + r.startedAt : '') + (r.solver ? ' · ' + r.solver : '')));
    runsBox.dataset.count = String(runs.length);
  } catch (err) { runsBox.textContent = t('The runs could not be read: {m}', { m: String(err.message || err).slice(0, 120) }); }
}
function buildBody(e, item) {
  const box = h('div', 'eq-body');
  if (e.comment) box.append(h('p', 'note', e.comment));
  if (e.checkOnly) box.append(h('p', 'note', t('A textbook formula the page uses only to check a result.')));
  const meta = h('div', 'eq-meta'); meta.append(h('b', '', t('Model family') + ': '), document.createTextNode(e.domainLabel || '—')); box.append(meta);
  const impl = h('div', 'eq-meta'); impl.append(h('b', '', t('Implemented in') + ': ')); { const c = h('code', 'eq-impl', e.implementedIn); c.dataset.impl = e.implementedIn; impl.append(c); } box.append(impl);   // file names are shown with a non-breaking hyphen so the page text carries no raw data id (check_building_i18n)
  const src = h('div', 'eq-meta'); src.append(h('b', '', t('Source') + ': '), document.createTextNode(e.source ? sourceText(e.source) : t('none given: the formula is what the code computes'))); box.append(src);
  const act = h('div', 'eq-actions'), cp = h('button', 'btn eq-copy', t('Copy LaTeX')); cp.type = 'button'; cp.onclick = () => copy(e.latex, cp);
  const rf = h('button', 'btn eq-refresh', t('Refresh values')); rf.type = 'button'; rf.onclick = () => fillValues(e, box);
  act.append(cp, rf); box.append(act, Object.assign(h('div', 'eq-latex'), { textContent: e.latex }));
  box.append(h('h5', '', t('Symbols')), symbolTable(e));
  if (e.assumptions.length) box.append(listOf(t('Assumptions'), e.assumptions));
  if (e.validity.length) box.append(listOf(t('Validity'), e.validity));
  box.append(h('h5', '', t('Used by')));
  const runs = h('div', 'eq-runs', t('Reading the runs of this session…')), share = h('div', 'eq-share'); box.append(h('div', 'eq-meta muted', t('Runs of this session')), runs, h('div', 'eq-meta muted', t('Other equations with the same quantity kind')), share);
  fillValues(e, box); fillUsedBy(e, box);
  return box;
}
function makeItem(e) {
  const it = h('details', 'eq-item'); it.dataset.id = e.id; it.dataset.iri = e.iri; it.dataset.domain = e.domain || '';
  const sm = h('summary'); const title = h('div', 'eq-title', e.label); if (e.domainLabel) title.append(h('span', 'eq-dom', e.domainLabel));
  sm.append(title, mathNode(e.presentationMathml)); it.append(sm);
  it.addEventListener('toggle', () => { if (it.open && !it.querySelector('.eq-body')) it.append(buildBody(e, it)); });
  return it;
}
async function refresh() {
  const seq = ++listSeq, sel = await E.list({ q: state.q, domain: state.domain, module: state.module });
  if (seq !== listSeq) return;
  const keep = new Set(sel.map(x => x.iri)); let shown = 0, symbols = 0;
  for (const [iri, it] of items) { const on = keep.has(iri); it.hidden = !on; if (on) { shown++; symbols += fulls.get(iri).symbols.length; } }
  const c = root.querySelector('#eqCount'); c.textContent = t('{n} of {total} equations, {s} symbols', { n: shown, total: total.equations, s: symbols }); c.dataset.shown = String(shown); c.dataset.total = String(total.equations);
  root.querySelector('#eqEmpty').hidden = shown > 0;
}
async function init() {
  const list = await E.list(), doms = await E.domains(), mods = await E.modules(); total = await E.count();
  const full = await Promise.all(list.map(x => E.get(x.iri, { runs: false, values: false })));
  const g = root.querySelector('#eqList'); g.textContent = '';
  full.sort((a, b) => a.domainLabel.localeCompare(b.domainLabel) || a.label.localeCompare(b.label));
  for (const e of full) { fulls.set(e.iri, e); const it = makeItem(e); items.set(e.iri, it); g.append(it); }
  const sd = root.querySelector('#eqDomain'), sm = root.querySelector('#eqModule');
  sd.append(Object.assign(h('option'), { value: '', textContent: t('All model families') })); for (const d of doms) sd.append(Object.assign(h('option'), { value: d.iri, textContent: `${d.label} (${d.n})` }));
  sm.append(Object.assign(h('option'), { value: '', textContent: t('All modules') })); for (const m of mods) sm.append(Object.assign(h('option'), { value: m.module, textContent: `${m.module} (${m.n})` }));
  root.querySelector('#eqLoading').remove();
  await refresh();
}
export async function focusEquation(x) {
  if (!root) return false;
  await root.ready;
  const M = await E.load(), iri = (M.byIri.get(String(x)) || M.eqs.find(e => e.id === String(x) || e.iri === String(x)) || {}).iri; if (!iri) return false;
  state = { q: '', domain: '', module: '' }; root.querySelector('#eqSearch').value = ''; root.querySelector('#eqDomain').value = ''; root.querySelector('#eqModule').value = ''; await refresh();
  const it = items.get(iri); if (!it) return false; it.open = true; it.scrollIntoView({ block: 'start' }); return true;
}
export function openEquationsPane(body) {
  if (!body || body.dataset.ready) return;
  body.dataset.ready = '1';
  if (!document.getElementById('eqStyle')) { const st = h('style'); st.id = 'eqStyle'; st.textContent = STYLE; document.head.append(st); }
  body.innerHTML = `<p class="note">${esc(t('These are the equations of the models of this page: the formula is what the code computes, and each entry names the module and function that does it. Where an equation is a textbook formula used only as a check, it says so.'))}</p>
    <div class="eq-bar"><input class="inp" id="eqSearch" type="search" placeholder="${esc(t('Search equations and symbols'))}" aria-label="${esc(t('Search equations and symbols'))}"><select class="sel" id="eqDomain" aria-label="${esc(t('Model family'))}"></select><select class="sel eq-code" id="eqModule" aria-label="${esc(t('Implemented in'))}"></select></div>
    <p class="muted" id="eqCount" aria-live="polite"></p>
    <p class="note" id="eqLoading">${esc(t('Reading the equations…'))}</p>
    <p class="note" id="eqEmpty" hidden>${esc(t('No equation matches.'))}</p>
    <div id="eqList"></div>`;
  root = body; let timer = 0;
  root.querySelector('#eqSearch').addEventListener('input', ev => { clearTimeout(timer); timer = setTimeout(() => { state.q = ev.target.value; refresh(); }, 120); });
  root.querySelector('#eqDomain').addEventListener('change', ev => { state.domain = ev.target.value; refresh(); });
  root.querySelector('#eqModule').addEventListener('change', ev => { state.module = ev.target.value; refresh(); });
  root.ready = init().catch(err => { console.error('[building] the equations did not load', err); const l = root.querySelector('#eqLoading'); if (l) l.textContent = t('The equations could not be read: {m}', { m: String(err.message || err).slice(0, 160) }); });
  // a selection change updates the values of the open equations
  app.on('select', () => { for (const [iri, it] of items) if (it.open && it.querySelector('.eq-body')) fillValues(fulls.get(iri), it.querySelector('.eq-body')); });
}
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
