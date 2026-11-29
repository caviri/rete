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

  on(ev, fn) {
    if (!listeners.has(ev)) listeners.set(ev, new Set());
    listeners.get(ev).add(fn);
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
