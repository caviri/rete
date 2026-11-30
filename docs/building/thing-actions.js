// Extra verbs of a thing (the television's remote, the gas hob's burners, the extract hood's stages, the rain barrel's watering can ...): a module registers a provider with
// registerActions(fn) where fn(thingId) returns [{ id, label, run }] ([] for a thing it does not know). The context menu (contextmenu.js) and the inspector (inspector.js) list
// actionsFor(id) next to the state verbs; the terminal and WebMCP can call the same list. Labels are in the page language already.
import { app } from './app.js';

const providers = [];
export function registerActions(fn) { providers.push(fn); return () => { const i = providers.indexOf(fn); if (i >= 0) providers.splice(i, 1); }; }
export function actionsFor(id) {
  const out = [];
  for (const fn of providers) { try { const r = fn(id); if (r && r.length) out.push(...r); } catch (e) { console.warn('[building] thing actions', e); } }
  return out;
}
app.thingActions = actionsFor; app.registerThingActions = registerActions;

// Which of a thing's states the context menu and the inspector offer as plain state verbs (app.setState): a module that knows a state cannot be
// reached that way now (the roof window's drive cannot move to or from a hand-only position, or has no power) registers fn(id, values, current)
// returning the values to offer, or null for a thing it does not know; it then offers the other states as its own actions (by hand ...).
const stateMenus = [];
export function registerStateMenu(fn) { stateMenus.push(fn); return () => { const i = stateMenus.indexOf(fn); if (i >= 0) stateMenus.splice(i, 1); }; }
export function stateMenuFor(id, values, cur) {
  for (const fn of stateMenus) { try { const r = fn(id, values, cur); if (Array.isArray(r)) return r; } catch (e) { console.warn('[building] state menu', e); } }
  return values;
}
