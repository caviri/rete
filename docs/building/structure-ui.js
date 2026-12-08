// The Structure (FEA) pane (rail entry `structure`, body #feaSec): what is modelled, the parameters, Run with progress and cancel, the results of a load case or combination (numbers,
// the list of members by utilisation, the support reactions against the total load), the loads with their sources, the materials used and the assumptions. The 3D view of the results
// is fea-view.js (a layer, off by default). Everything is SIMULATED: linear small-strain statics for illustration, not a structural design check (README "Structure (FEA)").
import { app } from './app.js';
import { t, L } from './i18n.js';
import { esc, nf, nx } from './shared.js';

const kN = v => nf(v / 1000, Math.abs(v) < 1e4 ? 2 : 1), mm = v => nf(v * 1000, Math.abs(v) < 0.01 ? 2 : 1), pc = v => (Number.isFinite(v) ? nf(v * 100, v < 0.1 ? 1 : 0) + ' %' : '-'), mpa = v => nf(v / 1e6, 2);
const q = (root, id) => root.querySelector('#' + id);

export function openStructurePane(body) {
  if (!body || body.dataset.ready) return;
  body.dataset.ready = '1';
  body.innerHTML = `<p class="note">${esc(t('Loading the structural analysis…'))}</p>`;
  (async () => {
    const m = await import('./fea-run.js'); await m.initFea();
    build(body);
    registerInspector();
  })().catch(e => { console.error('[building] structure pane failed', e); body.dataset.ready = ''; body.innerHTML = `<p class="note">${esc(t('This analysis could not be loaded: {why}', { why: e.message || String(e) }))}</p>`; });
}

const ui = { setId: null, quantity: 'utilisation', scale: 0, ghost: true, diagram: '', reactions: false, view: false };
const PARAM_LABEL = () => ({ meshSizeM: t('Mesh size (m)'), soilKsNm3: t('Soil modulus under the cellar floor (N/m3)'), eaves: t('Eaves bearing'), imposedKNm2: t('Imposed floor load (kN/m2)'), snowKNm2: t('Snow on the roof (kN/m2)'), cellarImposedKNm2: t('Cellar imposed load (kN/m2)'), gammaG: t('Factor on permanent loads'), gammaQ: t('Factor on imposed loads'), psi0S: t('Combination factor of snow'), linkStiffness: t('Stiffness of the roof pins (N/m)') });
const QUANT = () => [['utilisation', t('Utilisation (stress / characteristic strength)'), 'members'], ['disp', t('Displacement'), 'members'], ['N', t('Axial force N'), 'members'], ['M', t('Bending moment'), 'members'], ['V', t('Shear force'), 'members'], ['sigma', t('Normal stress'), 'members'],
  ['w', t('Plate deflection'), 'plates'], ['mx', t('Plate moment mx'), 'plates'], ['my', t('Plate moment my'), 'plates'], ['vm', t('Plate stress (von Mises)'), 'plates']];

