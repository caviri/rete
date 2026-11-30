// Menus and the command palette. Roles: menubar > menuitem (opens a menu); menu > menuitem, menuitemcheckbox,
// menuitemradio. Keys: arrows, Home, End, Enter, Space, Esc, Tab, type-ahead; Left and Right move between menus.
//
// An item is one of
//   { label, run(), keys?, meta?, disabled?: () => reason | false, keepOpen? }              a command
//   { label, check: () => bool, run(), keepOpen? }                                           a checkbox item
//   { label, radio: () => bool, run(), keepOpen? }                                           a radio item
//   { heading: 'Text' }   { sep: true }
// Menu specs are functions, so counts and checks are read when the menu opens.
import { app } from './app.js';
import { keyLabel } from './commands.js';
import { t } from './i18n.js';
import { icon } from './icons.js';

let openMenu = null;   // {el, opener, items, bar}

const el = (tag, cls, attrs) => { const e = document.createElement(tag); if (cls) e.className = cls; if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };

export function closeMenu(restore = true) {
  if (!openMenu) return;
  const { el: m, opener } = openMenu; openMenu = null;
  m.remove();
  if (opener) { opener.setAttribute('aria-expanded', 'false'); if (restore) opener.focus({ preventScroll: true }); }
  removeEventListener('pointerdown', outside, true);
}
const outside = e => { if (openMenu && !openMenu.el.contains(e.target) && !(openMenu.opener && openMenu.opener.contains(e.target))) closeMenu(false); };

function buildItem(it, menuEl) {
  if (it.sep) return el('div', 'msep', { role: 'separator' });
  if (it.heading) { const h = el('div', 'mh', { role: 'presentation' }); h.textContent = it.heading; return h; }
  const role = it.check ? 'menuitemcheckbox' : it.radio ? 'menuitemradio' : 'menuitem';
  const b = el('button', 'mi', { role, type: 'button', tabindex: '-1' });
  b.textContent = it.label;
  if (it.meta != null) { const s = el('span', 'm'); s.textContent = it.meta; b.append(s); }
  else if (it.keys) { const s = el('span', 'key'); s.textContent = keyLabel(it.keys); b.append(s); }
  const sync = () => {
    if (it.check) b.setAttribute('aria-checked', String(!!it.check()));
    if (it.radio) b.setAttribute('aria-checked', String(!!it.radio()));
    const why = it.disabled ? it.disabled() : false;
    if (why) { b.setAttribute('aria-disabled', 'true'); b.title = typeof why === 'string' ? why : t('not available'); } else { b.removeAttribute('aria-disabled'); b.removeAttribute('title'); }
  };
  sync(); b._sync = sync; b._it = it;
  return b;
}

