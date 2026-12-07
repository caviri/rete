// The command registry and the keyboard shortcuts. One table: menus, the command palette, the About dialog
// and the key handler all read the same entries.
//   defineCommands([{ id, title, group, keys?, run(arg), enabled?() -> a reason string (disabled) | false, true or nothing (can run), checked?() }])
//   keys: 'Mod+K' (Ctrl on Windows and Linux, Cmd on macOS), 'Shift+F', 'I', or a sequence 'G C' (press G, then C).
import { app } from './app.js';
import { t, lang } from './i18n.js';

const cmds = new Map();
export const THEN = ' ' + t('then') + ' ';   // "G then C"
let pending = null, pendingT = 0;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');

// Titles and groups are written in English in the table (actions.js) and translated here, once: the entry keeps the English
// text as titleEn / groupEn (the WebMCP tools and the command list for agents stay English). The translations are in i18n/shell.js.
export function defineCommands(list) { for (const c of list) { c.titleEn = c.title; c.groupEn = c.group; c.title = t(c.title); c.group = t(c.group); cmds.set(c.id, c); } }
export const getCommand = id => cmds.get(id);
export const listCommands = () => [...cmds.values()];
export function disabledReason(c) {
  if (!c.enabled) return null;
  let r; try { r = c.enabled(); } catch { r = t('not available'); }
  return typeof r === 'string' && r ? r : null;   // a reason string disables the command; true, false or nothing means it can run
}
export async function runCommand(id, arg) {
  const c = cmds.get(id); if (!c) throw new Error('No command "' + id + '".');
  const why = disabledReason(c); if (why) { app.notify && app.notify(t('{title}: {reason}', { title: c.title, reason: why })); return false; }
  if (app.log) app.log('info', 'user', c.title, { command: id, arg: arg === undefined ? undefined : String(arg).slice(0, 80) });
  try { const r = await c.run(arg); app.emit('command', { id }); return r === undefined ? true : r; }
  catch (e) { if (app.log) app.log('error', 'user', t('{title} failed: {error}', { title: c.title, error: e.message || e }), { command: id }); throw e; }
}

// ---- key labels and matching ----
export function keyLabel(spec, en = false) {
  if (!spec) return '';
  // the caps of a Spanish or German keyboard are not the English words: Strg, Umschalt, Eingabe / Mayús, Intro
  const cap = lang === 'de' ? { Mod: 'Strg', Shift: 'Umschalt', Enter: 'Eingabe', Backspace: 'Rücktaste', Delete: 'Entf' } : lang === 'es' ? { Shift: 'Mayús', Enter: 'Intro', Backspace: 'Retroceso', Delete: 'Supr' } : {};
  return spec.split(' ').map(k => k.split('+').map(p => p === 'Mod' ? (isMac ? '⌘' : cap.Mod || 'Ctrl') : p === 'Shift' && isMac ? '⇧' : cap[p] || p).join(isMac ? '' : '+')).join(en ? ' then ' : THEN);
}
function matches(e, spec) {
  const parts = spec.split('+'), key = parts.pop();
  const mod = parts.includes('Mod'), shift = parts.includes('Shift'), alt = parts.includes('Alt');
  const hasMod = isMac ? e.metaKey : e.ctrlKey;
  if (mod !== hasMod) return false;
  if (alt !== e.altKey) return false;
  if (!mod && (e.ctrlKey || e.metaKey)) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const want = key.length === 1 ? key.toLowerCase() : key;
  if (k !== want) return false;
  if (key.length === 1 && /[a-z]/i.test(key) || key.length > 1) { if (shift !== e.shiftKey) return false; }
  return true;
}
const typing = t => t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);

export function bindShortcuts() {
  addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing) return;
    const inField = typing(e.target), walking = app.mode === 'walk' || app.mode === 'fly';
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    // "/" opens the search and commands box, as Ctrl+K does. On layouts where "/" needs Shift (Spanish, German) it still counts.
    if (!pending && !inField && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === '/' && cmds.has('palette')) { e.preventDefault(); if (document.pointerLockElement) { app.relockHint = true; try { document.exitPointerLock(); } catch { /* ignore */ } } runCommand('palette'); return; }
    // a second key of a sequence
    if (pending) {
      const first = pending; pending = null; clearTimeout(pendingT); app.notify && app.notify('');
      if (plain && !inField && e.key.length === 1) {
        for (const c of cmds.values()) if (c.keys && c.keys === first + ' ' + e.key.toUpperCase() ) { e.preventDefault(); runCommand(c.id); return; }
      }
      return;
    }
    for (const c of cmds.values()) {
      if (!c.keys) continue;
      const seq = c.keys.split(' ');
      const spec = seq[0];
      const modded = /Mod|Alt/.test(spec);
      if (!modded && (inField || (walking && !c.inWalk))) continue;   // single keys are not shortcuts while typing or walking
      if (!matches(e, spec)) continue;
      if (seq.length > 1) { e.preventDefault(); pending = spec; app.notify && app.notify(spec + ' …  (' + seq.slice(1).join(' ') + ')', { ms: 1200 }); pendingT = setTimeout(() => { pending = null; }, 1200); return; }
      if (c.global === false && inField) continue;
      e.preventDefault(); runCommand(c.id); return;
    }
  });
}
// the table the About dialog prints (localised: true) and the get_about tool returns (English, the default)
export function shortcutTable(localised = false) {
  return listCommands().filter(c => c.keys || c.keyNote).map(c => ({ id: c.id, title: localised ? c.title : c.titleEn, keys: c.keys ? keyLabel(c.keys, !localised) : c.keyNote, group: localised ? c.group : c.groupEn }));
}
