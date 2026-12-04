// The note a phone gets the first time: the page works there, and a desktop shows more of it.
// A phone is what scene.js calls one (app.isPhone(): a touch device with a small screen). The note sits over the top of the 3D view until it
// is closed, and is not shown again in that browser (localStorage 'fzk.phoneNote'). app.smallScreen = { phone, shown(), dismiss(), show() }.
import { app } from './app.js';
import { t } from './i18n.js';

const KEY = 'fzk.phoneNote';
const CSS = `
#phoneNote{position:absolute;left:8px;right:8px;top:8px;z-index:30;display:flex;align-items:flex-start;gap:10px;padding:10px 10px 10px 14px;border-radius:12px;
  background:var(--s3);border:1px solid var(--line2);color:var(--ink);font-size:var(--fs-sm);line-height:1.4;box-shadow:0 6px 24px rgba(0,0,0,.35)}
#phoneNote p{margin:0;flex:1}
#phoneNote .btn{flex:none}`;

export function initSmallScreen() {
  if (app.smallScreen) return app.smallScreen;
  const phone = !!(app.isPhone && app.isPhone());
  let el = null;
  const seen = () => { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } };
  function dismiss() { if (el) { el.remove(); el = null; } try { localStorage.setItem(KEY, '1'); } catch { /* private mode: it shows again next time */ } }
  function show() {
    if (el) return el;
    if (!document.getElementById('phoneNoteCss')) { const st = document.createElement('style'); st.id = 'phoneNoteCss'; st.textContent = CSS; document.head.appendChild(st); }
    el = document.createElement('div'); el.id = 'phoneNote'; el.setAttribute('role', 'status');
    const p = document.createElement('p');
    p.textContent = t('This page works on a phone, but it is made for a bigger screen. On a desktop you get the panels side by side, the keyboard and sharper 3D.');
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn'; b.textContent = t('Close'); b.onclick = dismiss;
    el.append(p, b);
    (document.getElementById('stage') || document.body).appendChild(el);
    return el;
  }
  if (phone && !seen()) show();
  app.smallScreen = { phone, shown: () => !!el, dismiss, show };
  return app.smallScreen;
}
