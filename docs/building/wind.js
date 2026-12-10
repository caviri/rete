// The wind around the house: the controller. A lattice Boltzmann run (wind-solver.js, wind-voxel.js, wind-model.js) of the air round the house, the garden's crowns and the fence, in a Web Worker
// (wind-worker.js; in the page's own thread in slices when workers are missing), its results read as the pressure on the house (wind-surface.js) and drawn in 3D (wind-view.js), as RDF
// (wind-graph.js) and through WebMCP (wind-tools.js). SIMULATED: a coarse, illustrative large-eddy-style flow at a much lower effective Reynolds number than real wind. It shows the pattern of
// the flow and relative pressures; it is not a wind-engineering assessment.
//
// OFF by default and free while off: this module is imported when the Wind pane opens (or a tool is called); no worker, no grid, no ray test and no mesh exists until a run is asked for.
// app.wind = { state(), conditions(), setConditions({ follow, speed, fromDeg, z0, quality }), start(opts), pause(), resume(), reset(), results(), pressures(), windowPressures(), probe(p),
//              show(opts), showing(), summary(), exportField(), formulas(), constants }  event 'wind' { what: 'status' | 'progress' | 'snapshot' | 'done' | 'conditions' | 'show' | 'reset' | 'error' }
import { app } from './app.js';
import { t } from './i18n.js';
import { houseEntries, houseExtent, roomBoxes, obstacles, signature } from './wind-scene.js';
import { Runner } from './wind-runner.js';
import { buildSurface, evaluate } from './wind-surface.js';
import { unitsOf, windVector, bearingOf, probeAt, windAt, logLaw, QUALITY, ULAT, RHO_AIR, Z0_DEFAULT, U_REF_HEIGHT, TAU0, CS_SMAG, SPIN_T, AVG_T } from './wind-model.js';
import { toGrid } from './wind-voxel.js';

const DEFAULTS = { speed: 4, fromDeg: 270 };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
const norm = d => ((d % 360) + 360) % 360;

