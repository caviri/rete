// The scenario editor, inside the Scenarios tab. Three columns, one per kind of thing a scenario says:
//   1 WHAT CHANGES       steps: things (picked in 3D, searched or from the selection), a SPARQL SELECT whose rows are the things, or a parameter (weather, date and
//                        time, energy). "Record" turns what you do in the page into steps. A SPARQL UPDATE shaped text is a FORMAT for a step: the page translates it
//                        (the engine has no UPDATE and the graph files are read-only).
//   2 WHAT FOLLOWS       computed by the page while you edit, nothing applied: counts by system and room, who is affected and why, the SPARQL over feeds, the
//                        comparison with normal.
//   3 WHAT MUST STILL HOLD  SHACL shapes (Turtle) judged on the state graph of the scenario, built in the browser (state-graph.js).
// The source view (Turtle or JSON) is READ-ONLY with Copy: the form is the one way to edit (a two-way text sync would need a Turtle parser here).
// Scenarios of the data open read-only; "Duplicate" makes an editable copy.
import { app } from './app.js';
import { $, esc, shortTerm } from './shared.js';
import { icon } from './icons.js';
import { t, lang, searchVariants } from './i18n.js';
import { makeEditor, codeBlock } from './console.js';
import { nf, roomLabel } from './queries.js';
import * as S from './scenarios.js';
import * as G from './state-graph.js';
import { templates, requirements, addRequirement, SHAPE_HEADER } from './scenario-templates.js';
import { initScenarioView } from './scenario-view.js';

const CSS = `
.sce{display:flex;flex-direction:column;gap:6px;padding:var(--sp-2) var(--sp-3) var(--sp-3);min-width:0}
.sce-top{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.sce-top .inp.nm{flex:1 1 180px;min-width:120px;font-weight:600}
.sce-top .grow{flex:1}
.sce-msg{display:flex;flex-direction:column;gap:2px;font-size:var(--fs-sm)}.sce-msg .e{color:var(--bad)}.sce-msg .w{color:var(--warn)}.sce-msg .o{color:var(--ok)}
.sce-help{border:1px solid var(--line);background:var(--s2);border-radius:var(--r2);padding:6px 10px;font-size:var(--fs-sm)}.sce-help ol{margin:0;padding-left:18px}.sce-help li{margin:2px 0}
.sce-cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;align-items:start}
html[data-dock="right"] .sce-cols,.sce.narrow .sce-cols{grid-template-columns:minmax(0,1fr)}
.sce-col{min-width:0;border:1px solid var(--line);border-radius:var(--r3);background:var(--s1);padding:8px 10px}
.sce-col>h3{margin:0 0 6px;font-size:var(--fs-md);display:flex;gap:6px;align-items:center}.sce-col>h3 span{display:inline-flex;width:20px;height:20px;border-radius:50%;background:var(--accent-weak);color:var(--ink);align-items:center;justify-content:center;font-size:var(--fs-xs)}
.sce-col .sub{margin:-2px 0 6px;color:var(--dim);font-size:var(--fs-xs)}
.sce-step{border:1px solid var(--line);border-radius:var(--r2);background:var(--s2);padding:6px 8px;margin:6px 0}
.sce-step.bad{border-color:var(--bad)}
.sce-step>.hd{display:flex;gap:4px;align-items:center;margin-bottom:4px}.sce-step>.hd b{flex:1;font-size:var(--fs-sm)}
.sce-step .row{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:4px 0}
.sce-step .chips{display:flex;flex-wrap:wrap;gap:4px;margin:4px 0}
.sce-step .chip button{border:0;background:none;color:var(--dim);padding:0 0 0 2px;cursor:pointer}.sce-step .chip button:hover{color:var(--bad)}
.sce-step .ed{min-height:70px;max-height:200px;display:flex}
.sce-step .msg{font-size:var(--fs-xs);margin:3px 0}.sce-step .msg.e{color:var(--bad);white-space:pre-wrap;font-family:var(--mono)}.sce-step .msg.n{color:var(--dim)}
.sce-sugg{position:relative;flex:1;min-width:130px}.sce-sugg .list{position:absolute;z-index:5;left:0;right:0;top:100%;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r2);max-height:180px;overflow:auto;box-shadow:0 6px 18px rgba(0,0,0,.3)}
.sce-sugg .list button{display:block;width:100%;text-align:left;border:0;background:none;color:var(--ink);padding:4px 8px;font-size:var(--fs-sm)}.sce-sugg .list button:hover,.sce-sugg .list button:focus{background:var(--accent-weak)}.sce-sugg .list small{color:var(--dim);margin-left:6px}
.sce-add{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
.sce-num{width:70px}
.sce-kpis{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0}
.sce-follow details{margin:4px 0}.sce-follow summary{cursor:pointer}
.sce-follow .why{color:var(--dim);font-size:var(--fs-xs);margin-left:6px}
.sce-follow ul.svc-list li{cursor:pointer}
.sce-cmp{width:100%}.sce-cmp td.num,.sce-cmp th.num{text-align:right}
.sce-exp .ed{display:flex;min-height:150px;max-height:260px}
.sce-viol{margin:6px 0;padding:0;list-style:none;font-size:var(--fs-sm)}.sce-viol li{display:flex;gap:6px;padding:2px 0;cursor:pointer}.sce-viol li:hover{text-decoration:underline}.sce-viol li:before{content:"✗";color:var(--bad)}
.sce-res{display:flex;gap:8px;align-items:center;margin:6px 0;font-size:var(--fs-sm)}
.sce-voc td,.sce-voc th{font-size:var(--fs-xs);vertical-align:top}
.sce-src{border:1px solid var(--line);border-radius:var(--r3);padding:6px 8px;background:var(--s1)}
.sce-src pre.cb-hl{max-height:240px}.sce-src .codeblk{max-height:260px}
.sce-rec{display:inline-flex;gap:6px;align-items:center;color:var(--bad);font-weight:600}.sce-rec:before{content:"";width:9px;height:9px;border-radius:50%;background:var(--bad)}
.sce-ro input,.sce-ro select,.sce-ro textarea{pointer-events:none;opacity:.8}
`;
if (typeof document !== 'undefined' && !document.getElementById('sce-css')) { const st = document.createElement('style'); st.id = 'sce-css'; st.textContent = CSS; document.head.appendChild(st); }

const STATE_WORDS = ['off', 'on', 'closed', 'open', 'tilted', 'removed', 'intact'];
const dnState = v => app.i18n.dl('stateValues', v, v);
let draftN = 0;
let ed = null;   // the open editor: { doc, ro, dirty, ... }

const slugName = d => (d.labels && (d.labels[lang] || d.labels.en)) || '';
const debounce = (fn, ms) => { let h = 0; return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); }; };
const download = (name, text, type = 'text/plain') => { const a = document.createElement('a'), u = URL.createObjectURL(new Blob([text], { type })); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 2000); };
const copy = async (text, ok) => { try { await navigator.clipboard.writeText(text); app.notify(ok); } catch { app.notify(t('Could not copy to the clipboard')); } };
const numOrNull = v => (v === '' || v == null || !Number.isFinite(+v) ? null : +v);