// show a menu for `items` anchored below (or beside) `anchor`
export function showMenu(anchor, items, { label = t('Menu'), bar = null, side = false } = {}) {
  closeMenu(false);
  const m = el('div', 'menu', { role: 'menu', 'aria-label': label });
  for (const it of items) m.append(buildItem(it, m));
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  m.style.left = '0px'; m.style.top = '0px';
  const w = m.offsetWidth, h = m.offsetHeight;
  let x = side ? r.right + 4 : r.left, y = side ? r.top : r.bottom + 2;
  x = Math.max(4, Math.min(x, innerWidth - w - 4)); if (y + h > innerHeight - 4) y = Math.max(4, Math.min(r.top - h - 2, innerHeight - h - 4)); if (y + h > innerHeight - 4) y = 4;
  m.style.left = x + 'px'; m.style.top = y + 'px';
  anchor.setAttribute('aria-expanded', 'true');
  openMenu = { el: m, opener: anchor, items, bar };
  addEventListener('pointerdown', outside, true);
  const live = () => [...m.querySelectorAll('.mi')];
  const focusAt = i => { const l = live(); if (!l.length) return; const k = (i + l.length) % l.length; l[k].focus({ preventScroll: false }); };
  const activate = b => {
    const it = b._it; if (!it || b.getAttribute('aria-disabled') === 'true') return;
    const keep = it.keepOpen;
    if (!keep) closeMenu(true);
    const res = it.run && it.run();
    if (keep) { live().forEach(x => x._sync && x._sync()); }
    return res;
  };
  let tbuf = '', tt = 0;
  m.addEventListener('click', e => { const b = e.target.closest('.mi'); if (b) activate(b); });
  m.addEventListener('keydown', e => {
    const l = live(), i = l.indexOf(document.activeElement);
    const k = e.key;
    if (k === 'ArrowDown') { e.preventDefault(); focusAt(i + 1); }
    else if (k === 'ArrowUp') { e.preventDefault(); focusAt(i < 0 ? -1 : i - 1); }
    else if (k === 'Home') { e.preventDefault(); focusAt(0); }
    else if (k === 'End') { e.preventDefault(); focusAt(l.length - 1); }
    else if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (k === 'Tab') { closeMenu(true); }
    else if ((k === 'ArrowRight' || k === 'ArrowLeft') && bar) { e.preventDefault(); const bs = [...bar.querySelectorAll('[data-menu]')], j = bs.indexOf(openMenu.opener); const nb = bs[(j + (k === 'ArrowRight' ? 1 : -1) + bs.length) % bs.length]; nb.focus(); nb.click(); }
    else if ((k === 'Enter' || k === ' ') && i >= 0) { e.preventDefault(); activate(l[i]); }
    else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();   // type-ahead: the key is for the menu, not a shortcut (typing "me" must not start Measure)
      clearTimeout(tt); tbuf += k.toLowerCase(); tt = setTimeout(() => { tbuf = ''; }, 600);
      const start = tbuf.length > 1 ? i : i + 1; const order = [...l.slice(start), ...l.slice(0, start)];
      const hit = order.find(b => b.textContent.toLowerCase().startsWith(tbuf)); if (hit) hit.focus();
    }
  });
  const first = live().find(b => b.getAttribute('aria-disabled') !== 'true') || live()[0];
  if (first) first.focus({ preventScroll: true });
  return m;
}

// ---- the menu bar ----
export function initMenubar(bar, specs, allBtn) {
  const btns = [...bar.querySelectorAll('[data-menu]')];
  btns.forEach((b, i) => { b.tabIndex = i === 0 ? 0 : -1; });
  const open = b => { const f = specs[b.dataset.menu]; if (!f) return; showMenu(b, f(), { label: b.textContent.trim(), bar }); };
  btns.forEach(b => {
    b.addEventListener('click', () => { if (openMenu && openMenu.opener === b) closeMenu(true); else open(b); });
    b.addEventListener('pointerenter', () => { if (openMenu && openMenu.bar === bar && openMenu.opener !== b) open(b); });
    b.addEventListener('focus', () => { btns.forEach(x => { x.tabIndex = x === b ? 0 : -1; }); });
    b.addEventListener('keydown', e => {
      const i = btns.indexOf(b);
      if (e.key === 'ArrowRight') { e.preventDefault(); btns[(i + 1) % btns.length].focus(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length].focus(); }
      else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(b); }
      else if (e.key === 'Home') { e.preventDefault(); btns[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); btns[btns.length - 1].focus(); }
    });
  });
  if (allBtn) allBtn.addEventListener('click', () => {
    if (openMenu && openMenu.opener === allBtn) { closeMenu(true); return; }
    const items = []; btns.forEach(b => { items.push({ heading: b.textContent.trim() }); items.push(...specs[b.dataset.menu]()); });
    showMenu(allBtn, items, { label: t('Menu') });
  });
  return { open };
}

