// The Display panel (rail entry "display"): everything that decides what the 3D view shows, in one place, as grouped switches that
// mirror the real state both ways. It uses the same API as the Explore, Services and Sun panels (app.setVisibility, app.svc, app.scenery,
// app.rooms ...), never their DOM: each switch reads its state from the app and listens to the app's events, so a change made anywhere
// else (a menu, a key, a WebMCP tool, a link) shows here. Every change goes through the command `display.set`, so it is in the palette
// source, the log and the status bar like any other command. APIs the other agents are still adding (flow animation, the blurred backdrop)
// are feature-detected with has(): the control is shown disabled, with a tooltip, until they exist.
//   key=value   what `display.set` takes: class:IfcWall=on, storey:1=off, roof=on, names=off, rooms=fill, layer:heating=on, xray=on,
//               scenery=on, landscape=on, cloudshadows=on, marksight=on, lights=on, sunpath=on, sunyear=on, moonpath=on, loops=on, tap:ID=on, colour=class, flow=on, backdrop=on, layout=quad, highlight=outline|fill, quality=low, classes=all|none, services=all|none
import { app } from './app.js';
import { $, esc, has, dn, ui as sharedUi } from './shared.js';
import { t } from './i18n.js';
import { thingName } from './queries.js';
import { CLASS_ORDER, CLASS_STYLE, pretty, colOf, storeyName } from './classes.js';

const NA = () => t('not available yet');
const ROOM_STYLES = () => [['outline', t('Outline')], ['floor', t('Outline and floor')], ['fill', t('Filled volume')], ['off', t('Hidden')]];
const COLOURS = () => [['realistic', t('Realistic')], ['class', t('By class')]];
const QUALITY = () => [['low', t('Low')], ['medium', t('Medium')], ['high', t('High')]];
const HIGHLIGHTS = () => [['outline', t('Outline')], ['fill', t('Fill')]];
const LAYOUTS = () => [['single', t('Single view')], ['quad', t('Four views')]];

let built = '', syncing = false, pending = false;
let D = null;            // the defaults, captured when the panel starts and when the services layer arrives
let lastBefore = null;   // what "Defaults" replaced, for Undo
const openSecs = { building: true, services: true, light: true, weather: true, land: true, motion: true, views: true, quality: true };

// ---------------------------------------------------------------- reading the real state
const vis = () => app.getVisibility();
const layout = () => (has('viewport.getLayout') ? app.viewport.getLayout() : (app.viewport && app.viewport.layout) || 'single');
function read(key) {
  const i = key.indexOf(':'), k = i < 0 ? key : key.slice(0, i), id = i < 0 ? '' : key.slice(i + 1);
  switch (k) {
    case 'class': return vis().classes.includes(id);
    case 'storey': return vis().storeys.includes(+id);
    case 'roof': return vis().roof;
    case 'names': return vis().roomNames;
    case 'layer': { const l = app.svc && app.svc.layerState().find(x => x.id === id); return !!(l && l.visible); }
    case 'xray': return !!(app.svc && app.svc.isXray());
    case 'marksight': return !!(app.marks && app.marks.get().sightOnly);
    case 'wx': return app.weather ? !!app.weather.fx()[id] : false;
    case 'minimap': return !!(app.minimap && app.minimap.enabled());
    case 'tools': return app.tools ? app.tools.enabled() : sharedUi.toolsOff !== true;
    case 'scenery': return app.scenery ? !!app.scenery.get().on : true;
    case 'facade': return app.facade ? !!app.facade.get().visible : false;
    case 'landscape': return app.landscape ? !!app.landscape.get().visible : true;
    case 'branches': return app.treeDetail ? !!app.treeDetail.get().branches : false;
    case 'leaves': return app.treeDetail ? !!app.treeDetail.get().litter : false;
    case 'cloudshadows': return app.cloudShadows ? !!app.cloudShadows.get().visible : false;
    case 'lights': return !!app.getInteriorLights();
    case 'sunpath': return !!(app.sun && app.sun.pathVisible && app.sun.pathVisible());
    case 'loops': return has('svc.floorLoopsVisible') ? !!app.svc.floorLoopsVisible() : false;
    case 'moonpath': return !!(app.moon && app.moon.isPathVisible && app.moon.isPathVisible());
    case 'sunyear': return !!(app.sun && app.sun.yearVisible && app.sun.yearVisible());
    case 'tap': { const x = has('svc.tapList') && app.svc.tapList().find(q => q.id === id); return !!(x && x.open); }
    case 'flow': return has('svc.isFlowAnimation') ? !!app.svc.isFlowAnimation() : false;
    case 'backdrop': return has('viewport.getBackdrop') ? !!app.viewport.getBackdrop() : false;
    default: return false;
  }
}
const readSeg = name => ({
  rooms: () => (has('rooms.getStyle') ? app.rooms.getStyle() : 'outline'), highlight: () => (app.outline ? app.outline.get().mode : 'outline'), colour: () => app.getColourMode(), layout, quality: () => app.getQuality(),
}[name] || (() => ''))();