export function initWind() {
  if (app.wind) return app.wind;
  const S = {
    status: 'off',                // off | voxelising | spinup | averaging | paused | done | calm | unstable | error
    follow: true, manual: { speed: DEFAULTS.speed, fromDeg: DEFAULTS.fromDeg }, z0: Z0_DEFAULT, quality: 'low',   // the coarse grid first (a minute); medium and high are chosen in the pane
    runner: null, worker: null, inline: false, meta: null, F: null, surface: null, ev: null, view: null, entries: null, entriesKey: '', scene: null,
    run: null,           // what the run was made for: { fromDeg, speed, z0, quality, h, dir, source, started }
    progress: { steps: 0, spinSteps: 0, avgSteps: 0, avgCount: 0, msPerStep: 0, fraction: 0, phase: 'off' }, health: null, stale: false, error: null, mean: false, snapAt: 0, startedAt: 0, finishedAt: 0,
    show: { skin: true, streamlines: true, tracers: true, plane: 'off', planePos: 0.3, planeQuantity: 'speed', arrows: true, pedestrian: false, pedQuantity: 'speed', box: false, tracerCount: 3000 },
    probe: null, waiters: [], runs: 0, autoRerun: false, airOn: false,
  };
  const emit = (what, extra) => app.emit('wind', { what, status: S.status, ...(extra || {}) });
  const setStatus = s => { if (S.status !== s) { S.status = s; emit('status'); } };

  // ---------- the wind that blows ----------
  function weatherWind() {
    try { if (app.weather && app.weather.active && app.weather.active()) { const w = app.weather.now(); if (w && Number.isFinite(w.wind)) return { speed: Math.max(0, +w.wind), fromDeg: norm(+w.windDir || 0), source: 'weather', simulated: !!(app.weather.simulated && app.weather.simulated()) }; } } catch { /* no weather */ }
    return null;
  }
  function conditions() {
    const w = weatherWind();
    if (S.follow && w) return { ...w, follow: true };
    return { speed: S.manual.speed, fromDeg: S.manual.fromDeg, source: S.follow ? 'default' : 'manual', follow: S.follow, simulated: false };
  }

  // ---------- the scene, read once per geometry ----------
  function scene() {
    if (!S.entries) S.entries = houseEntries();
    const key = signature(S.entries);
    const hb = houseExtent(S.entries), zFloor = app.land && app.land.terrainZ != null ? app.land.terrainZ : hb.min.z;
    if (!S.scene || S.scene.key !== key) {
      const box = { min: [hb.min[0], hb.min[1], zFloor], max: [hb.max[0], hb.max[1], hb.max[2]] };
      const R = 4 * Math.max(box.max[2] - zFloor, 8) + 24, c = [(box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2];
      const ob = obstacles([c[0] - R - 20, c[1] - R - 20, c[0] + R + 20, c[1] + R + 20]);
      S.scene = { key, box, zFloor, ob, scene: { triangles: S.entries.map(e => e.tris), ellipsoids: ob.ellipsoids, obbs: ob.obbs, rooms: roomBoxes(), ground: null } };
    }
    return S.scene;
  }

  // ---------- the worker ----------
  function connect() {
    if (S.runner) return S.runner;
    const onMsg = m => handle(m);
    try {
      if (typeof Worker === 'undefined') throw new Error('no workers');
      const w = new Worker(new URL('./wind-worker.js', import.meta.url), { type: 'module' });
      w.onmessage = e => onMsg(e.data); w.onerror = e => { if (S.status === 'voxelising' || !S.meta) { app.log && app.log('warn', 'wind', 'The worker did not start; the run goes on in the page.'); fallback(); } else { fail(String((e && e.message) || 'worker error')); } };
      S.worker = w; S.runner = { send: (m, tr) => w.postMessage(m, tr || []), kill: () => { w.terminate(); S.worker = null; } };
    } catch { fallback(); }
    return S.runner;
  }
  function fallback() {
    if (S.worker) { try { S.worker.terminate(); } catch { /* gone */ } S.worker = null; }
    S.inline = true; const r = new Runner(m => setTimeout(() => handle(m), 0)); S.runner = { send: m => setTimeout(() => r.handle(m), 0), kill: () => r.handle({ cmd: 'dispose' }) };
    if (S.pending) S.runner.send(S.pending);
  }
  const kill = () => { if (S.runner) { try { S.runner.kill(); } catch { /* gone */ } S.runner = null; S.worker = null; } };

  // ---------- messages from the run ----------
  function handle(m) {
    if (m.type === 'ready') onReady(m);
    else if (m.type === 'progress') onProgress(m);
    else if (m.type === 'snapshot') onSnapshot(m);
    else if (m.type === 'done') { S.finishedAt = Date.now(); setStatus('done'); resolveWaiters(); emit('done'); touchGraph(); }
    else if (m.type === 'error') { if (m.unstable) { setStatus('unstable'); S.error = 'unstable'; } else fail(m.message); resolveWaiters(); }
  }
  function fail(message) { S.error = message; setStatus('error'); if (app.log) app.log('error', 'wind', message); emit('error', { message }); resolveWaiters(); }
  function resolveWaiters() { const w = S.waiters; S.waiters = []; for (const f of w) f(api.state()); }
  function onReady(m) {
    const G = m.G, r = S.run, U = unitsOf(G, r.speed, r.z0);
    S.meta = { G, solid: m.solid, units: U, U10: r.speed, z0: r.z0, profile: m.profile, h: G.h, spinSteps: m.spinSteps, avgSteps: m.avgSteps, voxel: m.stats, memoryBytes: m.memoryBytes, voxelMs: m.voxelMs, cells: m.cells, tau0: m.tau0, cs: m.cs, stepsPerT: m.stepsPerT };
    S.progress = { steps: 0, spinSteps: m.spinSteps, avgSteps: m.avgSteps, avgCount: 0, msPerStep: 0, fraction: 0, phase: 'spinup' };
    const t0 = performance.now();
    S.surface = buildSurface(S.entries, S.meta, { north: north(), maxEdge: Math.max(0.35, G.h * 0.8) }); S.surfaceMs = Math.round(performance.now() - t0);
    S.ev = null; S.F = null; S.mean = false;
    if (S.run.leakNote !== undefined) S.run.leakNote = m.stats.leak;
    setStatus('spinup'); emit('ready'); touchGraph();
    S.runner.send({ cmd: 'run', until: S.until || 'end' });
  }
  function onProgress(m) {
    S.progress = { ...S.progress, steps: m.steps, avgCount: m.avgSteps, msPerStep: m.msPerStep, fraction: m.fraction, phase: m.phase }; S.health = m.health;
    if (m.paused) { if (S.status !== 'done' && S.status !== 'unstable' && S.status !== 'error') setStatus('paused'); }
    else if (m.phase === 'spinup' || m.phase === 'averaging') setStatus(m.phase);
    emit('progress');
  }
  function onSnapshot(m) {
    S.F = { rho: m.rho, ux: m.ux, uy: m.uy, uz: m.uz, count: m.avgCount }; S.mean = m.mean; S.snapAt = Date.now();
    if (S.surface && S.meta) { try { S.ev = evaluate(S.surface, S.meta, S.F); } catch (e) { console.error('[building] the wind pressure failed', e); } }
    if (S.view) pushView(); else if (S.show) ensureView();
    pushAir(); emit('snapshot'); touchGraph();
  }
  // optional coupling (off by default): the mean pressure on each opening replaces the wind term of the air model's table (air.js setWindPressures)
  function pushAir() { if (!S.airOn || !app.air || !app.air.setWindPressures) return; try { app.air.setWindPressures(S.ev && S.status !== 'calm' ? api.windowPressures() : null); } catch (e) { console.error('[building] the air coupling failed', e); } }

  // ---------- the 3D view (made when the first field is there, taken away on reset) ----------
  async function ensureView() {
    if (S.view || S.viewLoading) return S.viewLoading;
    S.viewLoading = import('./wind-view.js').then(m => { if (!S.meta) return null; S.view = m.createWindView(); pushView(); return S.view; }).catch(e => { console.error('[building] the wind view failed to start', e); }).finally(() => { S.viewLoading = null; });
    return S.viewLoading;
  }
  function pushView(what) {
    if (!S.view || !S.meta) return; const sh = S.show;
    S.view.set({ run: S.meta, F: S.F, surface: S.surface, ev: S.ev }, { skin: sh.skin, streamlines: sh.streamlines, tracers: sh.tracers, plane: sh.plane, planePos: sh.planePos, planeQuantity: sh.planeQuantity, arrows: sh.arrows, pedestrian: sh.pedestrian, pedQuantity: sh.pedQuantity, box: sh.box, tracerCount: sh.tracerCount });
    S.view.refresh(what);
    S.lastShown = { ...sh };
  }

  // ---------- control ----------
  function startRun(o = {}) {
    if (!app.houseBox) throw new Error('The house is not loaded yet.');
    const c = conditions();
    if (o.speed != null) { S.manual.speed = Math.max(0, +o.speed); S.follow = false; }
    if (o.fromDeg != null) { S.manual.fromDeg = norm(+o.fromDeg); S.follow = false; }
    if (o.follow != null) S.follow = !!o.follow;
    if (o.quality && QUALITY[o.quality]) S.quality = o.quality;
    if (o.z0 != null) S.z0 = Math.min(2, Math.max(0.005, +o.z0));
    const w = conditions(), h = QUALITY[S.quality].h;
    void c;
    kill(); resetFields();
    S.error = null; S.until = o.until || 'end'; S.runs++;
    const sc = scene(), dir = windVector(w.fromDeg, north());
    S.run = { fromDeg: w.fromDeg, speed: w.speed, z0: S.z0, quality: S.quality, h, dir, source: w.source, started: Date.now(), north: north(), id: S.runs, stateAtStart: weatherStamp() };
    S.stale = false; S.startedAt = Date.now(); S.finishedAt = 0;
    if (!(w.speed > 0.05)) { S.meta = null; setStatus('calm'); emit('status'); resolveWaiters(); touchGraph(); return api.state(); }
    setStatus('voxelising');
    const cells = approxCells(sc, dir, h), cap = app.isPhone && app.isPhone() ? 450000 : 3500000;
    if (cells > cap) { fail(t('The grid would have {n} cells, more than this device allows ({max}). Choose a coarser resolution.', { n: Math.round(cells), max: cap })); return api.state(); }
    const opts = { scene: sc.scene, box: sc.box, speed: Math.max(w.speed, 1), dir, h, z0: S.z0, zFloor: sc.zFloor, maxCells: cap + 200000 };
    const msg = { cmd: 'init', opts };
    S.pending = msg; const r = connect(); r.send(msg);
    emit('status');
    return api.state();
  }
  function approxCells(sc, dir, h) {
    const hb = sc.box, Hb = Math.max(2, hb.max[2] - sc.zFloor), dx = hb.max[0] - hb.min[0], dy = hb.max[1] - hb.min[1], s = Math.abs(dir[0]) * dx + Math.abs(dir[1]) * dy, tt = Math.abs(dir[1]) * dx + Math.abs(dir[0]) * dy;
    return ((2.2 + 5) * Hb + s) / h * ((tt + 2 * Math.max(6, 2 * Hb)) / h) * ((Hb * 3.2) / h);
  }
  function resetFields() { S.F = null; S.ev = null; S.surface = null; S.meta = null; S.health = null; S.mean = false; S.probe = null; if (S.view) { S.view.dispose(); S.view = null; } S.progress = { steps: 0, spinSteps: 0, avgSteps: 0, avgCount: 0, msPerStep: 0, fraction: 0, phase: 'off' }; }
  const weatherStamp = () => { try { const g = app.sun && app.sun.get && app.sun.get(); return g ? { date: g.date, time: g.time, source: app.weather && app.weather.source ? app.weather.source() : null } : null; } catch { return null; } };
  function pause() { if (S.runner && (S.status === 'spinup' || S.status === 'averaging')) S.runner.send({ cmd: 'pause' }); return api.state(); }
  function resume() {
    if (!S.meta) return startRun({});
    if (S.status === 'paused' || S.status === 'done') { S.until = 'forever'; S.runner.send({ cmd: 'run', until: S.status === 'done' ? 'forever' : 'end' }); setStatus(S.progress.steps < S.meta.spinSteps ? 'spinup' : 'averaging'); }
    return api.state();
  }
  function reset() { if (S.airOn && app.air && app.air.setWindPressures) app.air.setWindPressures(null); S.airOn = false; kill(); resetFields(); S.run = null; S.error = null; setStatus('off'); resolveWaiters(); emit('reset'); touchGraph(); return api.state(); }
  const finished = () => new Promise(res => { if (['done', 'calm', 'unstable', 'error', 'off', 'paused'].includes(S.status)) res(api.state()); else S.waiters.push(res); });

  // the wind changed under a finished or running field: the speed rescales it, a turn of more than 5 degrees makes it stale (and runs again when asked to)
  function onWeather() {
    if (!S.run) return; const c = conditions();
    if (S.meta && Math.abs(c.speed - S.run.speed) > 0.01 && c.speed > 0.05 && S.run.speed > 0.05) { S.run.speed = c.speed; S.meta.U10 = c.speed; S.meta.units = unitsOf(S.meta.G, c.speed, S.meta.z0); if (S.F && S.surface) S.ev = evaluate(S.surface, S.meta, S.F); pushAir(); if (S.view) pushView(['skin', 'lines', 'plane', 'ped']); emit('conditions'); touchGraph(); }
    const turned = Math.abs(((c.fromDeg - S.run.fromDeg + 540) % 360) - 180) > 5, calmNow = !(c.speed > 0.05) !== !(S.run.speed > 0.05);
    if ((turned || calmNow) && !S.stale) { S.stale = true; emit('conditions'); if (S.autoRerun && S.follow && ['done', 'paused'].includes(S.status)) startRun({}); }
  }
  let wt = 0; const later = () => { clearTimeout(wt); wt = setTimeout(onWeather, 250); };

  // ---------- what a field says ----------
  const ready = () => !!(S.meta && S.F);
  function reference() {
    if (!S.meta) return null; const G = S.meta.G, U = S.meta.units;
    return { heightM: +G.Hb.toFixed(2), speedMs: +U.UH.toFixed(3), dynamicPressurePa: +U.qH.toFixed(3), windAt10mMs: S.run.speed, roughnessM: S.z0, airDensity: RHO_AIR, convectiveTimeS: +U.Tstar.toFixed(3) };
  }
  function results() {
    if (!ready() || !S.ev) return { status: S.status, available: false };
    const ev = S.ev, nm = (g) => g.kind === 'window' || g.kind === 'door' ? g.id : g.key;
    const pick = x => ({ meanCp: +x.meanCp.toFixed(3), minCp: +x.minCp.toFixed(3), maxCp: +x.maxCp.toFixed(3), meanPressurePa: +x.meanPressurePa.toFixed(2), areaM2: +x.coveredArea.toFixed(2) });
    const nodeLabel = id => { const n = app.nodeByGuid && app.nodeByGuid.get(id); return n ? n.l : id; };
    const groups = ev.groups.filter(g => Number.isFinite(g.meanCp) && (g.kind === 'window' || g.kind === 'door' || g.coveredArea >= 1)).map(g => ({ key: g.key, kind: g.kind, id: g.id || null, label: describeGroup(g, nodeLabel), bearingDeg: g.bearing ?? null, tiltDeg: g.tilt ?? null, ...pick(g) }));
    const elements = ev.elements.map((e, i) => ({ id: e.id, kind: e.kind, label: nodeLabel(e.id), ...(Number.isFinite(e.meanCp) ? pick(e) : { meanCp: null }) })).filter(e => e.meanCp != null);
    return { status: S.status, available: true, simulated: true, averaged: S.mean, averageSteps: S.F.count, run: { ...S.run, dir: undefined }, reference: reference(), facades: groups.filter(g => g.kind === 'facade'), roofPlanes: groups.filter(g => g.kind === 'roof'), windows: groups.filter(g => g.kind === 'window'), doors: groups.filter(g => g.kind === 'door'), undersides: groups.filter(g => g.kind === 'underside'), elements, pedestrian: pedestrianStats(), nm: undefined };
  }
  function describeGroup(g, nodeLabel) {
    const deg = g.bearing != null ? Math.round(g.bearing) : null;
    if (g.kind === 'facade') return t('Facade facing {dir}', { dir: compass(deg) });
    if (g.kind === 'roof') return g.flat ? t('Flat roof') : t('Roof plane facing {dir}', { dir: compass(deg) });
    if (g.kind === 'underside') return t('Undersides (eaves, soffits)');
    return nodeLabel(g.id);
  }
  const POINTS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const compass = deg => deg == null ? '' : `${t(POINTS[Math.round(deg / 45) % 8])} (${Math.round(deg)}°)`;
  let pedCache = null;
  function pedestrianStats() {
    if (!ready()) return null; const key = S.F.count + '|' + S.snapAt + '|' + S.run.speed; if (pedCache && pedCache.key === key) return pedCache.v;
    const G = S.meta.G, R = 20, n = 40, c = G.c, best = { speedMs: 0, ratio: 0, at: null }; let sum = 0, cnt = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = c[0] - R + 2 * R * (i + 0.5) / n, y = c[1] - R + 2 * R * (j + 0.5) / n, z = (app.groundZ ? app.groundZ(x, y) : G.zFloor) + 1.5, p = probeAt(S.meta, S.F, [x, y, z]);
      if (!p || p.solid) continue; const ratio = p.speed / windAt(S.meta, 1.5); sum += p.speed; cnt++;
      if (p.speed > best.speedMs) { best.speedMs = p.speed; best.ratio = ratio; best.at = [x, y, z - 1.5]; }
    }
    const v = cnt ? { heightM: 1.5, maxSpeedMs: +best.speedMs.toFixed(2), maxSpeedUpRatio: +best.ratio.toFixed(2), maxAt: best.at.map(a => +a.toFixed(1)), meanSpeedMs: +(sum / cnt).toFixed(2), undisturbedMs: +windAt(S.meta, 1.5).toFixed(2), areaM: [2 * R, 2 * R] } : null;
    pedCache = { key, v }; return v;
  }
  // the wind load on the surfaces: the mean pressure on each group and element in Pa, relative to the free stream (positive pushes on the surface), with the reference dynamic pressure
  function pressures() {
    const base = { simulated: true, units: 'Pa', note: 'Mean pressure relative to the free-stream static pressure from the page\'s coarse wind run (SIMULATED, not a wind-engineering assessment); positive presses on the surface.' };
    if (S.status === 'calm') return { ...base, status: 'calm', referenceDynamicPressurePa: 0, referenceHeightM: null, surfaces: [] };
    if (!ready() || !S.ev) return { ...base, status: S.status, referenceDynamicPressurePa: null, referenceHeightM: null, surfaces: [] };
    const R = results(), ref = R.reference, one = g => ({ id: g.id || g.key, kind: g.kind, label: g.label, meanPa: g.meanPressurePa, meanCp: g.meanCp, minCp: g.minCp, maxCp: g.maxCp, areaM2: g.areaM2 });
    return { ...base, status: S.status, averaged: S.mean, stale: S.stale, run: { fromDeg: S.run.fromDeg, speed: S.run.speed }, referenceDynamicPressurePa: ref.dynamicPressurePa, referenceHeightM: ref.heightM, referenceSpeedMs: ref.speedMs, surfaces: [...R.facades, ...R.roofPlanes, ...R.windows, ...R.doors, ...R.undersides].map(one), elements: R.elements.map(e => ({ id: e.id, kind: e.kind, label: e.label, meanPa: e.meanPressurePa, meanCp: e.meanCp, areaM2: e.areaM2 })) };
  }
  const windowPressures = () => { const p = pressures(), out = {}; if (p.status === 'calm') return out; for (const s of p.surfaces) if (s.kind === 'window' || s.kind === 'door') out[s.id] = s.meanPa; return out; };
  function probe(p) {
    if (!ready()) return null; const w = Array.isArray(p) ? p : [p.x, p.y, p.z], r = probeAt(S.meta, S.F, w); if (!r) return { inside: false };
    if (r.solid) return { solid: true, point: w };
    const from = norm(bearingOf(-r.u[0], -r.u[1], north())), pr = { point: w.map(a => +a.toFixed(2)), speedMs: +r.speed.toFixed(2), fromDeg: r.speed > 0.01 ? Math.round(from) : null, upMs: +r.u[2].toFixed(2), pressurePa: +r.pressurePa.toFixed(2), cp: +r.cp.toFixed(3), heightAboveGroundM: +(w[2] - (app.groundZ ? app.groundZ(w[0], w[1]) : S.meta.G.zFloor)).toFixed(2), speedUpRatio: +(r.speed / windAt(S.meta, Math.max(0.3, w[2] - S.meta.G.zFloor))).toFixed(2), averaged: S.mean };
    S.probe = pr; if (S.view) S.view.setMarker(w); emit('probe'); return pr;
  }
  function summary() {
    if (!S.run) return { status: S.status, ran: false };
    const R = ready() && S.ev ? results() : null, m = S.meta, U = m && m.units, H = S.health;
    const nuLat = H ? (H.meanTau - 0.5) / 3 : (m ? (m.tau0 - 0.5) / 3 : null);
    return {
      status: S.status, ran: true, simulated: true, id: S.run.id, stale: S.stale, error: S.error,
      conditions: { windSpeed10mMs: S.run.speed, windFromDeg: S.run.fromDeg, source: S.run.source, roughnessLengthM: S.run.z0, profile: 'logarithmic', referenceHeightM: U_REF_HEIGHT },
      method: m ? { name: 'lattice Boltzmann D3Q19, BGK collision, Smagorinsky subgrid model', cellSizeM: m.h, grid: [m.G.nx, m.G.ny, m.G.nz], cells: m.cells, domainM: m.G.sizeM.map(x => +x.toFixed(1)), tau0: m.tau0, smagorinskyCs: m.cs, latticeVelocityAt10m: ULAT, timeStepS: +U.dt.toExponential(3), voxel: m.voxel, memoryBytes: m.memoryBytes, msPerStep: S.progress.msPerStep, stepsPerConvectiveTime: +m.stepsPerT.toFixed(1), worker: !S.inline,
        effectiveReynolds: nuLat ? { house: Math.round(U.uH * (m.G.Hb / m.G.h) / nuLat), definition: 'U(H) H / nu_eff with the lattice viscosity (molecular + mean subgrid) of the run; real wind is about 10^6 to 10^7' } : null } : null,
      progress: { steps: S.progress.steps, spinSteps: S.progress.spinSteps, averagingSteps: S.F ? S.F.count : 0, plannedAveragingSteps: S.progress.avgSteps, convectiveTimes: m ? +(S.progress.steps / m.stepsPerT).toFixed(1) : 0, simulatedSeconds: U ? +(S.progress.steps * U.dt).toFixed(1) : 0, averagingWindowSeconds: U && S.F ? +(S.F.count * U.dt).toFixed(1) : 0, averaged: S.mean },
      reference: reference(), results: R, verification: { status: 'unverified', note: 'The solver checks (tests/gate/checks/check_building_wind_solver.mjs) verify the method; this run itself has no measurement to compare with.' },
    };
  }
  async function exportField() {
    if (!ready()) throw new Error('There is no wind field yet: run the simulation first.');
    const U = S.meta.units, G = S.meta.G, N = S.F.rho.length, toB64 = a => { let s = ''; const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(s); };
    const conv = (a, f, off = 0) => { const o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = (a[i] - off) * f; return o; };
    const json = { format: 'fzk-wind-field/1', simulated: true, note: 'SIMULATED: a coarse large-eddy-style lattice Boltzmann run of the page, not a measurement. Arrays are base64 of little-endian float32, x fastest, then y, then z; solid cells are 0. The grid frame: x along the wind, y to its left, z up; world = c + (gx - ox) d + (gy - oy) e.',
      grid: { nx: G.nx, ny: G.ny, nz: G.nz, cellSizeM: G.h, zFloor: G.zFloor, c: G.c, dir: G.dir, e: G.e, ox: G.ox, oy: G.oy }, run: { ...S.run, dir: S.run.dir }, units: { velocity: 'm/s', pressure: 'Pa (relative to the free stream)' }, averaged: S.mean, averageSteps: S.F.count,
      solid: toB64(S.meta.solid), speedXMs: toB64(conv(S.F.ux, U.vs)), speedYMs: toB64(conv(S.F.uy, U.vs)), speedZMs: toB64(conv(S.F.uz, U.vs)), pressurePa: toB64(conv(S.F.rho, U.ps / 3, 1)) };
    const blob = new Blob([JSON.stringify(json)], { type: 'application/json' });
    if (typeof document !== 'undefined') { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'fzk-haus-wind-field.json'; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }
    return { bytes: blob.size, cells: N, file: 'fzk-haus-wind-field.json' };
  }
  const FORMULAS = () => ([
    { id: 'lbm', text: 'f_i(x + c_i, t + 1) = f_i - (f_i - f_i^eq) / tau', where: 'D3Q19 populations, BGK collision' },
    { id: 'feq', text: 'f_i^eq = w_i rho (1 + 3 c_i.u + 4.5 (c_i.u)^2 - 1.5 u.u)', where: 'equilibrium' },
    { id: 'nu', text: 'nu = (tau - 1/2) / 3', where: 'viscosity from the relaxation time, in lattice units' },
    { id: 'smag', text: 'tau = (tau0 + sqrt(tau0^2 + 18 sqrt(2) Cs^2 |Pi| / rho)) / 2', where: 'Smagorinsky subgrid closure' },
    { id: 'moments', text: 'rho = sum f_i, rho u = sum f_i c_i, p = rho / 3', where: 'macroscopic moments' },
    { id: 'profile', text: 'U(z) = U10 ln((z + z0) / z0) / ln((10 + z0) / z0)', where: 'inflow, logarithmic law of the wall' },
    { id: 'cp', text: 'Cp = (p - p_inf) / (1/2 rho_air U_H^2)', where: 'pressure coefficient, reference the wind at the height H of the house' },
    { id: 'ratio', text: 'R = |u(1.5 m)| / U_undisturbed(1.5 m)', where: 'pedestrian-level speed-up ratio' },
  ]);

  // ---------- the graph (a part of the analysis graph) ----------
  let graphRegistered = false;
  function touchGraph() { if (app.analysis && graphRegistered) app.analysis.touch('wind'); }
  function registerGraph() {
    if (graphRegistered || !app.analysis) return;
    graphRegistered = true; import('./wind-graph.js').then(m => { app.analysis.registerPart('wind', () => m.windTriples(api)); app.analysis.touch('wind'); }).catch(e => { graphRegistered = false; console.error('[building] the wind graph part failed', e); });
  }

  const api = {
    active: true, constants: { ulat: ULAT, rhoAir: RHO_AIR, tau0: TAU0, smagorinskyCs: CS_SMAG, spinUpConvectiveTimes: SPIN_T, averagingConvectiveTimes: AVG_T, referenceHeightM: U_REF_HEIGHT, defaultRoughnessM: Z0_DEFAULT, resolutions: Object.fromEntries(Object.entries(QUALITY).map(([k, v]) => [k, v.h])) },
    state() { return { status: S.status, follow: S.follow, quality: S.quality, z0: S.z0, conditions: conditions(), run: S.run ? { ...S.run, dir: undefined } : null, progress: { ...S.progress }, stale: S.stale, error: S.error, available: ready() && !!S.ev, averaged: S.mean, inline: S.inline, show: { ...S.show }, probe: S.probe, autoRerun: S.autoRerun, airOn: S.airOn, airAvailable: !!(app.air && app.air.setWindPressures), meta: S.meta ? { cells: S.meta.cells, h: S.meta.h, grid: [S.meta.G.nx, S.meta.G.ny, S.meta.G.nz], memoryBytes: S.meta.memoryBytes, voxel: S.meta.voxel, voxelMs: S.meta.voxelMs, surfaceMs: S.surfaceMs, stepsPerT: S.meta.stepsPerT, units: S.meta.units, surfacePieces: S.surface ? S.surface.n : 0, tau0: S.meta.tau0, cs: S.meta.cs } : null, health: S.health }; },
    conditions,
    setConditions(o = {}) {
      if ('follow' in o) S.follow = !!o.follow; if (o.speed != null) { S.manual.speed = Math.max(0, +o.speed); if (!('follow' in o)) S.follow = false; } if (o.fromDeg != null) { S.manual.fromDeg = norm(+o.fromDeg); if (!('follow' in o)) S.follow = false; }
      if (o.z0 != null) S.z0 = Math.min(2, Math.max(0.005, +o.z0)); if (o.quality && QUALITY[o.quality]) S.quality = o.quality; if ('autoRerun' in o) S.autoRerun = !!o.autoRerun;
      if (S.run && (o.z0 != null || o.quality)) S.stale = true;
      onWeather(); emit('conditions'); return conditions();
    },
    start: o => { registerGraph(); return startRun(o || {}); },
    run: async o => { registerGraph(); startRun({ ...(o || {}), until: 'end' }); return finished(); },
    pause, resume, reset, finished, results, pressures, windowPressures, probe, summary, exportField, formulas: FORMULAS,
    show(o) { if (!o) return { ...S.show }; Object.assign(S.show, o); if (S.view) pushView(Object.keys(o).map(k => ({ skin: 'skin', streamlines: 'lines', tracers: 'tracers', plane: 'plane', planePos: 'plane', planeQuantity: 'plane', arrows: 'plane', pedestrian: 'ped', pedQuantity: 'ped', box: 'box', tracerCount: 'tracers' }[k])).filter(Boolean)); else if (S.meta && S.F) ensureView(); emit('show'); return { ...S.show }; },
    view: () => S.view, viewStats: () => (S.view ? S.view.stats() : null), legend: () => (S.view ? S.view.legend() : null),
    surface: () => S.surface, meta: () => S.meta, fields: () => S.F, evaluation: () => S.ev, scene,
    useInAir(on) { if (on && !(app.air && app.air.setWindPressures)) throw new Error('This page has no air model (the 2026-12-04 services data).'); S.airOn = !!on; if (on) pushAir(); else if (app.air && app.air.setWindPressures) app.air.setWindPressures(null); emit('conditions'); return S.airOn; },
    clearProbe() { S.probe = null; if (S.view) S.view.setMarker(null); emit('probe'); },
    memory() { return { solverBytes: S.meta ? S.meta.memoryBytes : 0, fieldBytes: S.F ? S.F.rho.byteLength * 4 : 0 }; },
  };
  app.wind = api;
  app.on('time', later); app.on('weather', later);
  if (app.registerReset) app.registerReset('simulation', () => { const had = S.status !== 'off'; if (had) reset(); return had; }, t('wind simulation'), () => ({ status: S.status === 'off' ? 'off' : 'on' }));
  registerGraph();
  return api;
}
export const wind = () => app.wind || initWind();
void toGrid; void logLaw;