function build(body) {
  const F = app.fea, P = F.params();
  body.innerHTML = `<div id="feaRoot">
    <p class="note"><b>${esc(t('Simulated.'))}</b> ${esc(t('A linear, small-strain static model of the load-bearing structure, derived from the house graph, for illustration. It is not a structural design check: no partial safety factors, no stability, no cracking, no connection design.'))}</p>
    <div class="row"><button class="btn" type="button" id="feaRun">${esc(t('Run analysis'))}</button><button class="btn" type="button" id="feaCancel" hidden>${esc(t('Cancel'))}</button><span id="feaStatus" class="note" style="margin-left:8px"></span></div>
    <div class="meter" id="feaBarWrap" hidden style="height:6px;background:var(--s3,#2a2f3a);border-radius:3px;margin:6px 0"><i id="feaBar" style="display:block;height:100%;width:0;background:var(--accent,#5aa9ff);border-radius:3px"></i></div>
    <div id="feaErr" class="note warn" hidden></div>
    <details class="sec" id="feaParamsSec"><summary>${esc(t('Parameters'))}</summary><div class="sec-b" id="feaParams"></div></details>
    <div id="feaResults" hidden>
      <div class="svc-h">${esc(t('Results'))}</div>
      <label class="row" style="flex-direction:column;align-items:stretch;gap:3px"><span>${esc(t('Load case or combination'))}</span><select id="feaSet" style="width:100%;max-width:100%;min-width:0;text-overflow:ellipsis"></select></label>
      <label class="row" style="flex-direction:column;align-items:stretch;gap:3px"><span>${esc(t('Show'))}</span><select id="feaQuant" style="width:100%;max-width:100%;min-width:0;text-overflow:ellipsis"></select></label>
      <label class="row"><span>${esc(t('Deformation scale'))} <b id="feaScaleV"></b></span><input type="range" id="feaScale" min="0" max="200" step="1" value="0"></label>
      <div class="row"><label><input type="checkbox" id="feaGhost" checked> ${esc(t('Undeformed ghost'))}</label><label><input type="checkbox" id="feaReact"> ${esc(t('Reactions'))}</label><label>${esc(t('Diagram'))} <select id="feaDiag"><option value="">${esc(t('none'))}</option><option value="N">N</option><option value="V">V</option><option value="M">M</option></select></label></div>
      <div class="row"><button class="btn" type="button" id="feaShow">${esc(t('Show in 3D'))}</button><span class="note" id="feaShowNote"></span></div>
      <div id="feaLegend"></div>
      <div id="feaNumbers"></div>
    </div>
    <details class="sec" id="feaLoadsSec"><summary>${esc(t('Loads and where they come from'))}</summary><div class="sec-b" id="feaLoads"></div></details>
    <details class="sec" id="feaMatsSec"><summary>${esc(t('Materials used'))}</summary><div class="sec-b" id="feaMats"></div></details>
    <details class="sec" id="feaAssSec"><summary>${esc(t('Assumptions and what is not modelled'))}</summary><div class="sec-b" id="feaAss"></div></details>
    <p class="note" id="feaFoot">${esc(t('Results come from the solver in fea/fem.js; the equations behind them are in the Equations pane and in the analysis graph (Queries, store “House + services + analyses”).'))}</p>
  </div>`;
  const root = body;
  // parameters
  const pbox = q(root, 'feaParams'), L0 = PARAM_LABEL();
  const drawParams = () => {
    const cur = F.params();
    pbox.innerHTML = Object.entries(cur).map(([k, p]) => {
      const origin = p.origin ? `<span class="chip">${esc({ data: t('from the data'), assumption: t('assumption'), standard: t('standard factor') }[p.origin] || p.origin)}</span>` : '';
      const input = p.values ? `<select data-p="${k}">${p.values.map(v => `<option value="${v}"${v === p.value ? ' selected' : ''}>${esc(v === 'sliding' ? t('sliding (rafter slides across the purlin)') : v === 'held' ? t('held (wall heads take the thrust)') : v)}</option>`).join('')}</select>` : `<input type="number" data-p="${k}" value="${p.value}" step="any" min="${p.min}" max="${p.max}" style="width:8em">`;
      return `<label class="row"><span>${esc(L0[k] || k)} ${origin}</span>${input}</label>`;
    }).join('') + `<div class="row"><button class="btn sm" type="button" id="feaParamReset">${esc(t('Reset parameters'))}</button></div><p class="note">${esc(t('Changing a parameter changes the next run; runs already made keep their values.'))}</p>`;
    pbox.querySelectorAll('[data-p]').forEach(el => { el.onchange = () => { const v = el.tagName === 'SELECT' ? el.value : +el.value; const k = el.dataset.p, info = cur[k]; if (el.type === 'number' && !(Number.isFinite(v) && v >= info.min && v <= info.max)) { el.value = info.value; app.notify(t('{k} must be between {a} and {b}.', { k: L0[k] || k, a: info.min, b: info.max })); return; } F.setParam(k, v); }; });
    q(pbox, 'feaParamReset').onclick = () => { for (const k of Object.keys(cur)) F.setParam(k, null); drawParams(); };
  };
  drawParams();
  // run
  let job = null;
  const status = q(root, 'feaStatus'), bar = q(root, 'feaBar'), barWrap = q(root, 'feaBarWrap'), err = q(root, 'feaErr');
  const stageName = s => ({ prepare: t('preparing'), mesh: t('meshing'), assemble: t('assembling'), order: t('ordering'), factor: t('factorising'), solve: t('solving'), recover: t('recovering forces'), done: t('done') }[s] || s);
  F.__ui = true;
  app.on('fea', e => {
    if (!e) return;
    if (e.type === 'progress') { bar.style.width = Math.round(e.fraction * 100) + '%'; status.textContent = stageName(e.stage) + ' · ' + Math.round(e.fraction * 100) + ' %'; }
  });
  q(root, 'feaRun').onclick = async () => {
    err.hidden = true; q(root, 'feaRun').disabled = true; q(root, 'feaCancel').hidden = false; barWrap.hidden = false; bar.style.width = '0'; status.textContent = t('starting…');
    job = F.run();
    try { const r = await job; status.textContent = (r.cached ? t('Same inputs as run {n}: nothing was solved again.', { n: r.n }) + ' ' : '') + t('{n} unknowns, solved in {s} s.', { n: r.dofs || (r.results && r.results.stats.dofs) || 0, s: nf(r.ms / 1000, 1) }); showResults(); }
    catch (e) { if (e && e.cancelled) status.textContent = t('Cancelled.'); else { status.textContent = ''; err.hidden = false; err.textContent = (e && e.message) || String(e); } }
    finally { q(root, 'feaRun').disabled = false; q(root, 'feaCancel').hidden = true; barWrap.hidden = true; job = null; }
  };
  q(root, 'feaCancel').onclick = () => { if (job && job.cancel) job.cancel(); };
  // results
  const sel = (id) => q(root, id);
  function showResults() {
    const r = F.current(); if (!r) return;
    sel('feaResults').hidden = false;
    const ss = F.sets(r), keep = ui.setId && ss.some(s => s.id === ui.setId) ? ui.setId : (ss.find(s => s.id === 'uls') || ss[ss.length - 1]).id;
    ui.setId = keep;
    sel('feaSet').innerHTML = ss.map(s => `<option value="${esc(s.id)}"${s.id === keep ? ' selected' : ''}>${esc(s.label)}${s.kind === 'combo' ? '' : ''}</option>`).join('');
    sel('feaQuant').innerHTML = QUANT().map(([id, label, g]) => `<option value="${id}"${id === ui.quantity ? ' selected' : ''}>${esc((g === 'members' ? t('Members') : t('Slabs')) + ': ' + label)}</option>`).join('');
    drawNumbers(); drawLoads(); drawMats(); drawAss();
    if (ui.view) pushView();
  }
  function drawNumbers() {
    const r = F.current(), box = sel('feaNumbers'); if (!r || !r.results) { box.innerHTML = `<p class="note">${esc(t('The results of this run are no longer in memory; run again.'))}</p>`; return; }
    const sm = F.summary(ui.setId), s = F.sets(r).find(x => x.id === ui.setId), set = [...r.results.cases, ...r.results.combos].find(x => String(x.id) === String(ui.setId));
    const top = sm.members.filter(x => Number.isFinite(x.utilisation)).sort((a, b) => b.utilisation - a.utilisation).slice(0, 8), plates = sm.plates;
    const maxD = set.maxDisp, ck = r.checks, sup = sm.supports;
    box.innerHTML = `
      <div class="kv"><b>${esc(t('Status'))}</b> <span class="chip ${r.status === 'verified' ? 'ok' : 'warn'}">${esc(r.status === 'verified' ? t('verified') : t('unverified'))}</span> ${esc(t('equilibrium error {e}, residual {r}, strain energy against work {w}', { e: nx(ck.equilibriumError), r: nx(ck.residual), w: nx(ck.energyError) }))}</div>
      <div class="kv"><b>${esc(t('Largest displacement'))}</b> ${mm(maxD.value)} mm ${esc(t('at ({x}, {y}, {z}) m', { x: nf(maxD.x, 1), y: nf(maxD.y, 1), z: nf(maxD.z, 1) }))}</div>
      <div class="kv"><b>${esc(t('Applied load and reactions'))}</b> ${kN(sup.appliedN)} kN ${esc(t('applied'))}, ${kN(sup.reactionN)} kN ${esc(t('reaction'))} (${esc(t('difference'))} ${nx(sup.balance * 100)} %)${sup.groups.length ? ' · ' + sup.groups.map(g => esc(g.id === 'fixed-nodes' ? t('fixed nodes') : g.id === 'soil' ? t('soil') : g.id) + ' ' + kN(g.fz) + ' kN').join(' · ') : ''}</div>
      <div class="kv"><b>${esc(t('Self weight'))}</b> ${esc(Number.isFinite(ck.selfWeightError) ? t('the model weighs {w} kN, the graph says {g} kN (difference {d})', { w: kN(-r.results.cases.find(x => x.id === 'G1').sumApplied[2]), g: kN(r.desc.sumGraphWeightN.G1), d: nx(ck.selfWeightError) }) : '-')}</div>
      <div class="svc-h">${esc(t('Members by utilisation'))}</div>
      <table class="kvt" style="width:100%;font-size:12px"><tbody>${top.map(x => `<tr data-member="${esc(x.id)}" style="cursor:pointer"><td>${esc(L(x.label))}</td><td style="text-align:right"><b>${pc(x.utilisation)}</b></td><td style="text-align:right">${mpa(x.sigma)} MPa</td><td style="text-align:right">${mm(x.deflection)} mm</td></tr>`).join('')}</tbody></table>
      <p class="note">${esc(t('Utilisation here is the largest normal stress divided by the characteristic strength of the material class (compression strength for concrete and masonry, bending strength for timber, yield for steel). It is an indicator of the model, not a code check.'))}</p>
      <div class="svc-h">${esc(t('Slabs'))}</div>
      <table class="kvt" style="width:100%;font-size:12px"><tbody>${plates.map(p => `<tr data-plate="${esc(p.id)}" style="cursor:pointer"><td>${esc(L(p.label))}</td><td style="text-align:right">${mm(p.w.value)} mm</td><td style="text-align:right">m ${kN(Math.max(Math.abs(p.mx.min), p.mx.max, Math.abs(p.my.min), p.my.max))} kNm/m</td><td style="text-align:right">${mpa(p.vm)} MPa</td></tr>`).join('')}</tbody></table>
      <div class="svc-h">${esc(t('Walls: force at the foot'))}</div>
      <table class="kvt" style="width:100%;font-size:12px"><tbody>${sm.walls.map(w => `<tr><td>${esc(L(w.label))}</td><td style="text-align:right">${kN(w.perMetreN)} kN/m</td><td style="text-align:right">${kN(w.totalN)} kN</td></tr>`).join('')}</tbody></table>
      <p class="note">${esc(t('Run {n}, {h}. Time: solve {ms} ms, factor {f} ms. Largest deflections: see the table; a plausible range for these spans is millimetres to a few centimetres.', { n: r.n, h: r.hash, ms: Math.round(r.results.stats.ms.total), f: Math.round(r.results.stats.ms.factor) }))}</p>`;
    box.querySelectorAll('[data-member]').forEach(tr => { tr.onclick = () => pick('member', tr.dataset.member); });
    box.querySelectorAll('[data-plate]').forEach(tr => { tr.onclick = () => pick('plate', tr.dataset.plate); });
  }
  function pick(kind, id) {
    if (app.feaView && app.feaView.select) app.feaView.select(id);
    const r = F.current(), ent = (kind === 'member' ? r.desc.members : r.desc.plates).find(x => x.id === id);
    if (ent && ent.elements && ent.elements[0] && app.select) { try { app.select(ent.elements[0]); } catch { /* not selectable */ } }
  }
  function drawLoads() {
    const r = F.current(); if (!r) return;
    const mapO = o => ({ data: t('from the graph'), standard: t('standard value'), typical: t('typical value'), assumption: t('assumption') }[o] || o || '');
    sel('feaLoads').innerHTML = r.desc.loads.map(lc => `<details><summary><b>${esc(L(lc.label))}</b> · ${kN(lc.totalN)} kN · ${lc.items.length} ${esc(t('items'))}</summary><div style="max-height:180px;overflow:auto"><table class="kvt" style="width:100%;font-size:11px"><tbody>${lc.items.slice(0, 200).map(it => `<tr><td>${esc(L(it.label) || it.id)}</td><td style="text-align:right">${kN(it.totalN)} kN</td><td>${esc(mapO(it.origin))}</td><td>${esc(typeof it.source === 'string' ? it.source : L(it.source) || '')}</td></tr>`).join('')}</tbody></table></div></details>`).join('')
      + `<p class="note">${esc(t('Combinations: characteristic G + Q + S; ultimate {g} G + {q} Q + {s} S. Factors follow EN 1990 for illustration; they are inputs above, not a verification.', { g: nf(r.params.gammaG, 2), q: nf(r.params.gammaQ, 2), s: nf(r.params.gammaQ * r.params.psi0S, 2) }))}</p>`;
  }
  function drawMats() {
    const r = F.current(), M = app.feaMaterials; if (!r || !M) return;
    sel('feaMats').innerHTML = Object.keys(r.desc.materials).map(id => { const m = M.get(id); if (!m) return ''; const u = F.usage(id) || {}; const n = (u.members || []).length + (u.plates || []).length + (u.walls || []).length;
      const ov = M.overrides().filter(o => o.material === id).length;
      return `<div class="kv"><b>${esc(m.label)}</b> · ${esc(m.cls)} · E ${nf(m.E / 1e9, 2)} GPa · ρ ${nf(m.rho, 0)} kg/m³ · ${m.strength ? esc(t(m.strength.kind)) + ' ' + nf(m.strength.value / 1e6, 1) + ' MPa' : ''} · ${n} ${esc(t('entities'))}${ov ? ' · <b>' + ov + ' ' + esc(t('changed by you')) + '</b>' : ''}</div>`; }).join('')
      + `<p class="note">${esc(t('Properties, their origin and the simplification of each class are in the Materials panel, where you can change a value and run again; every change is recorded in the analysis graph.'))}</p>`;
  }
  function drawAss() {
    const r = F.current(); if (!r) return; const d = r.desc;
    sel('feaAss').innerHTML = `<ul style="padding-left:16px">${d.assumptions.map(a => `<li><b>${esc(a.weight ? t(a.weight + ' weight') : '')}</b> ${esc(L(a.text))}</li>`).join('')}</ul><div class="svc-h">${esc(t('Not modelled'))} (${d.notModelled.length})</div><ul style="padding-left:16px;font-size:11px;max-height:160px;overflow:auto">${d.notModelled.map(n => `<li><b>${esc(n.element)}</b> ${esc(L(n.reason))}</li>`).join('')}</ul>`;
  }
  // view controls
  function pushView() {
    if (!app.feaView) return;
    const opts = { setId: ui.setId, quantity: ui.quantity, scale: ui.scale, ghost: ui.ghost, diagram: ui.diagram || null, reactions: ui.reactions, members: QUANT().find(x => x[0] === ui.quantity)[2] === 'members', plates: QUANT().find(x => x[0] === ui.quantity)[2] === 'plates' };
    (ui.view ? (app.feaView.visible && app.feaView.visible() ? app.feaView.update : app.feaView.show) : app.feaView.hide).call(app.feaView, opts);
    if (app.feaView.renderLegend) app.feaView.renderLegend(sel('feaLegend'));
  }
  const autoScale = () => { const r = F.current(), set = r && r.results && [...r.results.cases, ...r.results.combos].find(x => String(x.id) === String(ui.setId)); return set && set.maxDisp.value > 0 ? Math.round(Math.max(1, Math.min(200, 0.4 / set.maxDisp.value))) : 1; };
  sel('feaSet').onchange = e => { ui.setId = e.target.value; ui.scale = autoScale(); sel('feaScale').value = ui.scale; sel('feaScaleV').textContent = '×' + ui.scale; drawNumbers(); if (ui.view) pushView(); };
  sel('feaQuant').onchange = e => { ui.quantity = e.target.value; if (ui.view) pushView(); };
  sel('feaScale').oninput = e => { ui.scale = +e.target.value; sel('feaScaleV').textContent = '×' + ui.scale; if (ui.view) pushView(); };
  sel('feaGhost').onchange = e => { ui.ghost = e.target.checked; if (ui.view) pushView(); };
  sel('feaReact').onchange = e => { ui.reactions = e.target.checked; if (ui.view) pushView(); };
  sel('feaDiag').onchange = e => { ui.diagram = e.target.value; if (ui.view) pushView(); };
  sel('feaShow').onclick = async () => {
    if (!ui.view) { try { if (!app.feaView) await (await import('./fea-view.js')).initFeaView(); } catch (e) { sel('feaShowNote').textContent = t('The 3D view could not be loaded: {why}', { why: e.message || String(e) }); return; } ui.view = true; if (!ui.scale) { ui.scale = autoScale(); sel('feaScale').value = ui.scale; sel('feaScaleV').textContent = '×' + ui.scale; } sel('feaShow').textContent = t('Hide from 3D'); }
    else { ui.view = false; sel('feaShow').textContent = t('Show in 3D'); }
    pushView();
  };
  const cur = F.current(); if (cur && cur.results) showResults();
  app.on('feamaterials', () => { if (F.current()) { sel('feaStatus').textContent = t('A material property changed: run again to use it.'); } });
  app.on('feapick', e => { if (e && e.kind) { sel('feaStatus').textContent = (e.kind === 'member' ? t('Member') : t('Slab')) + ' ' + e.id; } });
}