// ---------------------------------------------------------------- changing it (what the command does)
export async function applySetting(spec) {
  spec = String(spec); const eq = spec.lastIndexOf('='); if (eq < 0) throw new Error('display.set takes key=value, for example quality=low.');
  const key = spec.slice(0, eq), val = spec.slice(eq + 1), on = val === 'on';
  const i = key.indexOf(':'), k = i < 0 ? key : key.slice(0, i), id = i < 0 ? '' : key.slice(i + 1);
  switch (k) {
    case 'class': app.setClassVisible(id, on); break;
    case 'classes': app.setAllClasses(val === 'all'); break;
    case 'storey': app.setStoreyVisible(+id, on); break;
    case 'roof': app.setVisibility({ roof: on }); break;
    case 'names': app.setVisibility({ roomNames: on }); break;
    case 'rooms': if (!has('rooms.setStyle')) throw new Error(NA()); app.rooms.setStyle(val); break;
    case 'layer': if (!app.svc) throw new Error(t('needs the services layer')); app.svc.setLayer(id, on); break;
    case 'services': if (!app.svc) throw new Error(t('needs the services layer')); app.svc.layers.forEach(l => l.setVisible(val === 'all')); break;
    case 'xray': if (!app.svc) throw new Error(t('needs the services layer')); app.svc.setXray(on); break;
    case 'minimap': if (!app.minimap) throw new Error(NA()); app.minimap.show(on); break;
    case 'tools': if (!app.tools) { if (!app.loadWalk) throw new Error(NA()); await app.loadWalk(); } if (!app.tools) throw new Error(NA()); app.tools.setEnabled(on); break;
    case 'scenery': (await app.loadScenery()).set({ on }); break;
    case 'facade': if (!app.facade) throw new Error(NA()); app.facade.set({ visible: on }); break;
    case 'landscape': if (!app.landscape) throw new Error(NA()); app.landscape.set({ visible: on }); break;
    case 'branches': case 'leaves': { if (!app.treeDetail) { await app.loadScenery(); if (!app.treeDetail) throw new Error(NA()); } app.treeDetail.set(k === 'branches' ? { branches: on } : { litter: on }); break; }
    case 'cloudshadows': if (!app.cloudShadows) { await app.loadScenery(); if (!app.cloudShadows) throw new Error(NA()); } app.cloudShadows.set({ visible: on }); break;
    case 'wx': if (!app.weather) throw new Error(t('needs the weather layer')); if (!['light', 'clouds', 'rain', 'wind'].includes(id)) throw new Error('Unknown weather effect "' + id + '" (light, clouds, rain, wind).'); app.weather.setFx({ [id]: on }); break;
    case 'lights': app.setInteriorLights(on); break;
    case 'marksight': if (!app.marks) throw new Error(NA()); app.marks.set({ sightOnly: on }); break;
    case 'sunpath': app.sun.setPathVisible(on); break;
    case 'colour': app.setColourMode(val); break;
    case 'loops': if (!has('svc.setFloorLoops')) throw new Error(NA()); app.svc.setFloorLoops(on); break;
    case 'moonpath': if (!(app.moon && app.moon.setPathVisible)) throw new Error(NA()); app.moon.setPathVisible(on); break;
    case 'sunyear': if (!(app.sun && app.sun.setYearVisible)) throw new Error(NA()); app.sun.setYearVisible(on); break;
    case 'tap': if (!has('svc.setTap')) throw new Error(NA()); app.svc.setTap(id, on); break;
    case 'flow': if (!has('svc.setFlowAnimation')) throw new Error(NA()); app.svc.setFlowAnimation(on); break;
    case 'backdrop': if (!has('viewport.setBackdrop')) throw new Error(NA()); app.viewport.setBackdrop(on); break;
    case 'layout': if (!has('viewport.setLayout')) throw new Error(NA()); app.viewport.setLayout(val); break;
    case 'quality': app.setQuality(val); break;
    case 'highlight': if (!app.outline) throw new Error(NA()); app.outline.set({ mode: val }); break;
    default: throw new Error('Unknown display setting "' + key + '".');
  }
  schedule();
  return read(key) ?? true;
}

