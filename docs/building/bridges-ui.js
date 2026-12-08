// The Thermal bridges pane (rail entry `bridges`, body #bridgeSec): the 2D sections cut from the house, their inputs, a run in the FEA worker with progress and cancel, the temperature
// field with isotherms, flux arrows and material outlines, the results with units, the conductivities of the materials (changeable, recorded in the analysis graph) and the 3D cut plane.
// SIMULATED: 2D steady conduction, for illustration, not a building physics design check. The model is bridges-model.js, the service bridges-run.js, the drawing bridges-paint.js.
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import { esc, nx } from './shared.js';
import { thingName, dn } from './queries.js';
import { paintField, sampleAt, range, cssGradient } from './bridges-paint.js';
import * as B from './bridges-run.js';

const STYLE = `
.br-secs{display:flex;flex-direction:column;gap:4px;margin:4px 0}
.br-secs button{display:block;width:100%;text-align:left;border:1px solid var(--line);border-radius:var(--r2);background:var(--s1);color:inherit;padding:6px 8px;cursor:pointer;font:inherit;min-width:0;overflow-wrap:anywhere}
.br-secs button[aria-pressed=true]{border-color:var(--accent);background:var(--s2)}
.br-secs small{display:block;color:var(--ink2);font-size:var(--fs-xs)}
.br-num{background:var(--s2);border:1px solid var(--line);border-radius:6px;min-height:28px;padding:0 6px;width:92px;max-width:45%;text-align:right;font-variant-numeric:tabular-nums;color:inherit}
.br-sel{background:var(--s2);border:1px solid var(--line);border-radius:6px;min-height:28px;padding:0 6px;max-width:58%;color:inherit}
.br-prog{height:6px;border-radius:3px;background:rgba(128,128,128,.28);margin:4px 0}
.br-prog i{display:block;height:100%;width:0;border-radius:3px;background:var(--accent)}
.br-cv{display:block;width:100%;max-width:100%;border:1px solid var(--line);border-radius:var(--r2);background:var(--s1);touch-action:pan-y}
.br-leg{display:flex;align-items:center;gap:6px;margin:4px 0;font-size:var(--fs-xs);font-variant-numeric:tabular-nums}
.br-leg i{flex:1 1 auto;height:10px;border-radius:3px;border:1px solid var(--line);min-width:40px}
.br-tbl{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}
.br-tbl th,.br-tbl td{border-bottom:1px solid var(--line);padding:3px 4px;text-align:left;vertical-align:top;white-space:normal;overflow-wrap:anywhere}
.br-tbl td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.br-scroll{overflow-x:auto;max-width:100%}
.br-chip{display:inline-block;padding:0 6px;border:1px solid var(--line);border-radius:var(--r2);font-size:var(--fs-xs);color:var(--ink2)}
.br-warn{color:var(--warn,#b45f06)}
#bridgeSec .row{min-width:0}
`;
const f = (v, d = 3) => (Number.isFinite(v) ? fmtNum(+v.toFixed(d), { minimumFractionDigits: d, maximumFractionDigits: d }) : '-');
const unit = { U: 'W/(m²·K)', L: 'W/(m·K)', T: '°C', Phi: 'W/m' };
const ORIGIN = () => ({ data: t('from the data'), typical: t('typical value'), assumption: t('assumption') });

