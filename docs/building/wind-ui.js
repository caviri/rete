// The Wind pane (rail entry `wind`, body #windSec): run, pause and reset a simulation of the wind round the house, the wind it uses (the weather's by default, or set by hand), the resolution,
// what to show (the pressure on the house, streamlines, tracers, a cut plane with arrows, the garden at 1.5 m), the results per facade, roof plane and window, a probe and the honest numbers
// of the run. The model is wind.js (imported when the pane opens); nothing of the simulation exists until Run is pressed. SIMULATED.
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';
import { esc } from './shared.js';
import { thingName } from './queries.js';
import { cssGradient } from './wind-colors.js';
import { CP_RANGE } from './wind-view.js';
import { castVisible } from './batch.js';

const SEL = 'background:var(--s2);border:1px solid var(--line);border-radius:6px;min-height:28px;padding:0 6px;max-width:58%';
const NUM = 'background:var(--s2);border:1px solid var(--line);border-radius:6px;min-height:28px;padding:0 6px;width:84px;text-align:right;font-variant-numeric:tabular-nums';
const f1 = v => (Number.isFinite(v) ? fmtNum(+v.toFixed(1), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '-');
const f2 = v => (Number.isFinite(v) ? fmtNum(+v.toFixed(2), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-');
const f0 = v => (Number.isFinite(v) ? fmtNum(Math.round(v)) : '-');
const mb = b => fmtNum(Math.round(b / 1048576));

export async function openWindPane(body) {
  if (!body || body.dataset.ready) return; body.dataset.ready = '1';
  const mod = await import('./wind.js'); const api = mod.initWind();
  const C = api.constants;
  body.innerHTML = `
    <p class="note" id="wnHonest">${esc(t('Simulated: a coarse, illustrative large-eddy-style flow (lattice Boltzmann) at a much lower effective Reynolds number than real wind. It shows the pattern of the flow and relative pressures, not a wind-engineering assessment.'))}</p>
    <details class="sec" open><summary>${esc(t('Simulation'))}</summary><div class="sec-b">
      <div class="bar"><button class="btn sm primary" type="button" id="wnRun">${esc(t('Run'))}</button><button class="btn sm" type="button" id="wnPause">${esc(t('Pause'))}</button><button class="btn sm" type="button" id="wnReset">${esc(t('Reset'))}</button></div>
      <div id="wnProg" style="height:6px;border-radius:3px;background:rgba(128,128,128,.28);margin:2px 0 6px"><i id="wnProgBar" style="display:block;height:100%;width:0;border-radius:3px;background:var(--accent)"></i></div>
      <div class="row"><span>${esc(t('State'))}</span><b id="wnStatus"></b></div>
      <div class="row"><span>${esc(t('Steps'))}</span><span id="wnSteps"></span></div>
      <div class="row"><span>${esc(t('Simulated time'))}</span><span id="wnTime"></span></div>
      <div class="row"><span>${esc(t('Averaging window'))}</span><span id="wnAvg"></span></div>
      <p class="note" id="wnStale" hidden></p><p class="note" id="wnMsg"></p>
    </div></details>
    <details class="sec" open><summary>${esc(t('Wind'))}</summary><div class="sec-b">
      <label class="opt"><input type="checkbox" id="wnFollow" checked>${esc(t('Follow the weather'))}</label>
      <div class="row"><span>${esc(t('Wind speed at 10 m (m/s)'))}</span><input type="number" id="wnSpeed" min="0" max="45" step="0.5" style="${NUM}" aria-label="${esc(t('Wind speed at 10 m (m/s)'))}"></div>
      <div class="row"><span>${esc(t('Wind from (degrees)'))}</span><input type="number" id="wnDir" min="0" max="359" step="5" style="${NUM}" aria-label="${esc(t('Wind from (degrees)'))}"></div>
      <p class="note" id="wnWx"></p>
      <div class="row"><span>${esc(t('Resolution'))}</span><select id="wnRes" style="${SEL}" aria-label="${esc(t('Resolution'))}"></select></div>
      <div class="row"><span>${esc(t('Ground roughness'))}</span><select id="wnZ0" style="${SEL}" aria-label="${esc(t('Ground roughness'))}"></select></div>
      <label class="opt"><input type="checkbox" id="wnAuto">${esc(t('Run again when the wind turns'))}</label>
      <p class="note">${esc(t('The wind blows over a logarithmic boundary layer. A change of speed rescales the result at once; a change of direction needs a new run.'))}</p>
    </div></details>
    <details class="sec" open><summary>${esc(t('Show in 3D'))}</summary><div class="sec-b">
      <label class="opt"><input type="checkbox" id="wnSkin" checked>${esc(t('Pressure on the house (Cp)'))}</label>
      <label class="opt"><input type="checkbox" id="wnLines" checked>${esc(t('Streamlines'))}</label>
      <label class="opt"><input type="checkbox" id="wnTracers" checked>${esc(t('Tracer particles'))}</label>
      <p class="note" id="wnMotion" hidden>${esc(t('Reduced motion is on: the tracers stand still and the streamlines show the flow.'))}</p>
      <div class="row"><span>${esc(t('Cut plane'))}</span><select id="wnPlane" style="${SEL}" aria-label="${esc(t('Cut plane'))}"><option value="off">${esc(t('no plane'))}</option><option value="horizontal">${esc(t('horizontal'))}</option><option value="along">${esc(t('along the wind'))}</option><option value="across">${esc(t('across the wind'))}</option></select></div>
      <div class="row"><span>${esc(t('Position'))}</span><input type="range" id="wnPlanePos" min="0" max="100" value="30" style="max-width:58%" aria-label="${esc(t('Cut plane position'))}"></div>
      <div class="row"><span>${esc(t('Plane shows'))}</span><select id="wnPlaneQ" style="${SEL}" aria-label="${esc(t('Plane shows'))}"><option value="speed">${esc(t('speed (m/s)'))}</option><option value="ratio">${esc(t('speed against undisturbed wind'))}</option><option value="cp">${esc(t('pressure coefficient'))}</option></select></div>
      <label class="opt"><input type="checkbox" id="wnArrows" checked>${esc(t('Arrows on the plane'))}</label>
      <label class="opt"><input type="checkbox" id="wnPed">${esc(t('Garden at 1.5 m (pedestrian level)'))}</label>
      <div class="row"><span>${esc(t('Garden map shows'))}</span><select id="wnPedQ" style="${SEL}" aria-label="${esc(t('Garden map shows'))}"><option value="speed">${esc(t('speed (m/s)'))}</option><option value="ratio">${esc(t('speed against undisturbed wind'))}</option></select></div>
      <label class="opt"><input type="checkbox" id="wnBox">${esc(t('Show the calculation box'))}</label>
    </div></details>
    <details class="sec" open><summary>${esc(t('Probe'))}</summary><div class="sec-b">
      <div class="bar"><button class="btn sm" type="button" id="wnProbe" aria-pressed="false">${esc(t('Probe a point'))}</button></div>
      <div id="wnProbeOut" class="note">${esc(t('Press the button, then click the house or the ground.'))}</div>
    </div></details>
    <details class="sec" open><summary>${esc(t('Results'))}</summary><div class="sec-b" id="wnResults"><p class="note">${esc(t('No result yet. Press Run.'))}</p></div></details>
    <label class="opt" id="wnAirRow"><input type="checkbox" id="wnAir">${esc(t('Use these window pressures in the air model'))}</label>
    <p class="note" id="wnAirNote">${esc(t('Off by default. The air model (CO₂ and wind) then takes the mean wind pressure of each window from this simulation instead of its table of pressure coefficients.'))}</p>
    <details class="sec"><summary>${esc(t('About this run'))}</summary><div class="sec-b" id="wnAbout"></div></details>
    <div class="bar"><button class="btn sm" type="button" id="wnExport">${esc(t('Export the field'))}</button><button class="btn sm" type="button" id="wnFormulas">${esc(t('Equations'))}</button></div>`;
  const $ = id => body.querySelector('#' + id);
  const stage = document.getElementById('stage');
  // ---- selects
  const resOpt = k => { const h = C.resolutions[k]; return `<option value="${k}">${esc(t({ low: 'Coarse grid', medium: 'Medium grid', high: 'Fine grid' }[k]))} · ${esc(t('cell {h} m', { h: fmtNum(h) }))}</option>`; };
  $('wnRes').innerHTML = Object.keys(C.resolutions).map(resOpt).join('');
  const Z0S = [[0.03, 'Open field'], [0.1, 'Short grass and fields'], [0.3, 'Garden with trees and houses'], [1, 'Suburb']];
  $('wnZ0').innerHTML = Z0S.map(([z, n]) => `<option value="${z}">${esc(t(n))} · z0 ${esc(fmtNum(z))} m</option>`).join('');
  $('wnZ0').value = String(C.defaultRoughnessM);
  $('wnMotion').hidden = !(typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const st0 = api.state(); $('wnRes').value = st0.quality;

  // ---- legends over the viewport
  let legend = document.getElementById('windLegend');
  if (!legend && stage) { legend = document.createElement('div'); legend.id = 'windLegend'; legend.setAttribute('role', 'group'); legend.setAttribute('aria-label', t('Wind legend')); legend.style.cssText = 'position:absolute;right:12px;bottom:10px;z-index:7;background:var(--overlay);backdrop-filter:blur(6px);border:1px solid var(--line);border-radius:var(--r3);padding:7px 10px;font-size:var(--fs-xs);min-width:170px;max-width:230px'; legend.hidden = true; stage.appendChild(legend); }
  const bar = (map, a, b, unit, note) => `<div style="margin:3px 0"><div style="height:9px;border-radius:2px;background:${cssGradient(map)}"></div><div style="display:flex;justify-content:space-between;font-variant-numeric:tabular-nums"><span>${esc(a)}</span><span>${esc(unit)}</span><span>${esc(b)}</span></div>${note ? `<div style="color:var(--dim)">${esc(note)}</div>` : ''}</div>`;
  function drawLegend() {
    if (!legend) return; const s = api.state(), lg = api.legend(), sh = s.show;
    if (!lg || !s.available) { legend.hidden = true; return; }
    const parts = [`<div style="font-weight:600;margin-bottom:2px">${esc(t('Wind (simulated)'))}</div>`];
    if (sh.skin) parts.push(bar('cp', fmtNum(CP_RANGE[0]), '+' + fmtNum(CP_RANGE[1]), 'Cp', t('on the house: blue suction, red pressure')));
    const speedOn = sh.streamlines || sh.tracers || sh.arrows && sh.plane !== 'off' && sh.planeQuantity === 'speed' || (sh.pedestrian && sh.pedQuantity === 'speed') || (sh.plane !== 'off' && sh.planeQuantity === 'speed');
    if (speedOn) parts.push(bar('speed', '0', fmtNum(lg.speedMax), 'm/s', t('speed of the air')));
    if (sh.plane !== 'off' && sh.planeQuantity === 'ratio' || sh.pedestrian && sh.pedQuantity === 'ratio') parts.push(bar('speed', '0', '2', '×', t('speed against the undisturbed wind at the same height')));
    if (sh.plane !== 'off' && sh.planeQuantity === 'cp') parts.push(bar('cp', fmtNum(CP_RANGE[0]), '+' + fmtNum(CP_RANGE[1]), 'Cp', t('in the plane')));
    legend.innerHTML = parts.join(''); legend.hidden = false;
  }

  // ---- state to controls
  const STATUS = { off: 'not run', voxelising: 'preparing the grid', spinup: 'developing the flow', averaging: 'averaging', paused: 'paused', done: 'finished', calm: 'calm: no wind, no flow', unstable: 'unstable: stopped', error: 'error' };
  const sync = () => {
    const s = api.state(), c = s.conditions, p = s.progress, busy = ['voxelising', 'spinup', 'averaging'].includes(s.status);
    $('wnStatus').textContent = t(STATUS[s.status] || s.status); $('wnProgBar').style.width = Math.round(100 * (p.fraction || 0)) + '%';
    $('wnSteps').textContent = p.spinSteps ? t('{n} of {m}', { n: f0(p.steps), m: f0(p.spinSteps + p.avgSteps) }) + (p.msPerStep ? ' · ' + t('{ms} ms per step', { ms: f1(p.msPerStep) }) : '') : '-';
    const m = s.meta, U = m && m.units;
    $('wnTime').textContent = U ? t('{t} convective times · {s} s of wind', { t: f1(p.steps / m.stepsPerT), s: f1(p.steps * U.dt) }) : '-';
    $('wnAvg').textContent = U && p.avgCount ? t('{n} steps, {s} s', { n: f0(p.avgCount), s: f1(p.avgCount * U.dt) }) : (s.status === 'done' || s.status === 'averaging' ? t('starting') : '-');
    $('wnRun').textContent = s.status === 'paused' ? t('Resume') : s.status === 'done' ? t('Run on') : t('Run'); $('wnRun').disabled = busy; $('wnPause').disabled = !(s.status === 'spinup' || s.status === 'averaging'); $('wnReset').disabled = s.status === 'off';
    const fo = $('wnFollow'); if (document.activeElement !== fo) fo.checked = s.follow; $('wnSpeed').disabled = s.follow && c.source === 'weather'; $('wnDir').disabled = s.follow && c.source === 'weather';
    if (document.activeElement !== $('wnSpeed')) $('wnSpeed').value = f1(c.speed).replace(',', '.'); if (document.activeElement !== $('wnDir')) $('wnDir').value = String(Math.round(c.fromDeg));
    const wxl = c.source === 'weather' ? t('Weather now: {speed} m/s from {deg}°{sim}', { speed: f1(c.speed), deg: f0(c.fromDeg), sim: c.simulated ? ' ' + t('(what-if)') : '' }) : s.follow ? t('No weather source is active: the values above are set by hand.') : t('Set by hand.');
    $('wnWx').textContent = wxl;
    $('wnRes').value = s.quality; $('wnZ0').value = String(s.z0 && Z0S.some(z => z[0] === s.z0) ? s.z0 : C.defaultRoughnessM); $('wnAuto').checked = !!s.autoRerun;
    const stale = $('wnStale'); stale.hidden = !s.stale; if (s.stale) stale.textContent = t('The wind or a setting changed since this run: the result is for {speed} m/s from {deg}°. Run again to follow it.', { speed: f1(s.run.speed), deg: f0(s.run.fromDeg) });
    let msg = ''; if (s.status === 'calm') msg = t('The wind is below 0.05 m/s: there is no flow and no wind load.'); else if (s.status === 'unstable') msg = t('The run became unstable and was stopped. Try a coarser resolution or another roughness.'); else if (s.status === 'error') msg = t('The simulation stopped: {why}', { why: s.error || '' }); else if (s.status === 'voxelising') msg = t('Reading the house and the garden into the grid…');
    $('wnMsg').textContent = msg;
    const sh = s.show; for (const [id, k] of [['wnSkin', 'skin'], ['wnLines', 'streamlines'], ['wnTracers', 'tracers'], ['wnArrows', 'arrows'], ['wnPed', 'pedestrian'], ['wnBox', 'box']]) if (document.activeElement !== $(id)) $(id).checked = !!sh[k];
    $('wnPlane').value = sh.plane; $('wnPlaneQ').value = sh.planeQuantity; $('wnPedQ').value = sh.pedQuantity; $('wnPlanePos').disabled = sh.plane === 'off';
    $('wnAirRow').hidden = $('wnAirNote').hidden = !s.airAvailable; if (document.activeElement !== $('wnAir')) $('wnAir').checked = !!s.airOn;
    drawLegend();
  };
  let pt = 0; const later = fn => { clearTimeout(pt); pt = setTimeout(fn, 120); };

  // ---- results
  const ROW = (label, g, id) => `<tr data-id="${esc(id || '')}"${id ? ' style="cursor:pointer"' : ''}><td>${esc(label)}</td><td style="text-align:right">${f2(g.meanCp)}</td><td style="text-align:right">${f1(g.meanPressurePa)}</td></tr>`;
  const table = (title, rows) => rows.length ? `<h4 style="margin:10px 0 3px">${esc(title)}</h4><table class="tbl" style="width:100%"><thead><tr><th>${esc(t('Surface'))}</th><th style="text-align:right">Cp</th><th style="text-align:right">Pa</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : '';
  function drawResults() {
    const s = api.state(), host = $('wnResults'); if (!s.available) { if (s.status === 'calm') host.innerHTML = `<p class="note">${esc(t('Calm: every pressure is zero.'))}</p>`; else if (s.status === 'off') host.innerHTML = `<p class="note">${esc(t('No result yet. Press Run.'))}</p>`; return; }
    const R = api.results(); if (!R.available) return; const ref = R.reference;
    const label = g => (g.id ? thingName(g.id, g.label) : g.label);   // a window or a door by the name of its language
    const win = R.windows.slice().sort((a, b) => b.meanCp - a.meanCp);
    host.innerHTML = `<p class="note">${esc(R.averaged ? t('Mean over the averaging window ({n} steps).', { n: f0(R.averageSteps) }) : t('Instant values while the flow develops: the mean follows.'))}</p>
      <div class="row"><span>${esc(t('Wind at the height of the house ({h} m)', { h: f1(ref.heightM) }))}</span><b>${f1(ref.speedMs)} m/s</b></div>
      <div class="row"><span>${esc(t('Reference dynamic pressure'))}</span><b>${f1(ref.dynamicPressurePa)} Pa</b></div>
      ${table(t('Facades'), R.facades.map(g => ROW(label(g), g)))}${table(t('Roof planes'), R.roofPlanes.map(g => ROW(label(g), g)))}${table(t('Windows, windward first'), win.map(g => ROW(label(g), g, g.id)))}${table(t('Doors'), R.doors.map(g => ROW(label(g), g, g.id)))}
      ${R.pedestrian ? `<h4 style="margin:10px 0 3px">${esc(t('Garden at 1.5 m'))}</h4><div class="row"><span>${esc(t('Strongest wind'))}</span><b data-pedmax>${f1(R.pedestrian.maxSpeedMs)} m/s (×${f2(R.pedestrian.maxSpeedUpRatio)})</b></div><div class="note">${esc(t('at x {x} m, y {y} m; undisturbed {u} m/s', { x: f1(R.pedestrian.maxAt[0]), y: f1(R.pedestrian.maxAt[1]), u: f1(R.pedestrian.undisturbedMs) }))}</div>` : ''}`;
    host.querySelectorAll('tr[data-id]').forEach(tr => { if (tr.dataset.id) tr.onclick = () => { try { app.select(tr.dataset.id); if (app.focus && app.mode === 'orbit') { const m = app.meshByGuid && app.meshByGuid.get(tr.dataset.id); if (m) app.focus(m); } } catch { /* none */ } }; });
  }
  function drawAbout() {
    const s = api.state(), sm = api.summary(), m = sm.method, host = $('wnAbout'); if (!m) { host.innerHTML = `<p class="note">${esc(t('Method: lattice Boltzmann D3Q19 with the Smagorinsky closure, on a grid that follows the wind.'))}</p>`; return; }
    const mem = api.memory(), row = (a, b) => `<div class="row"><span>${esc(a)}</span><span>${b}</span></div>`;
    host.innerHTML = [row(t('Method'), esc(t('lattice Boltzmann D3Q19, BGK, Smagorinsky'))), row(t('Cell size'), `${fmtNum(m.cellSizeM)} m`), row(t('Grid of cells'), `${m.grid.map(f0).join(' × ')} = ${f0(m.cells)}`), row(t('Calculation box'), `${m.domainM.map(f0).join(' × ')} m`), row(t('Time step'), `${fmtNum(+(m.timeStepS * 1000).toFixed(2))} ms`),
      row(t('Effective Reynolds number'), m.effectiveReynolds ? `${f0(m.effectiveReynolds.house)}` : '-'), row(t('Memory'), `${mb(m.memoryBytes + mem.fieldBytes)} MB`), row(t('Step time'), s.progress.msPerStep ? `${f1(s.progress.msPerStep)} ms` : '-'), row(t('Run in'), esc(s.inline ? t('the page (no worker)') : t('a worker'))),
      row(t('Obstacles'), esc(t('{a} solid cells, {b} porous cells', { a: f0(m.voxel.solid), b: f0(m.voxel.porous) }))), row(t('Closing the shell'), esc(m.voxel.leak > 3 ? t('leaks of {n} cells, closed by {k} thickenings', { n: f0(m.voxel.leak), k: f0(m.voxel.thickened) }) : t('tight'))),
      `<p class="note">${esc(t('The flow is computed at one effective Reynolds number whatever the wind speed is (real wind is about 10 000 times higher), so the pressure coefficients are the same for every speed and the pressures scale with the speed squared. The ground of the box has no friction: its roughness is in the wind profile. Trunks, pergolas and the terrain relief (under 0.3 m) are not in the grid.'))}</p>`].join('');
  }
  // ---- controls
  const run = () => { const s = api.state(); try { if (s.status === 'paused') api.resume(); else if (s.status === 'done') api.resume(); else api.start({}); } catch (e) { app.notify && app.notify(e.message); } };
  $('wnRun').onclick = run; $('wnPause').onclick = () => api.pause(); $('wnReset').onclick = () => { api.reset(); };
  $('wnFollow').onchange = e => { api.setConditions({ follow: e.target.checked }); };
  $('wnSpeed').onchange = e => { api.setConditions({ speed: Math.max(0, Math.min(45, +e.target.value || 0)) }); }; $('wnDir').onchange = e => { api.setConditions({ fromDeg: +e.target.value || 0 }); };
  $('wnRes').onchange = e => api.setConditions({ quality: e.target.value }); $('wnZ0').onchange = e => api.setConditions({ z0: +e.target.value }); $('wnAuto').onchange = e => api.setConditions({ autoRerun: e.target.checked });
  for (const [id, k] of [['wnSkin', 'skin'], ['wnLines', 'streamlines'], ['wnTracers', 'tracers'], ['wnArrows', 'arrows'], ['wnPed', 'pedestrian'], ['wnBox', 'box']]) $(id).onchange = e => api.show({ [k]: e.target.checked });
  $('wnPlane').onchange = e => api.show({ plane: e.target.value }); $('wnPlaneQ').onchange = e => api.show({ planeQuantity: e.target.value }); $('wnPedQ').onchange = e => api.show({ pedQuantity: e.target.value });
  $('wnPlanePos').oninput = e => api.show({ planePos: +e.target.value / 100 });
  $('wnAir').onchange = e => { try { api.useInAir(e.target.checked); } catch (er) { e.target.checked = false; app.notify && app.notify(er.message); } };
  $('wnExport').onclick = () => { api.exportField().then(r => app.notify && app.notify(t('Saved {file} ({mb} MB)', { file: r.file, mb: mb(r.bytes) }))).catch(e => app.notify && app.notify(e.message)); };
  $('wnFormulas').onclick = () => { if (app.shell) app.shell.openSide('equations'); };

  // ---- the probe: a click on the house or the ground reads the field there
  let probing = false, down = null;
  async function pick(e) {
    const T = await import('three'), rc = new T.Raycaster(), m = api.meta(); if (!m) return;
    const r = app.renderer.domElement.getBoundingClientRect(); rc.setFromCamera(new T.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), app.camera);
    const vis = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
    let p = null;
    for (const h of castVisible(rc, [app.house])) { if (h.object.isSprite || !vis(h.object) || (h.object.userData.alpha ?? 1) <= 0.2) continue; const n = h.face ? h.face.normal.clone().transformDirection(h.object.matrixWorld) : new T.Vector3(0, 0, 1); if (n.dot(rc.ray.direction) > 0) n.negate(); p = h.point.clone().addScaledVector(n, 1.2 * m.G.h); break; }
    if (!p) { const o = rc.ray.origin, d = rc.ray.direction, zp = (app.groundZ ? app.groundZ(m.G.c[0], m.G.c[1]) : m.G.zFloor) + 1.5; if (Math.abs(d.z) > 1e-6) { const tt = (zp - o.z) / d.z; if (tt > 0) p = o.clone().addScaledVector(d, tt); } }
    if (!p) return; const out = api.probe([p.x, p.y, p.z]); showProbe(out);
  }
  function showProbe(o) {
    const el = $('wnProbeOut'); if (!o || o.inside === false) { el.textContent = t('That point is outside the calculation box.'); return; } if (o.solid) { el.textContent = t('That point is inside a solid (a wall or the house).'); return; }
    el.innerHTML = `<div class="row"><span>${esc(t('Speed'))}</span><b data-probe-speed>${f2(o.speedMs)} m/s</b></div><div class="row"><span>${esc(t('Wind comes from'))}</span><b data-probe-dir>${o.fromDeg == null ? '-' : f0(o.fromDeg) + '°'}</b></div><div class="row"><span>${esc(t('Pressure'))}</span><b data-probe-p>${f2(o.pressurePa)} Pa</b></div><div class="row"><span>Cp</span><b data-probe-cp>${f2(o.cp)}</b></div><div class="row"><span>${esc(t('Height above the ground'))}</span><span>${f2(o.heightAboveGroundM)} m</span></div><div class="row"><span>${esc(t('Against the undisturbed wind'))}</span><span>×${f2(o.speedUpRatio)}</span></div><div class="note">${esc(o.averaged ? t('Mean over the averaging window.') : t('Instant values.'))}</div>`;
  }
  const cv = () => app.renderer && app.renderer.domElement;
  const onDown = e => { if (e.button === 0) down = [e.clientX, e.clientY]; };
  const onUp = e => { if (!down || e.button !== 0) return; const moved = Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5; down = null; if (!moved) pick(e); };
  function setProbing(on) {
    probing = on; app.pickBlocked = on;   // the click is the probe's: the page does not select or move the camera
    const b = $('wnProbe'); b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on); const c = cv(); if (!c) return;
    if (on) { c.addEventListener('pointerdown', onDown); c.addEventListener('pointerup', onUp); c.style.cursor = 'crosshair'; } else { c.removeEventListener('pointerdown', onDown); c.removeEventListener('pointerup', onUp); c.style.cursor = ''; api.clearProbe(); }
  }
  $('wnProbe').onclick = () => { if (!api.state().available && !probing) { $('wnProbeOut').textContent = t('There is no field to probe yet. Press Run.'); return; } setProbing(!probing); };
  app.wind.ui = { probeAt: (x, y, z) => { const o = api.probe([x, y, z]); showProbe(o); return o; }, probing: () => probing, setProbing };

  app.on('wind', e => { if (e.what === 'progress' || e.what === 'status' || e.what === 'conditions' || e.what === 'show' || e.what === 'reset') later(sync); if (e.what === 'snapshot' || e.what === 'done' || e.what === 'reset') later(() => { drawResults(); drawAbout(); sync(); }); if (e.what === 'reset' && probing) setProbing(false); if (e.what === 'probe' && !api.state().probe) $('wnProbeOut').textContent = t('Press the button, then click the house or the ground.'); });
  sync(); drawResults(); drawAbout();
  void L;
}