// ---------------------------------------------------------------- Redraw and Defaults
// Redraw the 3D view: the image is rebuilt without reloading the page and nothing the user chose changes (camera, selection, what is shown).
//   - a lost WebGL context is asked to come back (WEBGL_lose_context.restoreContext)
//   - the quality level is applied again: pixel ratio, render size, shadow map and shader flags
//   - the shadow map is marked for a new render, the viewport panes and the camera are measured again
//   - every painted element is restyled (app.restyle), the scenery state is applied again, then one frame is drawn now (renderNow)
export async function redraw() {
  const did = [];
  try { const gl = app.renderer && app.renderer.getContext && app.renderer.getContext(); if (gl && gl.isContextLost && gl.isContextLost()) { const x = gl.getExtension('WEBGL_lose_context'); if (x) { x.restoreContext(); did.push('context'); } } } catch { /* no context to restore */ }
  if (app.setQuality && app.getQuality) { app.setQuality(app.getQuality()); did.push('quality'); }
  if (app.renderer && app.renderer.shadowMap) { app.renderer.shadowMap.needsUpdate = true; did.push('shadows'); }
  if (has('viewport.resize')) { try { app.viewport.resize(); did.push('panes'); } catch { /* the other module */ } }
  if (app.camera && app.camera.updateProjectionMatrix) app.camera.updateProjectionMatrix();
  if (app.restyle) { try { app.restyle(); did.push('styles'); } catch { /* ignore */ } }
  if (app.scenery && app.scenery.set) { try { app.scenery.set({}); did.push('scenery'); } catch { /* ignore */ } }
  if (app.renderNow) { try { app.renderNow(); } catch { app.requestRender && app.requestRender(); } } else app.requestRender && app.requestRender();
  app.notify(t('The 3D view was redrawn.'));
  return { did };
}
function snapshot() {
  return {
    vis: vis(), rooms: has('rooms.getStyle') ? app.rooms.getStyle() : null, colour: app.getColourMode(), highlight: readSeg('highlight'), scenery: read('scenery'), lights: app.getInteriorLights(), sunpath: read('sunpath'),
    layers: app.svc ? Object.fromEntries(app.svc.layerState().map(l => [l.id, l.visible])) : null, xray: app.svc ? app.svc.isXray() : false, iso: app.svc ? app.svc.isolated : null,
    flow: has('svc.isFlowAnimation') ? app.svc.isFlowAnimation() : null, backdrop: has('viewport.getBackdrop') ? app.viewport.getBackdrop() : null, layout: layout(), quality: app.getQuality(),
    loops: has('svc.floorLoopsVisible') ? app.svc.floorLoopsVisible() : null, moonpath: read('moonpath'), sunyear: read('sunyear'), marksight: read('marksight'), taps: has('svc.tapList') ? app.svc.tapList().filter(x => x.open).map(x => x.id) : null,
  };
}
async function restore(s) {
  if (app.svc) { app.svc.isolate(s.iso); app.svc.setXray(s.xray); if (s.layers) for (const [id, v] of Object.entries(s.layers)) { try { app.svc.setLayer(id, v); } catch { /* gone */ } } }
  app.setVisibility({ classes: s.vis.classes, storeys: s.vis.storeys, roof: s.vis.roof, roomNames: s.vis.roomNames });
  if (s.rooms && has('rooms.setStyle')) app.rooms.setStyle(s.rooms);
  app.setColourMode(s.colour); if (s.highlight && app.outline) app.outline.set({ mode: s.highlight });
  const sc = await app.loadScenery(); sc.set({ on: s.scenery });
  app.setInteriorLights(!!s.lights); app.sun.setPathVisible(!!s.sunpath);
  if (app.moon && app.moon.setPathVisible) app.moon.setPathVisible(!!s.moonpath);
  if (app.sun.setYearVisible) app.sun.setYearVisible(!!s.sunyear);
  if (app.marks) app.marks.set({ sightOnly: !!s.marksight });
  if (s.loops != null && has('svc.setFloorLoops')) app.svc.setFloorLoops(!!s.loops);
  if (s.taps && has('svc.setTap')) for (const x of app.svc.tapList()) { const w = s.taps.includes(x.id); if (x.open !== w) app.svc.setTap(x.id, w); }
  if (s.flow != null && has('svc.setFlowAnimation')) app.svc.setFlowAnimation(!!s.flow);
  if (s.backdrop != null && has('viewport.setBackdrop')) app.viewport.setBackdrop(!!s.backdrop);
  if (has('viewport.setLayout') && layout() !== s.layout) app.viewport.setLayout(s.layout);
  if (app.getQuality() !== s.quality) app.setQuality(s.quality);
  schedule();
}
function capture() {
  if (!app.getVisibility) return;
  D = D || {};
  if (!D.vis) { D.vis = vis(); D.quality = app.getQuality(); D.flow = has('svc.isFlowAnimation') ? app.svc.isFlowAnimation() : null; D.backdrop = has('viewport.getBackdrop') ? app.viewport.getBackdrop() : null; }
  if (app.svc && !D.layers) D.layers = app.svc.layerState().map(l => [l.id, l.visible]);   // as the page starts: isolate switches the others on
}
// Defaults: every switch of this panel goes back to how the page starts. The camera, the selection, the date and time, sections, the ground and
// the states of doors and devices are not touched (those are the Reset menu's scopes); undo puts the panel's settings back.
export async function defaults() {
  capture(); const before = snapshot(); const did = [];
  if (app.svc) { app.svc.isolate(null); app.svc.setXray(false); const L = D.layers ? new Map(D.layers) : null; app.svc.layers.forEach((l, id) => l.setVisible(L ? !!L.get(id) : id !== 'structure')); if (has('svc.setFloorLoops')) app.svc.setFloorLoops(false); if (has('svc.setTap')) for (const x of app.svc.tapList()) if (x.open) app.svc.setTap(x.id, false); did.push('services'); }
  app.setVisibility({ classes: D.vis.classes, storeys: D.vis.storeys, roof: D.vis.roof, roomNames: D.vis.roomNames }); did.push('building');
  if (has('rooms.setStyle')) app.rooms.setStyle('outline');
  app.setColourMode('realistic'); if (app.outline) app.outline.set({ mode: 'outline' });
  (await app.loadScenery()).set({ on: true }); if (app.landscape) app.landscape.set({ visible: true });
  if (app.cloudShadows) app.cloudShadows.set({ visible: true });
  if (app.resetLights) app.resetLights();   // the lights follow the sun again
  app.sun.setPathVisible(true); if (app.moon && app.moon.setPathVisible) app.moon.setPathVisible(true);   // both arcs are on as the page starts
  if (app.sun.setYearVisible) app.sun.setYearVisible(false);
  if (app.weather) app.weather.setFx({ light: true, clouds: true, rain: true, wind: true });   // the weather look on
  if (D.flow != null && has('svc.setFlowAnimation')) app.svc.setFlowAnimation(!!D.flow);
  if (D.backdrop != null && has('viewport.setBackdrop')) app.viewport.setBackdrop(!!D.backdrop);
  if (has('viewport.setLayout') && layout() !== 'single') app.viewport.setLayout('single');
  if (app.getQuality() !== D.quality) app.setQuality(D.quality);
  lastBefore = before; schedule();
  app.notify(t('Display settings are back to their defaults.'), { ms: 8000, action: { label: t('Undo'), run: () => undoDefaults() } });
  return { did };
}
export async function undoDefaults() { if (!lastBefore) return false; const s = lastBefore; lastBefore = null; await restore(s); app.log && app.log('info', 'user', t('Display settings restored')); app.notify(t('Undone')); return true; }