let searchIdx = null;
const searchIndex = () => searchIdx || (searchIdx = S.core.allStateful().map(id => { const m = S.thingMeta(id); return m ? { ...m, hay: [m.label, id, m.type, m.room, S.systemName(m.system)].filter(Boolean).join(' ').toLowerCase() } : null; }).filter(Boolean));
const commonStates = ids => { const ms = ids.map(S.thingMeta).filter(Boolean); if (!ms.length) return STATE_WORDS.slice(0, 4); return ms.map(m => m.states).reduce((a, b) => a.filter(x => b.includes(x))); };

export async function openEditor(id, o = {}) {
  const A = app.scenarios, view = initScenarioView(app.svc);
  if (ed) closeEditor({ keepView: true });
  let doc, ro = false;
  if (o.doc) doc = S.core.clone(o.doc);
  else if (id) { const d = A.get(id); if (!d) throw new Error(`No scenario "${id}".`); ro = d.source === 'data'; doc = S.core.clone(d); delete doc._data; if (ro) doc._data = d._data; }
  else doc = S.blank();
  if (!doc.id || /^_draft/.test(doc.id)) doc.id = '_draft-' + (++draftN);
  doc.expect = doc.expect || { shaclTurtle: '', labels: {} }; doc.labels = { en: '', es: '', de: '', ...(doc.labels || {}) }; doc.descriptions = { en: doc.description || '', es: '', de: '', ...(doc.descriptions || {}) };
  ed = { doc, ro, dirty: !!(o.doc || o.imported), saved: !!(id && !ro), recording: false, source: 'form', pick: null, tok: 0, root: view.editorHost(), grid: view.gridHost(), view, offs: [], cmp: false, lit: true, stepState: [] };
  ed.root.hidden = false; ed.grid.style.display = 'none';
  build();
  if (!ro) { for (const ev of ['select']) ed.offs.push(app.on(ev, onSelect)); ed.offs.push(app.on('scenariorecord', () => updateRec()), ...['state', 'weather', 'structure', 'value'].map(ev => app.on(ev, () => { if (A.record.isOn()) updateRec(); }))); }
  ed.offs.push(app.on('scenario', () => { if (ed) { drawRunButtons(); refreshFollow(); } }));
  app.shell.openTab('scenarios'); refreshAll();
  if (o.record && !ro) startRecord();
  return api();
}
function api() { return { doc: ed && ed.doc, close: closeEditor, refresh: refreshAll, startRecord, stopRecord, addStep, setDoc: d => { ed.doc = d; ed.dirty = true; build(); refreshAll(); } }; }
export function closeEditor({ keepView = false } = {}) {
  if (!ed) return; const A = app.scenarios;
  if (A.record.isOn()) A.record.cancel();
  ed.offs.forEach(f => f && f()); A.clearPreview();
  ed.root.hidden = true; ed.root.innerHTML = ''; ed.grid.style.display = ''; const v = ed.view; ed = null;
  if (!keepView) v.render();
}
const A_ = () => app.scenarios;

// ---------------------------------------------------------------- the frame
function build() {
  const { doc, ro } = ed, A = A_(), tpls = (() => { try { return templates(); } catch { return []; } })(), reqs = requirements();
  ed.tpls = tpls; ed.reqs = reqs;
  ed.root.innerHTML = `<div class="sce${ro ? ' sce-ro' : ''}" id="sce">
    <div class="sce-top">
      <button class="btn sm" type="button" id="sceBack">← ${esc(t('Scenarios'))}</button>
      <input class="inp nm" id="sceName" aria-label="${esc(t('Name'))}" placeholder="${esc(t('Name of the scenario'))}" value="${esc(slugName(doc))}" ${ro ? 'readonly' : ''}>
      <select class="sel" id="sceCat" aria-label="${esc(t('Category'))}" ${ro ? 'disabled' : ''}><option value="">${esc(t('Category: automatic'))}</option>${S.CATS.map(c => `<option value="${c.id}">${esc(t(c.label))}</option>`).join('')}</select>
      ${ro ? '' : `<select class="sel" id="sceTpl" aria-label="${esc(t('Start from a template'))}"><option value="">${esc(t('From a template…'))}</option>${tpls.map(x => `<option value="${esc(x.id)}">${esc(x.labels[lang] || x.labels.en)}</option>`).join('')}</select>`}
      <span class="grow"></span>
      <button class="btn sm" type="button" id="sceRec" ${ro ? 'disabled' : ''}><span id="sceRecL">${esc(t('Record'))}</span></button>
      <button class="btn sm primary" type="button" id="sceRun">${icon('play')}${esc(t('Run'))}</button>
      <button class="btn sm" type="button" id="sceStop">${esc(t('Stop'))}</button>
      <button class="btn sm" type="button" id="sceReset" title="${esc(t('Put every state back as the page opens'))}">${esc(t('Reset'))}</button>
      <button class="btn sm" type="button" id="sceCmp" aria-pressed="false">${esc(t('Compare with normal'))}</button>
    </div>
    <div class="sce-top">
      ${ro ? `<span class="muted">${esc(t('A scenario of the data: read-only.'))}</span><button class="btn sm primary" type="button" id="sceDup">${esc(t('Duplicate to edit'))}</button>` : `<button class="btn sm primary" type="button" id="sceSave">${esc(t('Save'))}</button><button class="btn sm" type="button" id="sceDup">${esc(t('Duplicate'))}</button><button class="btn sm" type="button" id="sceDel">${esc(t('Delete'))}</button>`}
      <button class="btn sm" type="button" id="sceExpJson">.scenario.json</button><button class="btn sm" type="button" id="sceExpTtl">.ttl</button>${ro ? '' : `<button class="btn sm" type="button" id="sceImp">${esc(t('Import'))}</button><input type="file" id="sceFile" accept=".json,.ttl,.scenario.json" hidden>`}
      <span class="grow"></span>
      <button class="btn sm" type="button" id="sceSrc" aria-pressed="false">${esc(t('Source'))}</button>
      <button class="btn sm" type="button" id="sceHelp" aria-pressed="false" aria-label="${esc(t('Help'))}">?</button>
    </div>
    <div class="sce-msg" id="sceMsg" role="status"></div>
    <div class="sce-help" id="sceHelpBox" hidden><ol>${[
      t('A scenario says three things: what changes, what follows from it, and what must still hold.'),
      t('What changes: things and the state to put them in, chosen by hand, by picking in 3D or by a SPARQL SELECT; plus weather, date or energy settings.'),
      t('What follows is computed by the page, not written by you: supply along brick:feeds, support along sys:bearsOn, the thermal model.'),
      t('What must still hold is written as SHACL shapes and judged on a small graph of the house in this scenario, built in your browser.'),
      t('The graph files are read-only and the engine has no SPARQL UPDATE: a SELECT chooses, the page changes the state, the shapes judge. An UPDATE you write is translated, not executed.')].map(x => `<li>${esc(x)}</li>`).join('')}</ol></div>
    <div class="sce-src" id="sceSrcBox" hidden></div>
    <div class="sce-cols" id="sceCols">
      <section class="sce-col" id="sceCause" aria-labelledby="sceH1"><h3 id="sceH1"><span>1</span>${esc(t('What changes'))}</h3><p class="sub">${esc(t('The things to act on and the state to give them, and settings of the weather, the date or the energy.'))}</p>
        <label class="muted" for="sceDesc" style="font-size:var(--fs-xs)">${esc(t('Description'))}</label><textarea class="inp" id="sceDesc" rows="2" style="width:100%;min-height:44px;padding:4px 8px" ${ro ? 'readonly' : ''}>${esc(S.docDesc(doc))}</textarea>
        <details style="margin:4px 0"><summary class="muted" style="font-size:var(--fs-xs)">${esc(t('Names in the three languages'))}</summary>${['en', 'es', 'de'].map(l => `<div class="row" style="display:flex;gap:6px;margin:3px 0"><span style="width:22px">${l}</span><input class="inp" data-lab="${l}" style="flex:1" value="${esc(doc.labels[l] || '')}" aria-label="${esc(t('Name'))} ${l}" ${ro ? 'readonly' : ''}></div>`).join('')}</details>
        <div id="sceSteps"></div>
        ${ro ? '' : `<div class="sce-add"><button class="btn sm" type="button" data-add="things">+ ${esc(t('Things'))}</button><button class="btn sm" type="button" data-add="query">+ ${esc(t('SPARQL query'))}</button><button class="btn sm" type="button" data-add="param">+ ${esc(t('Setting'))}</button></div>`}
      </section>
      <section class="sce-col sce-follow" id="sceFollow" aria-labelledby="sceH2"><h3 id="sceH2"><span>2</span>${esc(t('What follows'))}</h3><p class="sub">${esc(t('Computed by the page while you edit. Nothing is applied until you press Run.'))}</p><div id="sceFollowBody"></div></section>
      <section class="sce-col sce-exp" id="sceExpect" aria-labelledby="sceH3"><h3 id="sceH3"><span>3</span>${esc(t('What must still hold'))}</h3><p class="sub">${esc(t('SHACL shapes (Turtle), judged on the state graph of this scenario.'))}</p><div id="sceExpBody"></div></section>
    </div></div>`;
  $('sceCat').value = doc.category || '';
  const root = $('sce'); const narrow = () => root.classList.toggle('narrow', root.clientWidth < 760); narrow(); if (window.ResizeObserver) { const ro2 = new ResizeObserver(narrow); ro2.observe(root); ed.offs.push(() => ro2.disconnect()); }
  bindTop(); document.querySelectorAll('[data-add]').forEach(b => { b.onclick = () => addStep(b.dataset.add); }); drawSteps(); drawExpect();
}

