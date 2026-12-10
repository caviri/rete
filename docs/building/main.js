// Boot. The order is: the house on screen first, everything else after.
//   1. renderer and scene (scene.js), the index and the GLB are fetched in parallel
//   2. the GLB is decoded: the house is added with one plain material and drawn (first frame)
//   3. after that frame: textures, the doors and windows, the batches, the panels, the sun
//   4. the services layer, the WebMCP tools, the scenery. `ready` is the end of all of it.
// Walk mode and the thermal model are not loaded here: the first use loads them (app.loadWalk,
// app.loadThermal). See README.md.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { app } from './app.js';
import { t, applyStatic } from './i18n.js';
import { initScene } from './scene.js';
import './logs.js';   // the log starts with the page (errors, loads); the shell's tabs come later

// the page's language: the static markup (data-i18n attributes) and the title; every other module draws its text with t()
applyStatic();
document.title = t('FZK-Haus 3D Explorer — a building as a knowledge graph');

const DATA = 'https://data.graphplaza.com/cad/fzk-viewer.json';
// Optional systems layer, on R2; 404 until it is uploaded. Nothing is kept in docs/.
export const SYSTEMS_JSON = 'https://data.graphplaza.com/cad/fzk-haus-systems-2026-12-09.json';
export const SYSTEMS_RETE = 'https://data.graphplaza.com/cad/fzk-haus-systems-2026-12-09.rete';
// the lines of the bill of quantities are a separate file (the main file is under the size at which they are split off); fetched when the Materials sheet's Quantities view opens
export const SYSTEMS_QUANTITIES = SYSTEMS_JSON.replace(/.json$/, '.quantities.json');
app.SYSTEMS_JSON = SYSTEMS_JSON; app.SYSTEMS_RETE = SYSTEMS_RETE; app.SYSTEMS_QUANTITIES = SYSTEMS_QUANTITIES;
// Optional weather layer (hourly weather at the site: the typical year and 2025), on R2; 404 until it is uploaded. See weather.js and CONTRACT.md of the data.
export const WEATHER_JSON = 'https://data.graphplaza.com/cad/fzk-haus-weather-2026-11-29.json';
export const WEATHER_RETE = 'https://data.graphplaza.com/cad/fzk-haus-weather-2026-11-29.rete';
app.WEATHER_JSON = WEATHER_JSON; app.WEATHER_RETE = WEATHER_RETE;
// Optional land layer (terrain, kinds of land, trees and shrubs with their root space, growth, foliage by temperature), on R2; 404 until it is uploaded: the page keeps its flat ground. See land.js and CONTRACT.md of the data.
export const LAND_JSON = 'https://data.graphplaza.com/cad/fzk-haus-land-2026-12-07.json';
export const LAND_RETE = 'https://data.graphplaza.com/cad/fzk-haus-land-2026-12-07.rete';
app.LAND_JSON = LAND_JSON; app.LAND_RETE = LAND_RETE;

let resolveReady;
app.readyPromise = new Promise(r => { resolveReady = r; });
app.whenReady = () => app.readyPromise;
app.timing = {};
const mark = k => { app.timing[k] = Math.round(performance.now()); };

const lmsg = document.getElementById('lmsg');
const say = m => { if (lmsg) lmsg.textContent = m; };
// The loading screen: the steps light up as the page gets there. `mini` turns the splash into a small card (the house is on
// screen), `end` fades it out. Nothing here holds anything up: it only shows where the boot is.
const ldEl = document.getElementById('loading');
const ld = {
  step(id, state) {
    const li = ldEl && ldEl.querySelector(`[data-step="${id}"]`); if (li) { li.classList.remove('on', 'done', 'fail'); li.classList.add(state); }
    if (state !== 'on') this.bar(({ model: 40, finish: 60, services: 80, around: 100 })[id] || 0);
  },
  bar(pct) {   // never goes back; the number under it (and in the small card) says the same
    const i = ldEl && ldEl.querySelector('#bar>i'); if (!i) return;
    const v = Math.min(100, Math.max(parseFloat(i.style.width) || 0, pct)); i.style.width = v + '%';
    const n = ldEl.querySelector('#ldPct'); if (n) n.textContent = Math.round(v) + ' %';
  },
  mini() { if (ldEl) ldEl.classList.add('mini'); },
  end() { if (!ldEl) return; ldEl.classList.add('out'); setTimeout(() => { ldEl.style.display = 'none'; }, 480); },
  fail(id) { this.step(id, 'fail'); },
};
ld.step('model', 'on');
const later = () => new Promise(r => setTimeout(r, 0));
const paint = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