// ---------------------------------------------------------------- drawing
const opt = (key, label, { swatch, meta, disabled, why } = {}) => `<label class="opt"${disabled ? ` aria-disabled="true" title="${esc(why || NA())}"` : ''}><input type="checkbox" data-d="${esc(key)}"${disabled ? ' disabled' : ''}>${swatch ? `<span class="swatch" style="background:${esc(swatch)}"></span>` : ''}<span>${esc(label)}</span>${meta != null ? `<span class="m">${esc(meta)}</span>` : ''}</label>`;
const seg = (name, label, items, disabled) => `<div class="grp">${esc(label)}</div><div class="seg full" role="group" data-seg="${name}" aria-label="${esc(label)}">${items.map(([v, l]) => `<button class="segb" type="button" data-v="${v}" aria-pressed="false"${disabled ? ` aria-disabled="true" title="${esc(NA())}"` : ''}>${esc(l)}</button>`).join('')}</div>`;
const sec = (id, title, body) => `<details class="sec" data-sec="${id}"${openSecs[id] ? ' open' : ''}><summary>${esc(title)}</summary><div class="sec-b">${body}</div></details>`;

function build() {
  const box = $('displayBody'); if (!box) return;
  const g = app.graph;
  const classes = CLASS_ORDER.filter(c => app.classCountOf(c) > 0).map(c => opt('class:' + c, pretty(c), { swatch: colOf(c), meta: String(app.classCountOf(c)) })).join('');
  const storeys = g.storeys.map((s, i) => opt('storey:' + i, storeyName(i, s.l))).join('');
  const rooms = has('rooms.setStyle');
  const building = `<div class="grp">${esc(t('Element classes'))}</div>${classes}
    <div class="bar" style="margin-top:4px"><button class="btn sm" type="button" data-act="classes-all">${esc(t('Show all'))}</button><button class="btn sm" type="button" data-act="classes-none">${esc(t('Hide all'))}</button></div>
    <div class="grp">${esc(t('Storeys'))}</div>${storeys}
    <div class="grp"> </div>${opt('roof', t('Roof'))}${opt('names', t('Room names'))}${opt('facade', t('Façade details'), { disabled: !app.facade })}
    <div class="row"><span>${esc(t('Highlight'))}</span><select class="sel" data-sel="highlight" aria-label="${esc(t('Highlight'))}"${app.outline ? '' : ` disabled title="${esc(NA())}"`}>${HIGHLIGHTS().map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></div>
    <div class="row"><span>${esc(t('Room outlines'))}</span><select class="sel" data-sel="rooms" aria-label="${esc(t('Room outlines'))}"${rooms ? '' : ` disabled title="${esc(NA())}"`}>${ROOM_STYLES().map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select></div>`;
  let services;
  if (app.svc) {
    services = `${app.svc.sysList.map(s => opt('layer:' + s.id, dn('systems', s.id, s.label), { swatch: s.color, meta: String(app.svc.counts(s.id)) })).join('')}
      <div class="bar" style="margin-top:4px"><button class="btn sm" type="button" data-act="services-all">${esc(t('Show all'))}</button><button class="btn sm" type="button" data-act="services-none">${esc(t('Hide all'))}</button></div>
      ${opt('xray', t('X-ray: see through walls, floors and roof'))}${opt('marksight', t('Problem marks only in sight'), { disabled: !app.marks, why: t('The X over a device without supply, the pause sign and the warning over what lost its support are drawn only where the thing itself can be seen: a mark behind a wall, a floor or the roof is hidden. Off, every mark shows through the walls. With x-ray on they all show.') })}${opt('loops', t('Underfloor heating loops'), { disabled: !has('svc.setFloorLoops') })}`;
    if (has('svc.tapList') && has('svc.setTap')) services += `<div class="grp">${esc(t('Taps'))}</div>${app.svc.tapList().map(x => opt('tap:' + x.id, thingName(x.id, x.label))).join('')}`;
  } else services = `<p class="note">${esc(t('The services layer is not loaded'))}</p>`;
  const light = `${opt('scenery', t('Sky, ground and trees'))}${opt('landscape', t('Distant landscape'), { disabled: !app.landscape })}${opt('cloudshadows', t('Cloud shadows'), { disabled: !app.cloudShadows, why: t('Cloud shadows pass over the house and the ground as the weather\'s cloud cover decides; they move only while the scenery animation is on.') })}${opt('branches', t('Branches in the trees'), { disabled: !app.treeDetail, why: t('Real branches inside the crowns of the trees and shrubs that lose their leaves: they show as the leaves thin out and cast their own shadows. Off at quality low.') })}${opt('leaves', t('Fallen leaves'), { disabled: !app.treeDetail, why: t('The leaves of the trees that lose them lie under them and downwind, on the lawn and on the snow, and decay over the winter. Leaves in the air only while the scenery animation runs. Off at quality low.') })}${opt('lights', t('Interior lights'))}${opt('sunpath', t('Sun path'))}${opt('sunyear', t('Sun paths of the year'), { disabled: !(app.sun && app.sun.setYearVisible) })}${opt('moonpath', t('Moon path'), { disabled: !(app.moon && app.moon.setPathVisible) })}${seg('colour', t('Colours'), COLOURS())}`;
  const flowOk = has('svc.setFlowAnimation') && has('svc.isFlowAnimation');
  const motion = opt('flow', t('Flow animation'), { disabled: !flowOk, why: app.svc ? NA() : t('needs the services layer') });
  const layOk = has('viewport.setLayout'), bdOk = has('viewport.setBackdrop') && has('viewport.getBackdrop');
  const views = `${seg('layout', t('Layout'), LAYOUTS(), !layOk)}${opt('backdrop', t('Blurred surroundings behind the four views'), { disabled: !bdOk })}${opt('minimap', t('Minimap'))}${opt('tools', t('Hotbar and handheld tools'))}`;
  box.innerHTML = `<div class="disp"><p class="note" style="padding:var(--sp-3) var(--sp-3) 0">${esc(t('What the 3D view shows. Each switch is the same as its menu item or key, and follows them.'))}</p>
    ${sec('building', t('Building'), building)}${sec('services', t('Services'), services)}${sec('light', t('Surroundings and light'), light)}${app.weather ? sec('weather', t('Weather effects'), opt('wx:light', t('Sky and light')) + opt('wx:clouds', t('Clouds')) + opt('wx:rain', t('Rain and snow')) + opt('wx:wind', t('Wind in the trees')) + `<p class="note">${esc(t('Rain, snow and gusts move only while the scenery animation is on, at quality medium or high.'))}</p>`) : ''}${app.land && app.land.ui ? sec('land', t('Land'), app.land.ui.html()) : ''}${sec('motion', t('Motion'), motion)}${sec('views', t('Views'), views)}${sec('quality', t('Quality'), seg('quality', t('Quality'), QUALITY()))}
    <div class="acts"><button class="btn" type="button" data-act="redraw" title="${esc(t('Draws the image again: render size, shadows and every surface. Nothing you chose changes.'))}">${esc(t('Redraw the 3D view'))}</button><button class="btn" type="button" data-act="defaults" title="${esc(t('Puts every setting of this panel back to how the page starts.'))}">${esc(t('Defaults'))}</button></div></div>`;
  built = signature();
}
const signature = () => [!!(app.land && app.land.ui), !!app.facade, !!app.landscape, !!app.cloudShadows, !!app.weather, !!app.svc, app.graph.storeys.length, has('svc.setFlowAnimation'), has('svc.setFloorLoops'), has('svc.tapList'), !!app.moon, has('viewport.setBackdrop'), has('viewport.setLayout'), has('rooms.setStyle')].join();