// the texts that are the sections' own, through t() with literal keys
const title = id => ({ 'wall-plain': t('Plain exterior wall'), 'slab-edge': t('Slab edge over the cellar'), window: t('Window jamb'), cellar: t('Cellar wall and floor on the soil') })[id];
const note = id => ({
  'wall-plain': t('The exterior wall as the page builds it up, layer by layer, 1 m of height. Its heat flow must give the U-value the page shows.'),
  'slab-edge': t('The ground-floor exterior wall on the cellar ceiling slab with the floor build-up, the plinth insulation, the cellar wall and the soil outside: the wall and floor junction over the unheated cellar.'),
  window: t('A plan section through the jamb of a window at mid height: wall, timber frame and the edge of the glazing.'),
  cellar: t('The cellar wall meeting the cellar floor slab on its blinding, with a block of soil outside and below.'),
})[id];
// the wall a section is cut through: a wall of the house by the name of its language, a wall of the cellar by its own labels
const wallName = w => (w.wallLabels ? L(w.wallLabels) : dn('houseElements', w.wall, w.wall));
const cutText = s => {
  const w = s.plane.where || {};
  if (s.id === 'window') return t('Cut at z = {z} m through the south wall ({wall}) at the jamb of {window} (x = {x} m); axes: u across the wall from outside to inside, v along the wall.', { z: f(w.z, 2), wall: wallName(w), window: dn('houseElements', w.window, w.window), x: f(w.x, 2) });
  return t('Cut at x = {x} m through the south wall ({wall}), from z = {z0} to {z1} m; axes: u across the wall from outside to inside, v up.', { x: f(w.x, 2), wall: wallName(w), z0: f(w.zFrom, 2), z1: f(w.zTo, 2) });
};
const tempLabel = k => ({ Ti: t('Indoor temperature (°C)'), Te: t('Outdoor temperature (°C)'), Tc: t('Cellar air temperature (°C, assumed)'), Tg: t('Ground temperature (°C, assumed)') })[k];
const stageLabel = s => ({ mesh: t('building the grid'), solve: t('solving'), surface: t('surface temperature'), done: t('done'), prepare: t('building the grid') })[s] || s;

let body = null, cur = 'wall-plain', map = null, shown = null, secs = [], viewMod = null, opts = { isotherms: true, arrows: true, layers: true }, hover = null;

function css() { if (document.getElementById('brStyle')) return; const s = document.createElement('style'); s.id = 'brStyle'; s.textContent = STYLE; document.head.appendChild(s); }
const $ = id => body.querySelector('#' + id);