function bindTop() {
  const { ro } = ed, A = A_(), doc = () => ed.doc;
  $('sceBack').onclick = () => closeEditor();
  const touch = () => { ed.dirty = true; setMsg(); schedule(); };
  $('sceName').oninput = e => { if (ro) return; doc().labels[lang] = e.target.value; if (lang !== 'en' && !doc().labels.en) { /* the English name is filled on save */ } const i = document.querySelector(`[data-lab="${lang}"]`); if (i) i.value = e.target.value; touch(); };
  document.querySelectorAll('[data-lab]').forEach(i => { i.oninput = () => { doc().labels[i.dataset.lab] = i.value; if (i.dataset.lab === lang) $('sceName').value = i.value; touch(); }; });
  $('sceDesc').oninput = e => { if (ro) return; doc().descriptions[lang] = e.target.value; if (lang === 'en' || !doc().descriptions.en) doc().description = doc().descriptions.en || e.target.value; touch(); };
  $('sceCat').onchange = e => { doc().category = e.target.value; touch(); };
  if ($('sceTpl')) $('sceTpl').onchange = e => { const x = ed.tpls.find(q => q.id === e.target.value); e.target.value = ''; if (!x) return; const d = S.core.clone(x); d.id = doc().id; d.source = 'mine'; d.tags = []; ed.doc = d; ed.dirty = true; build(); refreshAll(); };
  $('sceRec').onclick = () => (A.record.isOn() ? stopRecord() : startRecord());
  $('sceRun').onclick = async () => { try { A.clearPreview(); await A.run(S.core.clone(withName(ed.doc))); } catch (e) { setMsg([String(e.message || e)]); } };
  $('sceStop').onclick = () => A.stop();
  $('sceReset').onclick = () => A.reset();
  $('sceCmp').onclick = e => { ed.cmp = !ed.cmp; e.currentTarget.setAttribute('aria-pressed', String(ed.cmp)); refreshFollow(); };
  $('sceSrc').onclick = e => { ed.source = ed.source === 'form' ? 'ttl' : 'form'; e.currentTarget.setAttribute('aria-pressed', String(ed.source !== 'form')); drawSource(); };
  $('sceHelp').onclick = e => { const b = $('sceHelpBox'); b.hidden = !b.hidden; e.currentTarget.setAttribute('aria-pressed', String(!b.hidden)); };
  $('sceExpJson').onclick = () => download((ed.doc.id || 'scenario') + '.scenario.json', S.toJson(withName(ed.doc)), 'application/json');
  $('sceExpTtl').onclick = () => download((ed.doc.id || 'scenario') + '.ttl', S.toTurtle(withName(ed.doc)), 'text/turtle');
  if (!ro) {
    $('sceDup').onclick = () => openEditor(null, { doc: dupWorking() });
    $('sceSave').onclick = () => save();
    let armed = 0; $('sceDel').onclick = e => {
      if (!ed.saved) { closeEditor(); return; }
      if (!armed) { armed = 1; e.currentTarget.textContent = t('Delete? Click again'); setTimeout(() => { armed = 0; const b = $('sceDel'); if (b) b.textContent = t('Delete'); }, 3000); return; }
      try { A.remove(ed.doc.id); closeEditor(); } catch (err) { setMsg([String(err.message || err)]); }
    };
    $('sceImp').onclick = () => $('sceFile').click();
    $('sceFile').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; try { const d = A.import(await f.text(), f.name); d.id = ed.doc.id; ed.doc = d; ed.dirty = true; build(); refreshAll(); } catch (err) { setMsg([String(err.message || err)]); } };
  } else {
    $('sceDup').onclick = () => { const c = A.duplicate(ed.doc.id); openEditor(null, { doc: c }); };
  }
}
// the document with a name in every field the formats need
function withName(d) { const o = d; if (!o.labels.en) o.labels.en = o.labels[lang] || o.labels.es || o.labels.de || ''; return o; }
function dupWorking() { const c = S.core.clone(withName(ed.doc)); delete c._data; c.source = 'mine'; c.id = '_draft-' + (++draftN); for (const l of ['en', 'es', 'de']) if (c.labels[l]) c.labels[l] += ' (' + { en: 'copy', es: 'copia', de: 'Kopie' }[l] + ')'; c.category = c.category || S.docCategory(c); return c; }
function save() {
  const A = A_(), d = withName(ed.doc);
  if (!d.labels.en.trim()) { setMsg([t('Give the scenario a name first.')]); $('sceName').focus(); return; }
  try {
    const r = A.save(d); d.id = r.id; ed.saved = true; ed.dirty = false;
    setMsg([], [], r.stored ? t('Saved in this browser as "{id}".', { id: r.id }) : t('Could not store it in this browser (private window?). Export it to keep it.'));
  } catch (e) { setMsg([String(e.message || e)]); }
}
let lastMsg = { errors: [], warnings: [], ok: '' };
function setMsg(errors, warnings, ok) {
  if (errors !== undefined) lastMsg = { errors: errors || [], warnings: warnings || [], ok: ok || '' };
  const b = $('sceMsg'); if (!b) return;
  b.innerHTML = lastMsg.errors.map(m => `<span class="e">✗ ${esc(m)}</span>`).join('') + lastMsg.warnings.map(m => `<span class="w">! ${esc(m)}</span>`).join('') + (lastMsg.ok ? `<span class="o">✓ ${esc(lastMsg.ok)}</span>` : '') + (ed.dirty && !lastMsg.ok ? `<span class="muted" style="font-size:var(--fs-xs)">${esc(t('Not saved'))}</span>` : '');
}