function sync() {
  pending = false; const box = $('displayBody'); if (!box || !built) return;
  syncing = true;
  box.querySelectorAll('input[data-d]').forEach(i => { const v = read(i.dataset.d); if (i.checked !== v) i.checked = v; });
  box.querySelectorAll('[data-seg]').forEach(g => { const cur = readSeg(g.dataset.seg); g.querySelectorAll('.segb').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === cur))); });
  box.querySelectorAll('select[data-sel]').forEach(s => { const cur = readSeg(s.dataset.sel); if (s.value !== cur) s.value = cur; });
  if (app.land && app.land.ui) app.land.ui.sync(box);   // the Land section (land-ui.js) keeps its own switches, slider and lines
  syncing = false;
}
const shown = () => { const p = $('pane-display'); return !!p && !p.hidden && !$('side').hidden; };
function schedule() { if (pending || !shown()) return; pending = true; Promise.resolve().then(() => { if (pending) { if (signature() !== built) build(); sync(); } }); }   // one pass per burst of events; no timer, no frame

function onOpen() { capture(); if (signature() !== built) build(); sync(); }

// ---------------------------------------------------------------- commands (actions.js adds these to the table)
const run = (id, spec) => app.commands.run(id, spec);
export function displayCommands() {
  const grp = 'Display', set = spec => () => applySetting(spec);
  const flip = key => () => applySetting(key + '=' + (read(key) ? 'off' : 'on'));
  const cmds = [
    { id: 'display.set', title: 'Change one display setting', group: grp, run: arg => (arg ? applySetting(arg) : app.shell.openSide('display')) },
    { id: 'display.roof', title: 'Toggle the roof', group: grp, run: flip('roof') },
    { id: 'display.scenery', title: 'Toggle sky, ground and trees', group: grp, run: flip('scenery') },
    { id: 'display.lights', title: 'Toggle the interior lights', group: grp, run: flip('lights') },
    { id: 'display.flow', title: 'Toggle the flow animation', group: grp, enabled: () => (has('svc.setFlowAnimation') ? false : (app.svc ? t('not available yet') : t('needs the services layer'))), run: flip('flow') },
    { id: 'display.backdrop', title: 'Toggle the blurred surroundings behind the four views', group: grp, enabled: () => (has('viewport.setBackdrop') ? false : t('not available yet')), run: flip('backdrop') },
    { id: 'display.classes.show', title: 'Show all element classes', group: grp, run: set('classes=all') },
    { id: 'display.classes.hide', title: 'Hide all element classes', group: grp, run: set('classes=none') },
    { id: 'display.services.show', title: 'Show all systems', group: grp, enabled: () => (app.svc ? false : t('needs the services layer')), run: set('services=all') },
    { id: 'display.services.hide', title: 'Hide all systems', group: grp, enabled: () => (app.svc ? false : t('needs the services layer')), run: set('services=none') },
    ...ROOM_STYLES().map(([v]) => ({ id: 'display.rooms.' + v, title: { outline: 'Room outlines: outline', floor: 'Room outlines: outline and floor', fill: 'Room outlines: filled volume', off: 'Room outlines: hidden' }[v], group: grp, enabled: () => (has('rooms.setStyle') ? false : t('not available yet')), run: set('rooms=' + v) })),
    ...['realistic', 'class'].map(v => ({ id: 'display.colour.' + v, title: v === 'class' ? 'Colours: by class' : 'Colours: realistic', group: grp, run: set('colour=' + v) })),
    ...['low', 'medium', 'high'].map(v => ({ id: 'display.quality.' + v, title: { low: 'Quality: low', medium: 'Quality: medium', high: 'Quality: high' }[v], group: grp, run: set('quality=' + v) })),
    { id: 'display.redraw', title: 'Redraw the 3D view', group: grp, run: () => redraw() },
    { id: 'display.defaults', title: 'Display settings: back to the defaults', group: grp, run: () => defaults() },
    { id: 'display.undo', title: 'Undo the display defaults', group: grp, enabled: () => (lastBefore ? false : t('nothing to undo')), run: () => undoDefaults() },
  ];
  return cmds;
}