// ---- the search and command box ("spotlight") ----
// One component: a centred modal about a third of the way down, a large input, results in groups (Commands, Rooms, Elements, Devices, Scenarios,
// Queries, Tools, Settings) with an icon, a kind word and the keys at the right; the recent choices first while the input is empty. Matching is
// fuzzy, in the page language and on the English ids. A line that starts with
//   > or ›   runs the rest as a terminal command; the one-line result goes to the status bar, with "open in the terminal"
//   ?        searches the help of the terminal commands
//   =        nothing: this box evaluates nothing
// sources: [(query) => [{kind, label, tag?, keys?, icon?, group?, key?, fill?, score?, run}]]   (kind: the singular word; group: one of PAL_GROUPS)
// opts: { resolve(key) -> run function | null  (re-creates a recent choice) }
export const fold = s => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss');
const foldAlt = s => String(s ?? '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function score1(q, s) {
  if (!q) return 1; if (s === q) return 100; if (s.startsWith(q)) return 80;
  if (/[ \-._:/]/.test(s) && new RegExp('[ \\-._:/]' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(s)) return 60;
  if (s.includes(q)) return 40;
  if (q.length >= 3) {   // the letters in order and close together (a typo, a skipped letter): the whole stretch is at most one letter longer than the query
    for (let i = s.indexOf(q[0]); i >= 0; i = s.indexOf(q[0], i + 1)) { let j = 1, k = i + 1; while (k < s.length && j < q.length) { if (s[k] === q[j]) j++; k++; } if (j === q.length && k - i <= q.length + 1) return 15; if (j < q.length) break; }
  }
  return 0;
}
// 0 = no match, up to 100 = the whole text. Every word of the query must match one of the texts; "ö" and "oe" count the same.
export function fuzzyScore(query, ...texts) {
  const ts = []; for (const x of texts) { if (x == null || x === '') continue; const f = fold(x), a = foldAlt(x), ns = f.replace(/[-_]/g, ''); ts.push(f); if (a !== f) ts.push(a); if (ns !== f) ts.push(ns); }   // x-ray, set_sun: also without the separators
  const qs = [fold(query)]; const qa = foldAlt(query); if (qa !== qs[0]) qs.push(qa);
  const best = (q) => { let b = 0; for (const s of ts) { const v = score1(q, s); if (v > b) b = v; } return b; };
  let whole = 0; for (const q of qs) whole = Math.max(whole, best(q));
  if (whole || !/\s/.test(qs[0].trim())) return whole;
  let min = 100; for (const w of qs[0].split(/\s+/).filter(Boolean)) { let b = 0; for (const q of [w, foldAlt(w)]) b = Math.max(b, best(q)); if (!b) return 0; min = Math.min(min, b); }
  return Math.round(min * 0.8);
}
export const PAL_GROUPS = ['Commands', 'Rooms', 'Elements', 'Devices', 'Scenarios', 'Queries', 'Tools', 'Settings'];
const KIND_GROUP = { Command: 'Commands', Room: 'Rooms', Element: 'Elements', Device: 'Devices', Scenario: 'Scenarios', Query: 'Queries', Tool: 'Tools', Setting: 'Settings' };
const GROUP_ICON = { Commands: 'play', Rooms: 'home', Elements: 'layers', Devices: 'plug', Scenarios: 'bolt', Queries: 'query', Tools: 'terminal', Settings: 'settings', Recent: 'undo', Terminal: 'terminal' };
const RECENT_KEY = 'reteBuilding.palette.recent.v1';
const recentLoad = () => { try { const a = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const recentPush = h => { if (!h.key) return; try { const a = recentLoad().filter(x => x.key !== h.key); a.unshift({ key: h.key, label: h.label, kind: h.kind, group: h.group, tag: h.tag || '', keys: h.keys || '' }); localStorage.setItem(RECENT_KEY, JSON.stringify(a.slice(0, 8))); } catch { /* no storage */ } };
const TERM_ICON = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 5h16v14H4z"/><path d="M7.5 9.5L11 12l-3.5 2.5M12.5 15h4"/></svg>';
const paletteIcon = g => (g === 'Tools' || g === 'Terminal' ? TERM_ICON : icon(GROUP_ICON[g] || 'play'));

let pal = null;
export function closePalette(opts = {}) {
  if (!pal) return; const { root, back, wasLocked, walking } = pal; pal = null; root.remove();
  if (back && back.focus && !opts.keepFocus) back.focus({ preventScroll: true });
  // first person with the mouse captured before: offer to look around again (the box released it)
  if (wasLocked && walking && !document.pointerLockElement && app.notify) {
    // through the mode's own captureMouse, so the lock is taken the same way as with X (mouse-look.js: the raw lock with ?rawmouse)
    app.notify(t('Look around'), { ms: 8000, action: { label: t('Look around'), run: () => { try { const m = app.mode === 'walk' ? app.walk : app.mode === 'fly' ? app.fly : null; if (m && m.captureMouse) { m.captureMouse(); return; } const p = app.renderer.domElement.requestPointerLock && app.renderer.domElement.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch { /* the browser said no */ } } } });
  }
}
export function openPalette(sources, initial = '', opts = {}) {
  if (pal) { closePalette(); return; }
  closeMenu(false);
  const back = document.activeElement;
  const wasLocked = !!document.pointerLockElement || !!app.relockHint; app.relockHint = false;
  const root = el('div', '', { id: 'palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('Command palette') });
  root.innerHTML = '<div class="box"><div class="pal-in">' + icon('search') + '<input type="text" role="combobox" aria-expanded="true" aria-controls="palList" aria-autocomplete="list" placeholder="' + t('Search elements, rooms, devices, commands and queries') + '" autocomplete="off" spellcheck="false"></div><div class="pal-hint" id="palHint"></div><div id="palList" role="listbox" aria-label="' + t('Results') + '"></div><div class="pal-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> ' + t('move') + '</span><span><kbd>Enter</kbd> ' + t('run') + '</span><span><kbd>Tab</kbd> ' + t('complete') + '</span><span><kbd>Esc</kbd> ' + t('close') + '</span></div></div>';
  document.body.append(root);
  const inp = root.querySelector('input'), list = root.querySelector('#palList'), hint = root.querySelector('#palHint');
  pal = { root, back, wasLocked, walking: app.mode === 'walk' || app.mode === 'fly' };
  const HINT = t('Type a command, a name, or › for the terminal');
  hint.textContent = HINT;
  let hits = [], sel = 0, mode = 'search';
  const paint = () => {
    list.innerHTML = ''; let last = null, n = 0;
    hits.forEach((h, i) => {
      const g = h.group || KIND_GROUP[h.kind] || 'Commands';
      if (g !== last) { last = g; const gh = el('div', 'pg', { role: 'presentation' }); gh.textContent = t(g === 'Recent' ? 'Recent' : g); list.append(gh); }
      const d = el('div', 'pi', { role: 'option', id: 'pal-' + i, 'aria-selected': String(i === sel) });
      const ic = el('span', 'pico'); ic.innerHTML = h.iconSvg || paletteIcon(g === 'Recent' ? (KIND_GROUP[h.kind] || 'Commands') : g);
      const tx = el('span', 'pl'); tx.textContent = h.label;
      const k = el('span', 'kind'); k.textContent = h.kind; d.append(ic, tx, k);
      if (h.keys) { const kb = el('span', 'tag key'); kb.textContent = h.keys; d.append(kb); } else if (h.tag) { const g2 = el('span', 'tag'); g2.textContent = h.tag; d.append(g2); }
      d.addEventListener('click', () => { go(i); });
      d.addEventListener('pointermove', () => { if (sel !== i) { sel = i; mark(); } });
      list.append(d); n++;
    });
    if (!hits.length) { const d = el('div', 'empty'); d.style.padding = '10px 14px'; d.textContent = t('Nothing found.'); list.append(d); }
    inp.setAttribute('aria-activedescendant', hits.length ? 'pal-' + sel : '');
  };
  const mark = () => { [...list.querySelectorAll('.pi')].forEach((c, i) => c.setAttribute('aria-selected', String(i === sel))); inp.setAttribute('aria-activedescendant', 'pal-' + sel); const c = list.querySelectorAll('.pi')[sel]; if (c && c.scrollIntoView) c.scrollIntoView({ block: 'nearest' }); };
  const TERM = () => app.terminal;
  const termHits = (line) => {
    const out = [{ kind: t('Terminal'), group: 'Terminal', label: line ? line : t('Type a terminal command, for example: xray on'), tag: line ? t('run in the terminal') : '', iconSvg: TERM_ICON, term: line || null, run: () => runInTerminal(line) }];
    try { const cs = TERM() && TERM().complete ? TERM().complete(line).filter(c => c.line !== line).slice(0, 8) : []; for (const c of cs) out.push({ kind: t('Terminal'), group: 'Terminal', label: c.line, tag: c.hint || '', iconSvg: TERM_ICON, fill: c.line, run: () => runInTerminal(c.line) }); } catch { /* none */ }
    return out;
  };
  const search = () => {
    const raw = inp.value, q = raw.trim(); hits = []; mode = 'search';
    if (/^[>›]/.test(q)) {
      mode = 'term'; const line = q.replace(/^[>›]\s*/, ''); hits = termHits(line);
      let d = ''; try { d = TERM() && TERM().describe ? TERM().describe(line) : ''; } catch { d = ''; } hint.textContent = d || t('Runs in the terminal; the result shows in the status bar.');
    } else if (q[0] === '?') {
      mode = 'help'; const rest = q.slice(1).trim(); hint.textContent = t('Search the help of the terminal commands');
      try { hits = (TERM() && TERM().helpEntries ? TERM().helpEntries(rest) : []).map(e => ({ kind: t('Help'), group: 'Tools', label: e.name, tag: e.summary, iconSvg: TERM_ICON, run: () => { TERM().open(); TERM().run('help ' + e.name); } })); } catch { hits = []; }
    } else if (q[0] === '=') {
      mode = 'eq'; hint.textContent = t('Nothing is calculated or evaluated here. Start with › to run a terminal command.'); hits = [];
    } else {
      hint.textContent = HINT;
      const all = [];
      for (const s of sources) { try { all.push(...s(q)); } catch (e) { console.error('[building] palette source failed', e); } }
      const order = PAL_GROUPS; const by = new Map();
      for (const h of all) { const g = h.group || KIND_GROUP[h.kind] || 'Commands'; h.group = g; if (!by.has(g)) by.set(g, []); by.get(g).push(h); }
      if (!q) {
        const rec = recentLoad().map(r => ({ ...r, group: 'Recent', recentOf: r.group, run: () => { const f = opts.resolve && opts.resolve(r.key); if (f) f(); else app.notify && app.notify(t('Not available any more: {name}', { name: r.label })); } })).filter(r => !opts.resolve || opts.resolve(r.key));
        hits.push(...rec.slice(0, 5));
        const cm = by.get('Commands') || []; hits.push(...cm.filter(c => !rec.some(r => r.key === c.key)).slice(0, 14 - Math.min(5, rec.length)));
      } else {
        for (const g of order) { const l = by.get(g); if (!l) continue; l.sort((a, b) => (b.score || 0) - (a.score || 0)); hits.push(...l.slice(0, g === 'Commands' ? 8 : 6)); }
      }
    }
    sel = 0; paint();
  };
  const runInTerminal = line => {
    closePalette({ keepFocus: false });
    if (!line || !TERM()) return;
    TERM().run(line).then(r => {
      const first = (String(r.output || '').split('\n').map(s => s.trim()).filter(Boolean)[0] || (r.ok ? t('done') : t('failed'))).slice(0, 150);
      app.notify((r.ok ? '' : '✗ ') + '› ' + line + ' · ' + first, { ms: 9000, action: { label: t('open in terminal'), run: () => TERM().open() } });
    });
  };
  const go = i => {
    const h = hits[i]; if (!h) return;
    if (h.fill && mode === 'term' && i > 0) { inp.value = '› ' + h.fill; search(); return; }
    if (h.key) recentPush(h);
    closePalette(); try { h.run(); } catch (e) { app.notify && app.notify(t('Failed: {error}', { error: e.message || e })); }
  };
  inp.addEventListener('input', search);
  inp.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(hits.length - 1, sel + 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); go(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); }
    else if (e.key === 'Tab') {   // complete: the selected result's text (in the terminal line: the completed command)
      e.preventDefault(); const h = hits[sel]; if (!h) return;
      if (mode === 'term') { if (h.fill) { inp.value = '› ' + h.fill; search(); } return; }
      if (mode === 'search') { inp.value = h.fill || h.label; search(); }
    }
  });
  root.addEventListener('pointerdown', e => { if (e.target === root) closePalette(); });
  inp.value = initial; search(); inp.focus();
}
export const paletteOpen = () => !!pal;
export const menuIsOpen = () => !!openMenu;