// ---------------------------------------------------------------- record
function startRecord() {
  const A = A_(); A.record.start(); ed.recording = true; $('sceRecL').innerHTML = `<span class="sce-rec">${esc(t('Stop recording'))}</span>`; updateRec();
  app.notify(t('Recording: switch breakers, close valves, open windows, set the weather… then press Stop recording.'));
}
function updateRec() { const A = A_(), b = $('sceRec'); if (!b) return; const on = A.record.isOn(); if (on) { const n = A.record.steps().length; b.title = t('{n} changes so far', { n }); b.dataset.n = String(n); $('sceRecL').innerHTML = `<span class="sce-rec">${esc(t('Stop recording'))} (${n})</span>`; } else $('sceRecL').textContent = t('Record'); }
function stopRecord() {
  const A = A_(), steps = A.record.stop(); ed.recording = false; updateRec();
  ed.doc.steps.push(...steps); ed.dirty = true; drawSteps(); refreshAll();
  app.notify(steps.length === 1 ? t('{n} step recorded.', { n: 1 }) : t('{n} steps recorded.', { n: steps.length }));
}

// ---------------------------------------------------------------- column 1: the steps
function addStep(kind) {
  const st = kind === 'query' ? { select: { sparql: 'SELECT ?thing WHERE {\n  ?thing a sys:Breaker .\n}' }, set: { state: 'off' } } : kind === 'param' ? { param: { weather: { preset: 'rain' } } } : { select: { ids: [] }, set: { state: 'off' } };
  ed.doc.steps.push(st); ed.dirty = true; drawSteps(); refreshAll();
}
function onSelect(e) {
  if (!ed || ed.pick == null) return; const st = ed.doc.steps[ed.pick]; if (!st || !st.select || !st.select.ids) return;
  const id = e && e.id; if (id && S.kindOf(id) && !st.select.ids.includes(id)) { st.select.ids.push(id); ed.dirty = true; drawSteps(); refreshAll(); }
}
const stepKind = st => (st.param ? 'param' : st.select && st.select.sparql != null ? 'query' : 'things');
const optStates = (list, cur) => (list.includes(cur) || !cur ? list : [cur, ...list]).map(v => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(dnState(v))}</option>`).join('');
function drawSteps() {
  const box = $('sceSteps'); if (!box) return; const { doc, ro } = ed;
  if (!doc.steps.length) { box.innerHTML = `<p class="muted" style="font-size:var(--fs-sm)">${esc(t('No steps yet. Add things, a SPARQL query or a setting, or press Record and do it in the page.'))}</p>`; return; }
  box.innerHTML = doc.steps.map((st, i) => `<div class="sce-step" data-i="${i}" id="sceStep${i}"><div class="hd"><b>${esc(t('Step {n}', { n: i + 1 }))} · ${esc(({ things: t('Things'), query: t('SPARQL query'), param: t('Setting') })[stepKind(st)])}</b>${ro ? '' : `<button class="btn sm ghost" type="button" data-mv="-1" aria-label="${esc(t('Move up'))}">↑</button><button class="btn sm ghost" type="button" data-mv="1" aria-label="${esc(t('Move down'))}">↓</button><button class="btn sm ghost" type="button" data-rm="1" aria-label="${esc(t('Remove the step'))}">✕</button>`}</div><div class="body"></div></div>`).join('');
  doc.steps.forEach((st, i) => fillStep(box.children[i], st, i));
  box.onclick = e => {
    const el = e.target.closest('.sce-step'); if (!el || ed.ro) return; const i = +el.dataset.i;
    if (e.target.closest('[data-rm]')) { doc.steps.splice(i, 1); if (ed.pick === i) ed.pick = null; ed.dirty = true; drawSteps(); refreshAll(); }
    else if (e.target.closest('[data-mv]')) { const d = +e.target.closest('[data-mv]').dataset.mv, j = i + d; if (j >= 0 && j < doc.steps.length) { [doc.steps[i], doc.steps[j]] = [doc.steps[j], doc.steps[i]]; ed.dirty = true; drawSteps(); refreshAll(); } }
  };
}
function chipFor(id, i, ro) { const m = S.thingMeta(id); return `<span class="chip" title="${esc(id)}">${esc(m ? m.label.split(',')[0] : id)}${ro ? '' : `<button type="button" data-del="${esc(id)}" aria-label="${esc(t('Remove {name}', { name: m ? m.label : id }))}">×</button>`}</span>`; }
function fillStep(el, st, i) {
  const body = el.querySelector('.body'), k = stepKind(st), { ro } = ed;
  const touch = () => { ed.dirty = true; setMsg(); schedule(); };
  if (k === 'things') {
    const ids = st.select.ids, common = commonStates(ids);
    body.innerHTML = `<div class="chips">${ids.slice(0, 60).map(id => chipFor(id, i, ro)).join('')}${ids.length > 60 ? `<span class="chip">+${ids.length - 60}</span>` : ''}</div>
      ${ro ? '' : `<div class="row"><div class="sce-sugg"><input class="inp" style="width:100%" type="search" autocomplete="off" placeholder="${esc(t('Search a thing to add…'))}" aria-label="${esc(t('Search a thing to add'))}"><div class="list" hidden></div></div><button class="btn sm" type="button" data-sel>${esc(t('Add the selected'))}</button><button class="btn sm" type="button" data-pick aria-pressed="${ed.pick === i}">${esc(t('Pick in 3D'))}</button></div>`}
      <div class="row"><span>${esc(t('set to'))}</span><select class="sel" data-state aria-label="${esc(t('State'))}" ${ro ? 'disabled' : ''}>${optStates(common, st.set && st.set.state)}</select></div>`;
    const inp = body.querySelector('input'), list = body.querySelector('.list');
    body.onclick = e => {
      const del = e.target.closest('[data-del]'); if (del && !ro) { st.select.ids = st.select.ids.filter(x => x !== del.dataset.del); touch(); fillStep(el, st, i); refreshAll(); return; }
      if (e.target.closest('[data-sel]')) { const s = app.selectedInfo && app.selectedInfo(); if (s && S.kindOf(s.id) && !st.select.ids.includes(s.id)) { st.select.ids.push(s.id); touch(); fillStep(el, st, i); refreshAll(); } else app.notify(t('Select a thing with a state first (a breaker, a valve, a window…).')); return; }
      if (e.target.closest('[data-pick]')) { ed.pick = ed.pick === i ? null : i; drawSteps(); if (ed.pick != null) app.notify(t('Click things in the 3D view to add them.')); return; }
      const sg = e.target.closest('[data-add-id]'); if (sg) { if (!st.select.ids.includes(sg.dataset.addId)) st.select.ids.push(sg.dataset.addId); touch(); fillStep(el, st, i); refreshAll(); }
    };
    if (inp) inp.oninput = () => {
      const q = inp.value.trim().toLowerCase(); if (!q) { list.hidden = true; return; } const vs = searchVariants(q);
      const hits = searchIndex().filter(m => vs.some(v => m.hay.includes(v)) && !st.select.ids.includes(m.id)).slice(0, 8);
      list.innerHTML = hits.map(m => `<button type="button" data-add-id="${esc(m.id)}">${esc(m.label.split(',')[0])}<small>${esc(m.room ? roomLabel(m.room) : '')} ${esc(S.systemName(m.system))}</small></button>`).join('') || `<div class="muted" style="padding:4px 8px">${esc(t('Nothing matches.'))}</div>`; list.hidden = false;
    };
    if (inp) inp.onkeydown = e => { if (e.key === 'Escape') list.hidden = true; if (e.key === 'Enter') { const f = list.querySelector('[data-add-id]'); if (f) f.click(); } };
    body.querySelector('[data-state]').onchange = e => { st.set = { state: e.target.value }; touch(); refreshAll(); };
  } else if (k === 'query') {
    const mode = ed.stepState[i] && ed.stepState[i].mode || 'select', upd = mode === 'update';
    body.innerHTML = `<div class="row"><span class="scv-seg" role="group" aria-label="${esc(t('Format'))}"><button type="button" data-mode="select" aria-pressed="${!upd}">SELECT</button><button type="button" data-mode="update" aria-pressed="${upd}">${esc(t('SPARQL UPDATE'))}</button></span><button class="btn sm" type="button" data-pfx>${esc(t('Prefixes'))}</button><button class="btn sm primary" type="button" data-prev>${esc(t('Preview targets'))}</button></div>
      <div class="ed" data-ed></div><div class="msg e" data-err hidden></div><div class="msg n" data-note>${upd ? esc(t('Translated to a SELECT and a state, not executed as an update: the graph files are read-only and the engine has no UPDATE.')) : esc(t('Rows are the things to act on. Use ?thing, or the first variable.'))}</div>
      <div class="row"><span>${esc(t('set to'))}</span><select class="sel" data-state aria-label="${esc(t('State'))}" ${ro ? 'disabled' : ''}></select></div><div data-targets></div>`;
    const sel = body.querySelector('[data-state]'), errBox = body.querySelector('[data-err]');
    const cur = { text: upd ? (S.toUpdate(st) || '') : st.select.sparql };
    if (upd && !cur.text) { cur.text = `-- ${t('This query cannot be shown as an UPDATE')}`; }
    const editor = makeEditor(body.querySelector('[data-ed]'), { value: cur.text, label: upd ? t('SPARQL UPDATE') : t('SPARQL query'), onRun: () => preview(i) });
    if (ro) editor.ta.readOnly = true;
    sel.innerHTML = optStates(STATE_WORDS.filter((v, j, a) => a.indexOf(v) === j), st.set && st.set.state);
    const onText = debounce(() => {
      errBox.hidden = true;
      if (upd) { try { const [ns, ...rest] = S.parseUpdate(editor.get()); st.select = ns.select; st.set = ns.set; if (ns.select.sparql != null) sel.value = ns.set.state; touch(); if (rest.length || ns.select.ids) { ed.doc.steps.splice(i + 1, 0, ...rest); ed.stepState[i] = null; drawSteps(); } refreshAll(); } catch (e) { errBox.textContent = String(e.message || e); errBox.hidden = false; } }
      else { st.select = { sparql: editor.get() }; touch(); refreshAll(); }
    }, 350);
    editor.ta.addEventListener('input', onText);
    sel.onchange = () => { st.set = { state: sel.value }; touch(); refreshAll(); };
    body.querySelectorAll('[data-mode]').forEach(b => { b.onclick = () => { if (b.dataset.mode === (upd ? 'update' : 'select')) return; ed.stepState[i] = { mode: b.dataset.mode }; fillStep(el, st, i); }; });
    body.querySelector('[data-pfx]').onclick = () => { const add = app.i18n && S.withPrefixes(editor.get()); if (add && add.offset) editor.set(add.text); else app.notify(t('Every prefix the query uses is declared.')); onText(); };
    body.querySelector('[data-prev]').onclick = () => preview(i);
    if (ro) body.querySelector('[data-prev]').disabled = false;
  } else {
    const p = st.param, kind = p.weather ? 'weather' : p.time ? 'time' : 'energy';
    const W = app.weather, presets = W ? Object.keys(W.presets || {}) : [];
    body.innerHTML = `<div class="row"><select class="sel" data-kind aria-label="${esc(t('Kind of setting'))}" ${ro ? 'disabled' : ''}><option value="weather">${esc(t('Weather'))}</option><option value="time">${esc(t('Date and time'))}</option><option value="energy">${esc(t('Energy what-if'))}</option></select></div><div data-fields></div><div class="msg e" data-err hidden></div>`;
    body.querySelector('[data-kind]').value = kind; const f = body.querySelector('[data-fields]'), err = body.querySelector('[data-err]');
    const chk = () => { try { S.checkParam(st.param); err.hidden = true; } catch (e) { err.textContent = String(e.message || e); err.hidden = false; } };
    if (kind === 'weather') {
      const w = p.weather;
      f.innerHTML = `<div class="row"><select class="sel" data-preset aria-label="${esc(t('Weather preset'))}"><option value="">—</option>${presets.map(x => `<option value="${esc(x)}"${w.preset === x ? ' selected' : ''}>${esc(S.presetName(x))}</option>`).join('')}</select></div><div class="row">${[['dT', 'ΔT K'], ['cloud', t('cloud 0–1')], ['rain', t('rain mm/h')], ['wind', t('wind m/s')]].map(([k2, lab]) => `<label class="muted" style="font-size:var(--fs-xs)">${esc(lab)} <input class="inp sce-num" type="number" step="any" data-f="${k2}" value="${w[k2] ?? ''}" ${ro ? 'readonly' : ''}></label>`).join('')}</div>`;
      const upd2 = () => { const o = {}; const pr = f.querySelector('[data-preset]').value; if (pr) o.preset = pr; f.querySelectorAll('[data-f]').forEach(i2 => { const v = numOrNull(i2.value); if (v != null) o[i2.dataset.f] = v; }); st.param = { weather: o }; chk(); touch(); refreshAll(); };
      f.oninput = upd2; f.onchange = upd2;
    } else if (kind === 'time') {
      const tm = p.time; f.innerHTML = `<div class="row"><input class="inp" type="date" data-d value="${esc(tm.date)}" aria-label="${esc(t('Date'))}" ${ro ? 'readonly' : ''}><label class="muted" style="font-size:var(--fs-xs)">${esc(t('hour'))} <input class="inp sce-num" type="number" min="0" max="24" step="0.25" data-h value="${tm.time}" ${ro ? 'readonly' : ''}></label></div>`;
      const upd2 = () => { st.param = { time: { date: f.querySelector('[data-d]').value, time: +f.querySelector('[data-h]').value } }; chk(); touch(); refreshAll(); };
      f.oninput = upd2; f.onchange = upd2;
    } else {
      f.innerHTML = `<textarea class="inp" data-j rows="3" style="width:100%;padding:4px 8px;font-family:var(--mono)" aria-label="${esc(t('Energy parameters (JSON)'))}" ${ro ? 'readonly' : ''}>${esc(JSON.stringify(p.energy || {}, null, 1))}</textarea><div class="msg n">${esc(t('The parameters of the energy model, e.g. {"batteryScale": 0}. Open the Energy tab for the list.'))}</div>`;
      f.oninput = () => { try { st.param = { energy: JSON.parse(f.querySelector('[data-j]').value) }; chk(); } catch (e) { err.textContent = t('Not valid JSON: {m}', { m: e.message }); err.hidden = false; return; } touch(); refreshAll(); };
    }
    body.querySelector('[data-kind]').onchange = e => { st.param = e.target.value === 'weather' ? { weather: { preset: presets.includes('rain') ? 'rain' : presets[0] || '' } } : e.target.value === 'time' ? { time: { date: app.sun.get().date, time: 3 } } : { energy: {} }; touch(); fillStep(el, st, i); refreshAll(); };
    chk();
  }
}
// run a query step and list what it returns; light the targets up in 3D
async function preview(i) {
  const st = ed.doc.steps[i], el = $('sceStep' + i); if (!el) return; const box = el.querySelector('[data-targets]'), err = el.querySelector('[data-err]');
  box.innerHTML = `<span class="muted">${esc(t('Running…'))}</span>`;
  try {
    const q = await S.runSelect(st.select.sparql), state = st.set && st.set.state, ok = [], skip = [];
    for (const id of q.ids) { const m = S.thingMeta(id); (m && state && m.states.includes(state) ? ok : skip).push(id); }
    box.innerHTML = `<div class="msg n"><b>${nf(q.ids.length)}</b> ${esc(q.ids.length === 1 ? t('target') : t('targets'))} · ${q.ms} ms${q.skipped.length ? ' · ' + esc(t('{n} rows are not things with a state', { n: q.skipped.length })) : ''}${skip.length ? ' · ' + esc(t('{n} do not accept "{state}"', { n: skip.length, state: dnState(state) })) : ''}</div><div class="chips">${q.ids.slice(0, 14).map(id => chipFor(id, i, true)).join('')}${q.ids.length > 14 ? `<span class="chip">+${q.ids.length - 14}</span>` : ''}</div>`;
    if (err) err.hidden = true;
    const picks = q.ids.filter(id => app.svc.thingFor(id)), idxs = q.ids.filter(id => !app.svc.thingFor(id)).map(id => (app.nodeByGuid.get(id) || {}).i).filter(x => x != null);
    app.showResult({ label: t('Targets of step {n}', { n: i + 1 }), cols: [{ k: 'thing', h: t('Thing') }, { k: 'state', h: t('State') }], rows: q.ids.map(id => ({ thing: (S.thingMeta(id) || {}).label || id, state: (S.thingMeta(id) || {}).def || '', __p: app.svc.thingFor(id) ? id : undefined })), idxs, picks, query: st.select.sparql, source: 'scenario-editor' }, { open: false });
    return q;
  } catch (e) { box.innerHTML = `<div class="msg e">${esc(String(e.message || e))}</div>`; }
}

// ---------------------------------------------------------------- column 2: what follows
let followTok = 0;
async function refreshFollow() {
  const box = $('sceFollowBody'); if (!box || !ed) return; const tok = ++followTok, A = A_(), doc = ed.doc;
  let p; try { p = await S.plan(doc); } catch (e) { box.innerHTML = `<p class="msg e">${esc(String(e.message || e))}</p>`; return; }
  if (tok !== followTok || !ed) return;
  const running = A.active() && A.active().id === doc.id, imp = S.impactOf(p.assign), sum = { roomFrac: imp.roomFrac };
  const svc = app.svc, byRoom = svc.byRoom(imp.affected), view = ed.view;
  document.querySelectorAll('.sce-step').forEach(el => { const i = +el.dataset.i, r = p.steps[i]; el.classList.toggle('bad', !!(r && r.error)); });
  if (ed.lit && !A.record.isOn() && !running) A.preview(doc).catch(() => {}); else if (!ed.lit && !running) A.clearPreview();
  const sysEnt = Object.entries(imp.bySystem).sort((a, b) => b[1] - a[1]);
  box.innerHTML = `<div class="muted" style="font-size:var(--fs-xs)">${esc(running ? t('Running now.') : t('A preview: nothing is applied.'))}</div>
    <div class="sce-kpis"><span class="chip"><b>${nf(imp.affected.length)}</b> ${esc(t('things'))}</span><span class="chip"><b>${imp.affectedRuns.length}</b> ${esc(t('cables or pipes'))}</span><span class="chip"><b>${imp.systems.length}</b> ${esc(t('systems'))}</span><span class="chip"><b>${imp.rooms.length}</b> ${esc(t('rooms'))}</span><span class="chip"><b>${imp.changed.length}</b> ${esc(t('changed'))}</span>${p.params.length ? `<span class="chip">${esc(t('+ {n} settings', { n: p.params.length }))}</span>` : ''}</div>
    <div class="sc-plan" style="max-width:340px;margin:4px 0">${view.plan(sum)}</div>
    <div class="sce-kpis">${sysEnt.map(([id, n]) => `<span class="chip"><i style="background:${(svc.sys.get(id) || {}).color || '#8895aa'}"></i>${esc(S.systemName(id))} <b>${n}</b></span>`).join('')}</div>
    <label class="opt" style="min-height:0"><input type="checkbox" id="sceLit" ${ed.lit ? 'checked' : ''}><span>${esc(t('Light it up in 3D'))}</span></label>
    <div id="sceList"></div>
    ${imp.unsupported.length ? `<p class="note">${esc(t('{n} things lose their support (no load path to the ground).', { n: imp.unsupported.length }))}</p>` : ''}
    ${(() => { const q = S.feedsSparql(imp.changed, p.assign); return q ? `<details><summary class="muted">${esc(t('The SPARQL over the supply links'))}</summary>${codeBlock(q, { pretty: true, label: t('The SPARQL over the supply links') })}</details>` : `<p class="note">${esc(t('No supply link is cut, so there is no SPARQL over feeds for this scenario.'))}</p>`; })()}
    <div id="sceCmpBox"></div>`;
  $('sceLit').onchange = e => { ed.lit = e.target.checked; refreshFollow(); };
  const lb = $('sceList');
  for (const room of Object.keys(byRoom).sort()) {
    const d = document.createElement('details'); d.innerHTML = `<summary>${esc(room === 'Outside or no room' ? t('Outside or no room') : roomLabel(room))} <span class="badge">${byRoom[room].length}</span></summary>`;
    const ul = document.createElement('ul'); ul.className = 'svc-list';
    for (const id of byRoom[room].slice(0, 80)) { const m = S.thingMeta(id) || { label: id }, rs = imp.reasonFor(id); const li = document.createElement('li'); li.tabIndex = 0; li.setAttribute('role', 'button'); li.innerHTML = `<span>${esc(m.label.split(',')[0])}</span><span class="why">${esc(rs ? rs.display : imp.unsupported.includes(id) ? t('no load path to the ground') : '')}</span>`; li.onclick = () => app.select(id); ul.appendChild(li); }
    if (byRoom[room].length > 80) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = '+' + (byRoom[room].length - 80); ul.appendChild(li); }
    d.appendChild(ul); lb.appendChild(d);
  }
  if (!imp.affected.length) lb.innerHTML = `<p class="muted">${esc(p.errors.length ? t('Fix the steps first.') : t('Nothing else is affected.'))}</p>`;
  if (ed.cmp) drawCompare(imp);
  setMsg(p.errors, p.warnings, lastMsg.ok);
  // keep the preview of the expectations current
  scheduleExpect();
}
function drawCompare(imp) {
  const box = $('sceCmpBox'); if (!box) return; const svc = app.svc;
  const tot = {}, totR = {}; for (const x of svc.nodes) { tot[x.system] = (tot[x.system] || 0) + 1; if (x.room) totR[x.room] = (totR[x.room] || 0) + 1; }
  const row = (label, n, a) => `<tr><td>${esc(label)}</td><td class="num">${n}</td><td class="num">${n - a}</td><td class="num">${a ? '−' + a : '0'}</td><td class="num">${n ? Math.round(100 * a / n) : 0}%</td></tr>`;
  const head = h => `<thead><tr><th>${esc(h)}</th><th class="num">${esc(t('Normal'))}</th><th class="num">${esc(t('Scenario'))}</th><th class="num">${esc(t('Lost'))}</th><th class="num">%</th></tr></thead>`;
  const sysRows = Object.keys(tot).filter(s => imp.bySystem[s]).map(s => row(S.systemName(s), tot[s], imp.bySystem[s]));
  const roomRows = Object.keys(imp.byRoom).filter(r => imp.byRoom[r]).map(r => row(roomLabel(r), totR[r] || 0, imp.byRoom[r]));
  box.innerHTML = `<table class="tbl sce-cmp" id="sceCmpTbl">${head(t('System'))}<tbody>${sysRows.join('') || `<tr><td colspan="5">—</td></tr>`}</tbody></table><table class="tbl sce-cmp" style="margin-top:6px">${head(t('Room'))}<tbody>${roomRows.join('') || `<tr><td colspan="5">—</td></tr>`}</tbody></table>`;
}

// ---------------------------------------------------------------- column 3: what must still hold
let expTok = 0;
function drawExpect() {
  const box = $('sceExpBody'); if (!box) return; const { doc, ro } = ed;
  box.innerHTML = `${ro ? '' : `<div class="row" style="display:flex;gap:6px;margin-bottom:4px"><select class="sel" id="sceReq" aria-label="${esc(t('Add a requirement'))}" style="flex:1;min-width:0"><option value="">${esc(t('Add a requirement…'))}</option>${ed.reqs.map(r => `<option value="${esc(r.id)}">${esc(r.labels[lang] || r.labels.en)}</option>`).join('')}</select></div>`}
    <div class="ed" id="sceShapes"></div>
    <div class="sce-res"><button class="btn sm primary" type="button" id="sceCheck">${esc(t('Check'))}</button><span id="sceVerdict" role="status"></span></div>
    <ul class="sce-viol" id="sceViol"></ul>
    <div class="row" style="display:flex;flex-wrap:wrap;gap:6px"><button class="btn sm" type="button" id="sceNt">${esc(t('Download the state graph'))}</button><button class="btn sm" type="button" id="sceQ" aria-pressed="false">${esc(t('Query the state graph'))}</button></div>
    <div id="sceQBox" hidden style="margin-top:6px"></div>
    <details style="margin-top:6px"><summary class="muted">${esc(t('The vocabulary of the state graph'))}</summary><table class="tbl sce-voc"><tbody>${G.VOCAB.map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${esc(v)}</td></tr>`).join('')}</tbody></table></details>`;
  const e = makeEditor($('sceShapes'), { value: doc.expect.shaclTurtle || '', label: t('SHACL shapes (Turtle)'), onRun: () => checkNow() });
  if (ro) e.ta.readOnly = true; ed.shapes = e;
  e.ta.addEventListener('input', debounce(() => { doc.expect.shaclTurtle = e.get(); ed.dirty = true; setMsg(); checkNow(); }, 500));
  if ($('sceReq')) $('sceReq').onchange = ev => { const r = ed.reqs.find(x => x.id === ev.target.value); ev.target.value = ''; if (!r) return; e.set(addRequirement(e.get(), r)); doc.expect.shaclTurtle = e.get(); ed.dirty = true; checkNow(); };
  $('sceCheck').onclick = () => checkNow();
  $('sceNt').onclick = async () => { try { const g = await A_().stateGraph(S.core.clone(doc), { thermal: true }); download((doc.id || 'scenario') + '.state.nt', g.text, 'application/n-triples'); app.notify(t('State graph: {n} triples', { n: nf(g.triples) })); } catch (err) { setMsg([String(err.message || err)]); } };
  $('sceQ').onclick = ev => { const qb = $('sceQBox'); qb.hidden = !qb.hidden; ev.currentTarget.setAttribute('aria-pressed', String(!qb.hidden)); if (!qb.hidden && !qb.dataset.built) buildQuery(); };
}
function buildQuery() {
  const qb = $('sceQBox'); qb.dataset.built = '1';
  const examples = [[t('What is off right now'), 'SELECT ?thing ?label ?reason WHERE {\n  ?thing sys:isLive false ; rdfs:label ?label ; sys:reason ?reason .\n} ORDER BY ?label'], [t('What the scenario set'), 'SELECT ?thing ?label ?state WHERE {\n  ?thing sys:changed true ; sys:state ?state ; rdfs:label ?label .\n} ORDER BY ?label'], [t('Lights without power, by room'), 'SELECT ?room (COUNT(?l) AS ?lights) WHERE {\n  ?l a sys:LightCeiling ; sys:isLive false ; sys:inRoom ?r .\n  ?r rdfs:label ?room .\n} GROUP BY ?room']];
  qb.innerHTML = `<div class="row" style="display:flex;gap:6px;margin-bottom:4px"><select class="sel" id="sceQSel" aria-label="${esc(t('Example queries'))}" style="flex:1;min-width:0">${examples.map(([l], i) => `<option value="${i}">${esc(l)}</option>`).join('')}</select><button class="btn sm primary" type="button" id="sceQRun">${icon('play')}${esc(t('Run'))}</button></div><div class="ed" id="sceQEd" style="display:flex;min-height:90px;max-height:200px"></div><div id="sceQOut" style="margin-top:4px;overflow:auto;max-height:240px"></div>`;
  const qe = makeEditor($('sceQEd'), { value: examples[0][1], label: t('SPARQL query on the state graph'), onRun: () => runQ() });
  $('sceQSel').onchange = e => qe.set(examples[+e.target.value][1]);
  const runQ = async () => {
    const out = $('sceQOut'); out.innerHTML = `<span class="muted">${esc(t('Running…'))}</span>`;
    try {
      const g = await A_().stateGraph(S.core.clone(ed.doc), { thermal: true }), r = await G.queryState(g.text, qe.get());
      out.innerHTML = `<div class="muted" style="font-size:var(--fs-xs)">${esc(r.rows.length === 1 ? t('{n} row', { n: nf(r.rows.length) }) : t('{n} rows', { n: nf(r.rows.length) }))} · ${r.ms} ms</div><table class="tbl" id="sceQTbl"><thead><tr>${r.vars.map(v => `<th>${esc(v)}</th>`).join('')}</tr></thead><tbody>${r.rows.slice(0, 200).map(row => `<tr>${r.vars.map(v => { const val = row[v], isThing = r.picks.includes(val); return `<td class="${isThing ? 'ref' : ''}" ${isThing ? `data-id="${esc(val)}"` : ''}>${esc(isThing ? (S.thingMeta(val) || {}).label || val : val)}</td>`; }).join('')}</tr>`).join('')}</tbody></table>`;
      out.querySelectorAll('td.ref').forEach(td => { td.onclick = () => { try { app.select(td.dataset.id); } catch { /* not selectable */ } }; });
    } catch (e) { out.innerHTML = `<div class="msg e">${esc(String(e.message || e))}</div>`; }
  };
  $('sceQRun').onclick = runQ;
}
const scheduleExpect = debounce(() => checkNow(), 400);
async function checkNow() {
  if (!ed || !$('sceVerdict')) return; const tok = ++expTok, doc = ed.doc, v = $('sceVerdict'), vl = $('sceViol'), A = A_();
  const text = (doc.expect.shaclTurtle || '').trim();
  if (!text) { v.textContent = t('No requirements yet.'); vl.innerHTML = ''; return; }
  v.innerHTML = `<span class="muted">${esc(t('Checking…'))}</span>`;
  try {
    const r = await G.evaluate(S.core.clone(doc)); if (tok !== expTok || !ed) return;
    ed.lastExp = r;
    v.innerHTML = `${r.conforms ? `<b class="scen-ok">✓ ${esc(t('Holds'))}</b>` : `<b class="scen-no">✗ ${esc(r.count === 1 ? t('{n} violation', { n: r.count }) : t('{n} violations', { n: r.count }))}</b>`} <span class="muted">${r.triples ? nf(r.triples) + ' ' + t('triples') + ' · ' : ''}${r.buildMs} ms + ${r.ms} ms${r.thermalNeedsRun ? ' · ' + t('temperatures need the scenario running') : ''}</span>`;
    vl.innerHTML = r.violations.slice(0, 100).map((x, n) => `<li data-n="${n}" tabindex="0" role="button">${esc(x.id ? S.nameForId(x.id) : shortTerm('<' + x.focus + '>'))}${x.message ? ' — ' + esc(x.message) : ''}</li>`).join('');
    vl.onclick = e => { const li = e.target.closest('li'); if (li) { const x = r.violations[+li.dataset.n]; if (x && x.id) try { app.select(x.id); } catch { /* not a selectable thing */ } } };
    const ids = r.violations.map(x => x.id).filter(Boolean).filter(id => app.svc.thingFor(id));
    if (ids.length) app.svc.setTint('scen', ids, () => 0xff2b2b); else if (!(A.active() && A.active().id === doc.id)) refreshFollowTint();
  } catch (e) { if (tok !== expTok || !ed) return; v.innerHTML = `<span class="scen-no">${esc(String(e.message || e))}</span>`; vl.innerHTML = ''; }
}
const refreshFollowTint = () => { if (ed && ed.lit && !A_().record.isOn()) A_().preview(ed.doc).catch(() => {}); };