export async function openBridgesPane(el) {
  if (!el || el.dataset.ready) return; el.dataset.ready = '1'; body = el; css();
  try { await B.ready(); } catch (e) { el.innerHTML = `<p class="note">${esc(t('The thermal bridges need the services data (materials and basement).'))}</p>`; el.dataset.ready = ''; console.warn('[building] bridges', e && e.message); return; }
  secs = B.sections();
  body.innerHTML = `
    <p class="note" id="brHonest"><b>${esc(t('Simulated: 2D steady conduction, for illustration, not a building physics design check.'))}</b> ${esc(t('It leaves out 3D corners, moisture, thermal mass, convection in cavities and radiation in cavities.'))}</p>
    <details class="sec" open><summary>${esc(t('Detail section'))}</summary><div class="sec-b">
      <div class="br-secs" id="brList" role="group" aria-label="${esc(t('Detail section'))}"></div>
      <p class="note" id="brNote"></p>
      <p class="note" id="brCut"></p>
      <p class="note" id="brIdeal"></p>
      <div class="bar"><button class="btn sm" type="button" id="brView">${esc(t('Show in 3D'))}</button></div>
      <p class="note" id="brViewNote" hidden>${esc(t('The coloured plane is placed where the section is cut. It sits inside the wall: use a section cut or x-ray to see it from outside.'))}</p>
    </div></details>
    <details class="sec" open><summary>${esc(t('Inputs'))}</summary><div class="sec-b">
      <div id="brInputs"></div>
      <div class="row"><span>${esc(t('Refinement'))}</span><select id="brLevel" class="br-sel" aria-label="${esc(t('Refinement'))}"><option value="1">${esc(t('1 (coarse)'))}</option><option value="2">${esc(t('2'))}</option><option value="3">${esc(t('3'))}</option><option value="4">${esc(t('4 (fine)'))}</option></select></div>
      <div class="row"><span>${esc(t('Temperature factor threshold (typical, your choice)'))}</span><input type="number" id="brThr" class="br-num" min="0" max="1" step="0.01" aria-label="${esc(t('Temperature factor threshold (typical, your choice)'))}"></div>
      <div class="bar"><button class="btn sm primary" type="button" id="brRun">${esc(t('Run'))}</button><button class="btn sm" type="button" id="brCancel" hidden>${esc(t('Cancel'))}</button><button class="btn sm" type="button" id="brReset">${esc(t('Page values'))}</button></div>
      <div class="br-prog" id="brProg"><i id="brProgBar"></i></div>
      <p class="note" id="brMsg" role="status"></p>
    </div></details>
    <details class="sec" open><summary>${esc(t('Temperature field'))}</summary><div class="sec-b">
      <canvas id="brCv" class="br-cv" width="640" height="360" role="img" aria-label="${esc(t('Temperature field of the section'))}"></canvas>
      <div class="br-leg" id="brLeg" hidden><span id="brLo"></span><i id="brBar"></i><span id="brHi"></span><span>${esc(t('°C'))}</span></div>
      <p class="note" id="brHover" aria-live="polite">${esc(t('Run a section to see its temperature field.'))}</p>
      <label class="opt"><input type="checkbox" id="brIso" checked>${esc(t('Isotherms'))}</label>
      <label class="opt"><input type="checkbox" id="brArr" checked>${esc(t('Heat flow arrows'))}</label>
      <label class="opt"><input type="checkbox" id="brLay" checked>${esc(t('Material outlines'))}</label>
      <p class="note">${esc(t('Colours run from the coldest to the warmest point of the section (viridis, readable with colour-blind vision). White lines are isotherms, black arrows the heat flow, the red ring the coldest inner surface point.'))}</p>
    </div></details>
    <details class="sec" open><summary>${esc(t('Results'))}</summary><div class="sec-b" id="brResults"><p class="note">${esc(t('No result yet.'))}</p></div></details>
    <details class="sec"><summary>${esc(t('Refinement check'))}</summary><div class="sec-b">
      <p class="note">${esc(t('Runs the section at refinement 1, 2 and 3 and shows how psi changes.'))}</p>
      <div class="bar"><button class="btn sm" type="button" id="brRefine">${esc(t('Check refinement'))}</button></div>
      <div id="brRefOut" class="br-scroll"></div>
    </div></details>
    <details class="sec"><summary>${esc(t('Materials of this section'))}</summary><div class="sec-b">
      <p class="note">${esc(t('Thermal conductivity from the data. A value you type here is an override: the next run uses it and the analysis graph records it with the default.'))}</p>
      <div id="brMats" class="br-scroll"></div>
    </div></details>
    <details class="sec"><summary>${esc(t('What is idealised and what is left out'))}</summary><div class="sec-b" id="brAssume"></div></details>`;
  const list = $('brList');
  list.innerHTML = secs.map(s => `<button type="button" data-id="${esc(s.id)}" aria-pressed="${s.id === cur}">${esc(title(s.id))}<small>${esc(note(s.id))}</small></button>`).join('');
  list.onclick = e => { const b = e.target.closest('button[data-id]'); if (!b) return; cur = b.dataset.id; renderAll(); };
  $('brLevel').onchange = () => { B.setParams({ level: +$('brLevel').value }); stale(); };
  $('brThr').onchange = () => { const v = +$('brThr').value; if (v >= 0 && v <= 1) B.setParams({ threshold: v }); renderResults(); };
  $('brRun').onclick = () => go();
  $('brCancel').onclick = () => B.cancel();
  $('brReset').onclick = () => { B.resetParams(); renderAll(); };
  $('brRefine').onclick = () => refine();
  $('brView').onclick = () => toggleView();
  for (const [id, k] of [['brIso', 'isotherms'], ['brArr', 'arrows'], ['brLay', 'layers']]) $(id).onchange = () => { opts[k] = $(id).checked; draw(); };
  const cv = $('brCv'); cv.addEventListener('pointermove', onMove); cv.addEventListener('pointerleave', () => { if (hover) { hover = null; $('brHover').textContent = hoverIdle(); draw(); } });
  $('brBar').style.background = cssGradient();
  app.on('bridges', e => { if (e && e.what === 'view') viewButton(); });
  renderAll();
}

const hoverIdle = () => (B.last(cur) ? t('Move over the section to read the temperature and the heat flow.') : t('Run a section to see its temperature field.'));
function stale() { const r = B.last(cur); if (!r) return; const hash = B.inputsFor(cur).hash; const m = $('brMsg'); if (hash !== r.hash) { m.textContent = t('The inputs changed since this result: run again.'); m.classList.add('br-warn'); } else { m.classList.remove('br-warn'); } }