// the index is fetched like the model is: a failed request is tried again (twice) before the page gives up
async function fetchJson(url, tries = 3) {
  for (let a = 0; ; a++) {
    try { const r = await fetch(url); if (!r.ok) throw new Error('HTTP ' + r.status + ' for ' + url); return await r.json(); }
    catch (e) { if (a >= tries - 1) throw e; await new Promise(r => setTimeout(r, 500 * (a + 1))); }
  }
}

async function fetchSystems() {
  try {
    const r = await fetch(SYSTEMS_JSON);
    if (!r.ok) return null;                 // 404 is the normal case until the systems layer exists
    return await r.json();
  } catch { return null; }
}

async function fetchLand() {
  try {
    const r = await fetch(LAND_JSON);
    if (!r.ok) return null;                 // 404 is the normal case until the land file exists: the page keeps its flat ground
    const j = await r.json();
    return j && j.terrain && j.terrain.recipe && j.trees ? j : null;
  } catch { return null; }
}

async function fetchWeather() {
  try {
    const r = await fetch(WEATHER_JSON);
    if (!r.ok) return null;                 // 404 is the normal case until the weather file exists: the page runs as before
    const j = await r.json();
    return j && j.series && j.sources ? j : null;
  } catch { return null; }
}

// ---------- modules that load on first use ----------
let walkP = null, thermalP = null, sceneryP = null, energyP = null;
// A stand-in for app.walk until walk.js is loaded: reading it is free, using it loads the module.
function walkStub() {
  const load = () => app.loadWalk();
  const key = e => {
    if (e.key.toLowerCase() !== 'f' || e.ctrlKey || e.metaKey || e.altKey) return;
    const a = document.activeElement; if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
    e.preventDefault(); load().then(w => w.enter({ animate: true }));
  };
  addEventListener('keydown', key);
  app._walkKey = key;
  app.walk = {
    stub: true, active: false, info: () => ({ active: false }),
    enter: async o => (await load()).enter(o), leave: async o => (await load()).leave(o), toggle: async () => (await load()).toggle(),
    teleport: async (...a) => (await load()).teleport(...a), findFree: async (...a) => (await load()).findFree(...a),
  };
}
app.loadWalk = () => walkP || (walkP = import('./walk.js').then(m => {
  removeEventListener('keydown', app._walkKey);
  m.initWalk(); m.buildWalk(); mark('walk');
  // the hotbar and the handheld tools start with first person (they never block it: if they fail to load, first person works as before)
  return import('./tools.js').then(tl => { tl.initTools(); mark('tools'); return app.walk; }).catch(e => { console.warn('[building] the hotbar did not start', e); return app.walk; });
}));
app.loadThermal = () => thermalP || (thermalP = (async () => {
  if (!app.svc) throw new Error('The building-services layer is not loaded.');
  const [TH, TU] = await Promise.all([import('./thermal.js'), import('./thermal-ui.js')]);
  const th = TH.initThermal(app.svc); TU.initThermalUi(app.svc, th); mark('thermal');
  return th;
})());
// the analysis properties of the materials (fea-materials.js): read from the tracked fea/analysis.rete when an analysis first needs them
let feaMatP = null;
app.loadFeaMaterials = () => feaMatP || (feaMatP = import('./fea-materials.js').then(m => m.initFeaMaterials()).catch(e => { feaMatP = null; throw e; }));
// the structural analysis (fea-run.js: app.fea): loaded when the Structure pane opens or a tool asks
let feaP = null;
app.loadFea = () => feaP || (feaP = import('./fea-run.js').then(m => m.initFea()).catch(e => { feaP = null; throw e; }));
// the energy model and its tab: loaded when the Energy tab opens, an energy thing is picked or app.energy.open() is called (energy.js, energy-ui.js)
app.loadEnergy = () => energyP || (energyP = (async () => {
  if (!app.svc || !(app.systems && app.systems.energy)) throw new Error('The energy model needs the services layer with an energy section (the 2026-11-29 systems file).');
  const [EN, EU] = await Promise.all([import('./energy.js'), import('./energy-ui.js')]);
  const en = EN.initEnergy(app.svc); EU.initEnergyUi(app.svc, en); mark('energy');
  return en;
})().catch(e => { energyP = null; throw e; }));
app.findCoplanar = () => import('./zfight.js').then(m => m.findCoplanar());   // the z-fighting diagnostic, see zfight.js
app.findNearCoplanar = mm => import('./zfight.js').then(m => m.findNearCoplanar(mm));   // the same for faces a few mm apart (they collapse into one depth far away)
// the weather: app.weather (data and state, weather.js) is created at boot when the file is there; this loads what draws it (3D look, panel, tab)
let weatherP = null;
app.loadWeather = () => weatherP || (weatherP = (async () => {
  if (!app.weather) throw new Error('The weather layer is not loaded (the weather file is missing).');
  const [FX, UI, RU] = await Promise.all([import('./weather-fx.js'), import('./weather-ui.js'), import('./weather-rules.js')]);
  FX.initWeatherFx(); UI.initWeatherUi(); RU.initWeatherRules(); mark('weather');
  return app.weather;
})().catch(e => { weatherP = null; throw e; }));
app.loadScenery = () => sceneryP || (sceneryP = import('./scenery.js').then(m => { m.initScenery(); mark('scenery'); return app.scenery; }));