// ---------------------------------------------------------------- the source view
function drawSource() {
  const box = $('sceSrcBox'); if (!box) return; if (ed.source === 'form') { box.hidden = true; return; } box.hidden = false;
  const render = () => {
    const d = withName(ed.doc), text = ed.source === 'ttl' ? S.toTurtle(d) : S.toJson(d);
    box.innerHTML = `<div class="row" style="display:flex;gap:6px;align-items:center;margin-bottom:4px"><span class="scv-seg" role="group" aria-label="${esc(t('Format'))}"><button type="button" data-fmt="ttl" aria-pressed="${ed.source === 'ttl'}">Turtle</button><button type="button" data-fmt="json" aria-pressed="${ed.source === 'json'}">JSON</button></span><button class="btn sm" type="button" id="sceCopy">${icon('copy')}${esc(t('Copy'))}</button><span class="muted" style="font-size:var(--fs-xs)">${esc(t('Read-only: change the scenario in the form. The Turtle carries the same document, and the shapes, so that it can be imported again.'))}</span></div>${codeBlock(text, { label: t('Source') })}`;
    box.querySelectorAll('[data-fmt]').forEach(b => { b.onclick = () => { ed.source = b.dataset.fmt; render(); }; });
    $('sceCopy').onclick = () => copy(text, t('Copied'));
  };
  render();
}

// ---------------------------------------------------------------- run buttons, global refresh
function drawRunButtons() { const A = A_(), a = A.active(), on = !!a && a.id === ed.doc.id; const r = $('sceRun'); if (r) { r.classList.toggle('on', on); r.setAttribute('aria-pressed', String(on)); } }
const validate = debounce(async () => { if (!ed || A_().record.isOn()) return; const doc = ed.doc; try { const v = await A_().validate(S.core.clone(doc)); if (!ed || doc !== ed.doc) return; setMsg(v.errors, v.warnings, ed.dirty ? '' : lastMsg.ok); } catch (e) { setMsg([String(e.message || e)]); } }, 500);
const schedule = debounce(() => { refreshFollow(); validate(); if (ed && ed.source !== 'form') drawSource(); }, 250);
function refreshAll() { if (!ed) return; drawRunButtons(); refreshFollow(); validate(); checkNow(); setMsg(); }