function renderAll() {
  const s = secs.find(x => x.id === cur), p = B.params();
  for (const b of $('brList').children) b.setAttribute('aria-pressed', String(b.dataset.id === cur));
  $('brNote').textContent = note(cur); $('brCut').textContent = cutText(s);
  $('brIdeal').textContent = t('Idealises: {elements}.', { elements: s.idealises.map(e => (e.labels ? L(e.labels) : thingName(e.iri.slice(e.iri.lastIndexOf('/') + 1), e.label))).join(', ') });
  $('brIdeal').title = s.idealises.map(e => e.iri).join('\n');
  $('brInputs').innerHTML = ['Ti', 'Te', 'Tc', 'Tg'].filter(k => s.temps.includes(k)).map(k => `<div class="row"><span>${esc(tempLabel(k))}</span><input type="number" class="br-num" data-k="${k}" step="0.5" value="${p[k]}" aria-label="${esc(tempLabel(k))}"></div>`).join('')
    + `<p class="note">${esc(t('Indoor and outdoor start at the page\'s values: 20 °C in a typical room and the outdoor temperature of the weather, or the design temperature of the data.'))}</p>`;
  $('brInputs').onchange = e => { const i = e.target.closest('input[data-k]'); if (!i) return; const v = +i.value; if (Number.isFinite(v)) B.setParams({ [i.dataset.k]: v }); stale(); };
  $('brLevel').value = String(p.level); $('brThr').value = p.threshold;
  $('brAssume').innerHTML = `<ul>${s.assumptions.map(a => `<li>${esc(t(a))}</li>`).join('')}</ul><p class="note">${esc(t('Left out: 3D corners and the third dimension, moisture, thermal mass and time, convection and radiation in cavities, the spacer and the cavities of the frame.'))}</p>`;
  $('brMsg').textContent = ''; $('brRefOut').innerHTML = '';
  renderMaterials(); renderResults(); draw(); viewButton();
}

function renderMaterials() {
  const mats = B.materialsOf(cur), O = ORIGIN();
  $('brMats').innerHTML = `<table class="br-tbl"><thead><tr><th>${esc(t('Material'))}</th><th>${esc(t('λ'))} (${unit.L})</th><th>${esc(t('Default'))}</th><th>${esc(t('Origin'))}</th></tr></thead><tbody>${mats.map(m => {
    const lab = L(m.labels), id = m.id;
    if (m.derived) return `<tr data-mat="${esc(id)}"><td>${esc(lab)}</td><td colspan="3">${esc(t('Ug {ug} W/(m²·K) ({origin}); the glazing is a solid whose conductivity gives that Ug.', { ug: f(m.ug.value, 2), origin: O[m.ug.origin] }))}</td></tr>`;
    return `<tr data-mat="${esc(id)}"><td>${esc(lab)}</td><td><input type="number" class="br-num" data-lam="${esc(id)}" step="any" min="0.001" value="${+m.lambda.toPrecision(6)}" aria-label="${esc(t('Thermal conductivity of {material}', { material: lab }))}"></td><td class="num">${f(m.default, 3)}</td><td><span class="br-chip">${esc(O[m.origin])}</span>${m.overridden ? ` <span class="br-chip br-warn">${esc(t('override'))}</span> <button type="button" class="btn sm" data-reset="${esc(id)}">${esc(t('Reset'))}</button>` : ''}${m.note ? `<br><small>${esc(m.note)}</small>` : ''}</td></tr>`;
  }).join('')}</tbody></table><p class="note">${esc(t('Source: the services data (material catalogue), typical values unless it says assumption. Nothing here is measured.'))}</p>`;
  $('brMats').onchange = e => { const i = e.target.closest('input[data-lam]'); if (!i) return; try { B.setLambda(i.dataset.lam, +i.value); } catch (err) { $('brMsg').textContent = String(err.message || err); } renderMaterials(); stale(); };
  $('brMats').onclick = e => { const b = e.target.closest('button[data-reset]'); if (!b) return; B.setLambda(b.dataset.reset, null); renderMaterials(); stale(); };
}