async function bootServices(systems) {
  const [S, UI, W] = await Promise.all([import('./systems.js'), import('./systems-ui.js'), import('./webmcp.js')]);
  const svc = S.initSystems(systems);
  UI.initSystemsUi(svc);
  try { (await import('./roofwindow.js')).initRoofWindow(svc); } catch (e) { console.error('[building] the roof window failed to start', e); }   // frame, sash, blind, drive and rain rule (roofwindow.js)
  if (systems.basement) { try { (await import('./basement.js')).initBasement(svc); } catch (e) { console.error('[building] the cellar failed to start', e); } }   // the designed cellar (basement.js)
  if (systems.reservoir) { try { (await import('./reservoir.js')).initReservoir(svc, systems); } catch (e) { console.error('[building] the house water reservoir failed to start', e); } }   // the house water reservoir of the data 2026-12-07: level, booster pump, bypass (reservoir.js)
  if (systems.brick) { try { const br = (await import('./brick.js')).initBrick(svc, systems); if (br) (await import('./brick-ui.js')).initBrickUi(br); } catch (e) { console.error('[building] the Brick layer failed to start', e); } }   // Brick 1.5.0 next to sys: (data 2026-12-09): the inspector card, the classes, the colouring, get_brick (brick.js, brick-ui.js)
  try { (await import('./roundwindow.js')).initRoundWindows(); } catch (e) { console.error('[building] the round windows failed to start', e); }   // their API and the inspector rows (the sash itself is built with the other windows: states.js)
  // the thermal day: the section is here, its code loads when it is first opened
  // (the shell has the Thermal panel in the page; opening it loads the model, see shell-init.js)
  if (app.shell && app.shell.state().side === 'thermal') app.loadThermal().catch(e => console.error('[building] thermal failed to load', e));
  mark('services');
  if (systems.energy) {   // a stand-in until the model is loaded: using it loads it
    app.energy = { stub: true, load: () => app.loadEnergy(), open: async () => { await app.loadEnergy(); return app.energy.open(); } };
    app.on('select', e => { const th = e && e.kind === 'pickable' && svc.has(e.id) ? svc.thingFor(e.id) : null; if (th && (th.system === 'energy' || th.d.type === 'utility-meter')) app.loadEnergy().catch(err => console.error('[building] energy failed to load', err)); });
  }
  return W;
}