// the moon, in one line under the sun's readout in the Sun panel: "Moon: waxing gibbous, up, sets 00:58"
function drawMoon() {
  const el = $('moonRead'), p = $('pane-sun'); if (!el || !app.moon || !app.moon.get || !p || p.hidden) return;
  const m = app.moon.get(), L = app.moon.labels(); const when = m.isUp ? m.setStr : m.riseStr;
  el.textContent = `${L.moon}: ${m.phaseLabel}, ${m.isUp ? t('up') : t('down')}` + (when ? `, ${m.isUp ? L.moonset : L.moonrise} ${when}` : '');
}

// ---------------------------------------------------------------- start
export function initDisplayPanel() {
  const box = $('displayBody'); if (!box) return;
  box.addEventListener('change', e => {
    if (syncing) return;
    const i = e.target.closest('input[data-d]'); if (i) { run('display.set', i.dataset.d + '=' + (i.checked ? 'on' : 'off')).catch(err => { app.notify(String(err.message || err)); sync(); }); return; }
    const s = e.target.closest('select[data-sel]'); if (s) run('display.set', s.dataset.sel + '=' + s.value).catch(err => { app.notify(String(err.message || err)); sync(); });
  });
  box.addEventListener('click', e => {
    const b = e.target.closest('.segb'); if (b) { if (b.getAttribute('aria-disabled') === 'true') return; run('display.set', b.parentElement.dataset.seg + '=' + b.dataset.v).catch(err => { app.notify(String(err.message || err)); sync(); }); return; }
    const a = e.target.closest('[data-act]'); if (!a) return;
    const act = a.dataset.act;
    if (act === 'redraw') run('display.redraw'); else if (act === 'defaults') run('display.defaults');
    else run('display.set', act.replace('-all', '=all').replace('-none', '=none'));
  });
  box.addEventListener('toggle', e => { const d = e.target.closest && e.target.closest('details[data-sec]'); if (d) openSecs[d.dataset.sec] = d.open; }, true);
  app.shell.onSide('display', onOpen);
  app.shell.onSide('sun', drawMoon); for (const ev of ['time', 'site', 'ready']) app.on(ev, drawMoon);
  // the events that change what is shown, from any source: one pass per burst (a microtask, no timer, no frame)
  for (const ev of ['visibility', 'layer', 'xray', 'isolate', 'quality', 'colourmode', 'lights', 'backdrop', 'mode', 'roomstyle', 'highlight', 'sunpath', 'scenery', 'layout', 'marks', 'viewport', 'flow', 'flowanimation', 'floorloops', 'moonpath', 'sunyear', 'svclive', 'reset', 'ready', 'weather', 'minimap', 'landscape', 'land', 'treedetail']) app.on(ev, schedule);
  capture(); app.on('ready', capture);
}