function renderResults() {
  const r = B.last(cur), box = $('brResults'), p = B.params();
  if (!r) { delete box.dataset.hash; delete box.dataset.section; box.innerHTML = `<p class="note">${esc(t('No result yet.'))}</p>`; $('brLeg').hidden = true; return; }
  box.dataset.hash = r.hash; box.dataset.section = r.section;
  const row = (k, label, v, d, u, extra) => `<tr data-k="${k}"><th>${esc(label)}</th><td class="num" data-v="${v == null ? '' : v}">${v == null ? '-' : f(v, d)}</td><td>${esc(u)}</td><td>${extra || ''}</td></tr>`;
  const thr = p.threshold, ind = r.fRsi == null ? '' : (r.fRsi >= thr ? t('at or above the threshold') : t('below the threshold'));
  const at = r.tsiMin ? t('at u = {u} m, v = {v} m', { u: f(r.tsiMin.at[0], 3), v: f(r.tsiMin.at[1], 3) }) : '';
  const U = r.plainCheck;
  box.innerHTML = `<p class="note"><span class="br-chip">${esc(t('Simulated'))}</span> <span class="br-chip" data-k="status">${esc(r.verified ? t('verified') : t('unverified'))}</span> ${esc(t('Section {section}, refinement {level}, {cells} cells, {ms} ms.', { section: title(r.section), level: r.level, cells: fmtNum(r.grid.cells), ms: fmtNum(r.ms) }))}</p>
    <div class="br-scroll"><table class="br-tbl"><tbody>
      ${row('uPlain', t('U-value of the plain wall from its heat flow'), U.uFlow, 4, unit.U, esc(t('page: {u}', { u: f(U.uPage, 4) })))}
      ${row('L2D', t('Coupling coefficient L2D'), r.L2D, 4, unit.L)}
      ${row('psi', t('Linear thermal transmittance ψ'), r.psi, 4, unit.L, esc(t('L2D minus the plain parts')))}
      ${row('tsi', t('Minimum inner surface temperature'), r.tsiMin ? r.tsiMin.T : null, 2, unit.T, esc(at))}
      ${r.fRsiApplies ? row('fRsi', t('Temperature factor fRsi (indicator)'), r.fRsi, 3, '-', esc(r.fRsi == null ? t('not meaningful: indoor and outdoor are less than 5 K apart') : ind)) : ''}
      ${row('phi', t('Heat flow through the section'), r.Phi, 3, unit.Phi)}
      ${row('cons', t('Conservation error'), r.conservationError, 3, '-', '')}
    </tbody></table></div>
    ${r.fRsiApplies ? `<p class="note">${esc(t('fRsi uses the inner film of the film table for surface temperatures (0.25 m²K/W) and is an indicator only: it is not a mould or condensation assessment. The threshold {thr} is a typical value you can change.', { thr: f(thr, 2) }))}</p>` : `<p class="note">${esc(t('The temperature factor is not given here: the cellar is not a heated room.'))}</p>`}
    <p class="note">${esc(t('Plain wall check: the heat flow of the plain wall section gives {a} W/(m²·K), the page shows {b} (relative difference {e}).', { a: f(U.uFlow, 6), b: f(U.uPage, 6), e: nx(U.relError) }))}</p>
    <div class="br-scroll"><table class="br-tbl"><thead><tr><th>${esc(t('Plain part'))}</th><th>U (${unit.U})</th><th>l (m)</th></tr></thead><tbody>${r.comps.map(c => `<tr data-comp="${esc(c.id)}"><td>${esc(compName(c))}</td><td class="num">${f(c.U, 4)}</td><td class="num">${f(c.l, 3)}</td></tr>`).join('')}</tbody></table></div>
    <p class="note">${esc(t('ψ = L2D − Σ U·l·(Ti − Tj)/(Ti − Te) over the plain parts, with internal lengths; Tj is the temperature on the other side of the part. With one indoor and one outdoor temperature the factor is 1 (EN ISO 10211).'))}</p>
    <p class="note"><small>${esc(t('Input hash {hash}; solver {solver}.', { hash: r.hash, solver: 'heat2d.js' }))}</small></p>`;
  const rg = range(r); $('brLo').textContent = f(rg.lo, 1); $('brHi').textContent = f(rg.hi, 1); $('brLeg').hidden = false;
  stale();
}
const compName = c => t(c.label);