async function boot() {
  const stage = document.getElementById('stage');
  const dataP = fetchJson(DATA);
  const systemsP = fetchSystems();
  const weatherJsonP = fetchWeather();
  const landP = fetchLand();
  initScene(stage);
  // not needed for the first frame: fetched in parallel with the model, run after it
  const modsP = Promise.all([import('./materials.js'), import('./states.js'), import('./sun.js'), import('./ui.js'), import('./shell-init.js').catch(e => { console.error('[building] the shell failed to load', e); return null; })]);   // the house works without the shell
  modsP.catch(() => {});
  const graph = await dataP;
  app.graph = graph;
  graph.nodes.forEach((n, i) => { n.i = i; app.nodeByGuid.set(n.n, n); });

  const loader = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath('https://www.gstatic.com/draco/versioned/decoders/1.5.7/'));
  let gltf = null;
  for (let a = 0; a < 3 && !gltf; a++) {
    try { gltf = await loader.loadAsync(graph.glb, e => { if (e.total) ld.bar(40 * e.loaded / e.total); }); }   // the model's download is the first 40 % of the bar
    catch (e) { if (a === 2) { ld.fail('model'); say(t('could not load the 3D model.')); console.warn(e); return; } await new Promise(r => setTimeout(r, 500 * (a + 1))); }
  }

  // ---- first frame: the house, one plain material, voids and room volumes hidden as they are by default
  const plain = new THREE.MeshStandardMaterial({ color: '#e9e3d6', roughness: 0.9 });
  gltf.scene.traverse(o => {
    if (!o.isMesh) return;
    o.userData.guid = o.name;
    app.meshByGuid.set(o.name, o);
    const n = app.nodeByGuid.get(o.name);
    if (n && (n.k === 'Space' || n.c === 'IfcOpeningElement')) o.visible = false;
    o.material = plain;
  });
  app.house.add(gltf.scene);
  app.house.updateMatrixWorld(true);
  app.houseBox = new THREE.Box3().setFromObject(app.house);
  const hb = app.houseBox; app.plot = { x0: hb.min.x - 14, x1: hb.max.x + 14, y0: hb.min.y - 12, y1: hb.max.y + 12 };   // the walker and the fence stay inside
  app.frameAll(true);
  app.applySunDefault();
  ld.step('model', 'done'); ld.step('finish', 'on');   // the splash stays: the scene is shown when all of it is there, trees and all
  app.renderNow(); mark('firstFrame');
  document.getElementById('count').textContent = `(${graph.nodes.length})`;
  await paint();

  // ---- everything the first frame did not need
  const [M, S, SUN, UI, SHELL] = await modsP;
  const systems = await systemsP;          // started with the page; the door hinges are in it
  app.systems = systems;
  if (systems && systems.basement) { try { (await import('./terrain-hole.js')).initTerrainHole(systems); } catch (e) { console.error('[building] the opening in the ground failed', e); } }   // the stairwell of the outside cellar stair cuts the ground, before the land and the scenery make theirs (terrain-hole.js)
  { const lj = await landP; if (lj) { try { (await import('./land.js')).initLand(lj); mark('land'); } catch (e) { console.error('[building] the land layer failed to start', e); } } }   // before the services and the scenery: the ground and the plants follow its terrain
  if (systems) { try { (await import('./statevars.js')).initStateVars(systems); } catch (e) { console.error('[building] the state variables failed to start', e); } }   // before the doors and windows take their states
  SUN.initSun(); M.initMaterials(); S.initStates();
  SUN.siteFromSystems(systems);
  walkStub();
  try { (await import('./viewport.js')).initViewport(); mark('viewport'); } catch (e) { console.error('[building] the viewport failed to start', e); }   // layouts, sections, camera modes, reset
  app.buildEnv();
  await later();

  const rooms = [];
  graph.nodes.filter(n => n.k === 'Space').forEach(n => {
    const m = app.meshByGuid.get(n.n); if (!m) return;
    const box = new THREE.Box3().setFromObject(m);
    const el = graph.storeys[n.st] ? +graph.storeys[n.st].el : box.min.z;
    const r = { guid: n.n, label: n.l, storey: n.st, box, center: box.getCenter(new THREE.Vector3()), floorZ: el + 0.001, node: n };
    app.roomByGuid.set(n.n, r); rooms.push(r);
  });
  S.buildStates();          // splits doors and windows into parts, hangs the leaves on hinges
  await later();
  try { await (await import('./roofwindow.js')).cutRoof(); } catch (e) { console.error('[building] the roof window hole failed', e); }   // a real hole in Dach-1 and the cut rafter, before the batches are made from them
  if (systems && systems.basement) { try { (await import('./terrain-hole.js')).cutLawnPlate(); } catch (e) { console.error('[building] the lawn plate opening failed', e); } }   // the lawn plate of the model has the stairwell of the outside cellar stair cut out, before the batches (terrain-hole.js)
  M.applyMaterials(rooms);  // textures, UVs, the batches, floors and name sprites
  app.setRoomLights(rooms);
  await later();
  UI.initUI();
  try { if (SHELL) { const t0 = performance.now(); SHELL.initShell(); app.timing.shellMs = Math.round(performance.now() - t0); } } catch (e) { console.error('[building] the shell failed to start', e); }
  import('./clock.js').then(c => c.initClock());
  import('./minimap.js').then(m => m.initMinimap()).catch(e => console.error('[building] the minimap failed to start', e));
  try { if (localStorage.getItem('reteBuilding.placed')) import('./placed-tools.js').then(m => m.boot && m.boot()).catch(e => console.error('[building] the placed instruments failed to start', e)); } catch { /* no storage */ }
  app.settleStates();
  app.sun.set({});          // light the scene for the real date and time
  app.renderNow();
  ld.step('finish', 'done'); ld.step('services', 'on');
  app.interactive = true; mark('interactive');
  app.emit('interactive', {});
  import('./small-screen.js').then(m => m.initSmallScreen()).catch(e => console.error('[building] the phone note did not start', e));
  import('./vision-boot.js').then(m => m.initVisionBoot()).catch(e => console.error('[building] the vision modes did not start', e));   // the stand-in, the key and the chip; vision.js loads on first use
  import('./photos-boot.js').then(m => m.initPhotosBoot()).catch(e => console.error('[building] the camera did not start', e));   // the button and the keys; photos.js loads on first use
  await paint();

  // ---- the services layer, the tools and the scenery
  let W = null;
  if (systems) { try { W = await bootServices(systems); } catch (e) { console.error('[building] the services layer failed to start', e); } }
  ld.bar(72);
  if (!W) W = await import('./webmcp.js');
  W.wireWebMcp();
  if (app.svc) W.addTools(W.systemsTools());
  W.addTools(W.perfTools());
  await W.addExtraTools();   // the shell's tools, and the rendering side's when its module is there
  mark('tools');
  ld.step('services', app.svc ? 'done' : 'fail'); ld.step('around', 'on');
  try { await app.loadScenery(); } catch (e) { console.error('[building] the scenery failed to start', e); }
  ld.bar(88);
  const wxJson = await weatherJsonP;
  if (wxJson) { try { (await import('./weather.js')).initWeather(wxJson); await app.loadWeather(); } catch (e) { console.error('[building] the weather layer failed to start', e); } }
  if (app.svc && app.systems && (app.systems.air || app.systems.acoustics)) {   // data 2026-12-04: CO2 and wind in every room, room acoustics (after the weather: the wind comes from it)
    try { if (app.systems.air) (await import('./air.js')).initAir(); } catch (e) { console.error('[building] the air model failed to start', e); }
    try { if (app.systems.acoustics) (await import('./acoustics.js')).initAcoustics(); } catch (e) { console.error('[building] the room acoustics failed to start', e); }
    try { if (app.air) (await import('./air-ui.js')).initAirUi(app.air); } catch (e) { console.error('[building] the Gases section failed to start', e); }   // their sections of the Services panel
    try { if (app.acoustics) (await import('./acoustics-ui.js')).initAcousticsUi(app.acoustics); } catch (e) { console.error('[building] the Acoustics section failed to start', e); }
  }
  ld.bar(95);
  try { (await import('./facade.js')).initFacade(); mark('facade'); } catch (e) { console.error('[building] the façade decoration failed to start', e); }   // after the weather: the plants follow its frost rule
  ld.step('around', 'done'); ld.end();
  app.renderNow();
  app.ready = true; mark('ready');
  app.emit('ready', { systems: !!systems, services: !!app.svc });
  resolveReady();
}

boot().catch(e => { console.error(e); say(/webgl/i.test(String(e && e.message)) ? t('This browser or device could not start 3D drawing (WebGL). Try another browser, or open the page on a desktop computer.') : t('Something went wrong: {error}', { error: e.message || e })); });
