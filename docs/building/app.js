// The shared app object. Every module attaches what it owns to it; the next
// pass (systems.js) uses nothing else. See README.md for the full list.
const listeners = new Map();

export const app = {
  version: 1,
  // filled by scene.js
  scene: null, camera: null, renderer: null, controls: null, house: null,
  // filled by main.js
  graph: null,                 // the fzk-viewer.json index
  nodeByGuid: new Map(),       // IFC GUID -> index node {n,l,c,k,st,bd,adj,...,i}
  meshByGuid: new Map(),       // IFC GUID -> Object3D (a Mesh, or a Group for doors/windows)
  roomByGuid: new Map(),       // IFC GUID -> {guid,label,storey,box,center,floorZ,node}
  systems: null,               // parsed docs/building-systems.json, or null
  mode: 'orbit',               // 'orbit' | 'walk'
  ready: false,
  // the ground under (x, y): the land layer's terrain when it is loaded, else the level the page always drew its ground at (-0.03). Page-drawn things that stand on the ground use this, not a constant.
  groundZ(x, y) { return app.land && app.land.h ? app.land.h(x, y) : -0.03; },
  // the platforms the first-person walker can stand on (step-walk.js reads them; surfaceZ(x, y) = the highest under the walker, the terrain being the lowest): add({ id, box: [x0, y0, x1, y1] | polygon: [[x, y], ...], z, carve?, solid? })
  // (the same id replaces); set(group, list) replaces a whole group at once (a module that rebuilds its things); remove(id). carve: replaces the terrain there (a floor under it); solid: a wall.
  // the states a model sets by its own rule now (the pool's cover while it is on auto, the weather station's reading flags): not set from outside. A module registers a test
  // with modelStates.push(id => boolean); isModelState(id) asks them (the session graph's "states set from outside" leaves these out)
  modelStates: [],
  isModelState(id) { return app.modelStates.some(f => { try { return !!f(id); } catch { return false; } }); },
  walkSurfaces: {
    list: [], rev: 0,
    add(s) { const w = app.walkSurfaces, i = w.list.findIndex(q => q.id === s.id); if (i >= 0) w.list[i] = s; else w.list.push(s); w.rev++; return s; },
    set(group, items) { const w = app.walkSurfaces; w.list = w.list.filter(q => q.group !== group).concat((items || []).map(s => ({ ...s, group }))); w.rev++; },
    remove(id) { const w = app.walkSurfaces; w.list = w.list.filter(q => q.id !== id); w.rev++; },
  },

  // Reset hooks (reset.js runs them): a module that owns state a user can change registers what puts it back as on a fresh load.
  //   app.registerReset(scope, fn, label, get?)   scope 'view' | 'states' | 'time' | 'simulation'; fn(changed) puts the state back and returns true (or pushes its
  //   own words into the array) when something was different; get() returns the state as JSON-able data so tests can compare a fresh page with a reset one.
  resetHooks: [],
  registerReset(scope, fn, label, get) {
    const h = { scope, fn, label, get }; app.resetHooks.push(h);
    return () => { const i = app.resetHooks.indexOf(h); if (i >= 0) app.resetHooks.splice(i, 1); };
  },
  // what every hook with a get() reports, for comparing a fresh page with a reset one
  resetSnapshot() { const o = {}; for (const h of app.resetHooks) if (h.get) { try { o[h.label] = h.get(); } catch (e) { o[h.label] = 'error: ' + e.message; } } return o; },

  // on(ev, fn, { first: true }): the handler runs before the others of that event (a model that must see a person's change before anything reacts to it and gives the answer back)
  on(ev, fn, o) {
    if (!listeners.has(ev)) listeners.set(ev, new Set());
    if (o && o.first) listeners.set(ev, new Set([fn, ...listeners.get(ev)])); else listeners.get(ev).add(fn);
    return () => app.off(ev, fn);
  },
  off(ev, fn) { const s = listeners.get(ev); if (s) s.delete(fn); },
  emit(ev, payload) {
    const s = listeners.get(ev);
    if (!s) return;
    for (const fn of [...s]) {
      try { fn(payload); } catch (e) { console.error('[building] handler for "' + ev + '" failed', e); }
    }
  },
};

window.reteBuilding = app;   // for scripts, tests and the next pass