function draw() {
  const cv = $('brCv'), r = B.last(cur); if (!cv) return;
  if (!hover) $('brHover').textContent = hoverIdle();   // the hint to run a section only while there is no result
  const dpr = Math.min(2, window.devicePixelRatio || 1), cssW = Math.max(200, cv.clientWidth || 320), def = r ? r.def : B.sectionDef(cur), pl = def.plane;
  const du = pl.u[1] - pl.u[0], dv = pl.v[1] - pl.v[0], cssH = Math.round(Math.max(160, Math.min(380, cssW * dv / du)));
  cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr); cv.style.height = cssH + 'px';
  const g = cv.getContext('2d');
  if (!r) { g.fillStyle = getComputedStyle(document.body).color; g.globalAlpha = 0.5; g.font = Math.round(13 * dpr) + 'px sans-serif'; g.fillText(t('No result yet.'), 12 * dpr, 24 * dpr); g.globalAlpha = 1; map = null; shown = null; return; }
  map = paintField(cv, r, { isotherms: opts.isotherms, arrows: opts.arrows, layers: opts.layers, marker: true }); shown = r;
  if (hover) { const [x, y] = map.toPx(hover[0], hover[1]); g.strokeStyle = '#fff'; g.lineWidth = 2 * dpr; g.beginPath(); g.arc(x, y, 5 * dpr, 0, 6.2832); g.stroke(); g.strokeStyle = '#000'; g.lineWidth = dpr; g.beginPath(); g.arc(x, y, 5 * dpr, 0, 6.2832); g.stroke(); }
}
function onMove(e) {
  if (!map || !shown) return; const cv = e.currentTarget, rc = cv.getBoundingClientRect(), k = cv.width / rc.width, w = map.toWorld((e.clientX - rc.left) * k, (e.clientY - rc.top) * k);
  if (!w) return; const s = sampleAt(shown, w[0], w[1]); if (!s) return; hover = w;
  const q = Math.hypot(s.qx, s.qy), mat = s.rect.mats && s.rect.mats.length ? L((app.systems.materials.catalogue.find(m => m.id === s.rect.mats.slice().sort((a, b) => b.fr - a.fr)[0].id) || {}).labels || { en: s.rect.mat }) : L((app.systems.materials.catalogue.find(m => m.id === s.rect.mat) || {}).labels || { en: s.rect.mat });
  $('brHover').textContent = t('T = {T} °C, heat flux {q} W/m², {mat} (u = {u} m, v = {v} m)', { T: f(s.T, 2), q: f(q, 1), mat, u: f(w[0], 3), v: f(w[1], 3) });
  draw();
}

async function go() {
  const run = $('brRun'), cancel = $('brCancel'), bar = $('brProgBar'), msg = $('brMsg');
  run.disabled = true; cancel.hidden = false; msg.classList.remove('br-warn'); msg.textContent = t('Running…');
  try {
    const r = await B.run(cur, { onProgress: (fr, st) => { bar.style.width = Math.round(100 * fr) + '%'; msg.textContent = stageLabel(st) + '…'; } });
    msg.textContent = r.cached ? t('The same inputs were run before: the result is from the cache.') : t('Done in {ms} ms.', { ms: fmtNum(r.ms) });
  } catch (e) { msg.textContent = e && e.cancelled ? t('Cancelled.') : String(e && e.message || e); msg.classList.add('br-warn'); }
  finally { run.disabled = false; cancel.hidden = true; bar.style.width = '0'; }
  renderResults(); draw(); updateView();
}
async function refine() {
  const out = $('brRefOut'), btn = $('brRefine'); btn.disabled = true; out.textContent = t('Running…');
  try {
    const rows = await B.refinement(cur, [1, 2, 3]);
    out.innerHTML = `<table class="br-tbl" id="brRefTbl"><thead><tr><th>${esc(t('Refinement'))}</th><th>${esc(t('Cells'))}</th><th>ψ (${unit.L})</th><th>${esc(t('Change'))}</th></tr></thead><tbody>${rows.map(x => `<tr data-level="${x.level}"><td>${x.level}</td><td class="num">${fmtNum(x.cells)}</td><td class="num">${f(x.psi, 4)}</td><td class="num">${x.change == null ? '-' : f(100 * x.change, 2) + ' %'}</td></tr>`).join('')}</tbody></table>`;
  } catch (e) { out.textContent = e && e.cancelled ? t('Cancelled.') : String(e && e.message || e); }
  finally { btn.disabled = false; }
  renderResults(); draw();
}

// ---- the 3D plane
function viewButton() { const b = $('brView'); if (!b) return; const on = viewMod && viewMod.isOn() && viewMod.current() === cur; b.textContent = on ? t('Hide from 3D') : t('Show in 3D'); b.setAttribute('aria-pressed', String(!!on)); $('brViewNote').hidden = !on; }
async function toggleView() {
  viewMod = viewMod || await import('./bridges-view.js');
  if (viewMod.isOn() && viewMod.current() === cur) { viewMod.hide(); viewButton(); return; }
  if (!B.last(cur)) await go();
  const r = B.last(cur); if (!r) return; viewMod.show(r); viewButton();
}
function updateView() { if (viewMod && viewMod.isOn()) { const r = B.last(viewMod.current()); if (r) viewMod.show(r); } viewButton(); }