// the inspector: the numbers of the member, slab or wall that the selected building element is idealised by, for the set shown in the pane
let registered = false;
function registerInspector() {
  if (registered || !app.registerInfo) return; registered = true;
  app.registerInfo(thing => {
    const F = app.fea, r = F && F.current(); if (!r || !r.results || !thing || (thing.kind !== 'element' && thing.kind !== 'pickable')) return null;
    const id = String(thing.id), d = r.desc, member = d.members.find(m => (m.elements || []).includes(id)), plate = d.plates.find(p => (p.elements || []).includes(id)), wall = d.walls.find(w => (w.elements || []).includes(id));
    if (!member && !plate && !wall) return null;
    const setId = ui.setId || 'uls', sm = F.summary(setId); if (!sm) return null;
    const box = document.createElement('div'); box.className = 'fea-info';
    const head = document.createElement('div'); head.className = 'svc-h'; head.textContent = t('Structural analysis (simulated)') + ' · ' + (F.sets(r).find(s => s.id === setId) || {}).label; box.append(head);
    const row = (k, v) => { const e = document.createElement('div'); e.className = 'kv'; const b = document.createElement('b'); b.textContent = k + ' '; e.append(b, document.createTextNode(v)); box.append(e); };
    if (member) { const x = sm.members.find(y => y.id === member.id); if (x) { row(t('Idealised as'), t('a 3D frame member ({role})', { role: member.role })); row(t('Utilisation'), pc(x.utilisation) + ' (' + mpa(x.sigma) + ' MPa / ' + (x.strength ? mpa(x.strength) + ' MPa ' + t(x.strengthKind) : '-') + ')'); row(t('Largest N, V, M'), kN(x.N.absMax) + ' kN, ' + kN(Math.max(x.Vy.absMax, x.Vz.absMax)) + ' kN, ' + kN(Math.max(x.My.absMax, x.Mz.absMax)) + ' kNm'); row(t('Deflection'), mm(x.deflection) + ' mm (' + nf(x.relDeflection > 0 ? 1 / x.relDeflection : 0, 0) + ' ' + t('of the length, L/') + ')'); } }
    if (plate) { const x = sm.plates.find(y => y.id === plate.id); if (x) { row(t('Idealised as'), t('a flat shell slab, {t} m thick', { t: nf(plate.t, 2) })); row(t('Largest deflection'), mm(x.w.value) + ' mm'); row(t('Moments mx, my'), kN(Math.max(Math.abs(x.mx.min), x.mx.max)) + ', ' + kN(Math.max(Math.abs(x.my.min), x.my.max)) + ' kNm/m'); row(t('Stress (von Mises)'), mpa(x.vm) + ' MPa · ' + t('utilisation') + ' ' + pc(x.utilisation)); } }
    if (wall) { const x = sm.walls.find(y => y.id === wall.id); row(t('Idealised as'), t('a line of vertical springs between the slabs')); if (x) row(t('Force at the foot'), kN(x.perMetreN) + ' kN/m'); }
    const p = document.createElement('div'); p.className = 'note'; p.textContent = t('Linear model for illustration, not a design check. Run {n}.', { n: r.n }); box.append(p);
    if (app.equations && app.equations.card) { try { const c = app.equations.card([app.fea.equationFor(member ? 'utilisation' : 'plateW')].filter(Boolean)); if (c && c.then) c.then(n => n && box.append(n)); else if (c) box.append(c); } catch { /* equations pane not there */ } }
    return box;
  });
}
