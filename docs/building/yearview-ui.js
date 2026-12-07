// The year overview: a sheet that covers the 3D view, with the year of yearview.js as calendar heat maps (a map per channel: month x day, or week x weekday), the key figures,
// a hour x day "carpet" for a few channels, the day strip of a clicked day and the cost of the year. The 3D view keeps nothing running while it is covered.
//
// Where it lives: a full-stage sheet inside #stage (position absolute, over the canvas, under the dock, the inspector and the menus), not a bottom tab: the maps need the
// width of the stage and the bottom panel is a strip. It reads its own width, so it also works in a narrow stage (dock right, 420 px) and at 390 px: 3, 2 or 1 maps a row.
// Opened by app.yearview.open(), the command year.open (G Y), the terminal command `year` and a button in the Energy tab; closed by Esc, the back button or "Go to this day".
//
// Colour: one hue per group (weather blue, energy amber, thermal rose, pool teal), a diverging blue-orange scale for signed values (cost, net flow, differences, temperature):
// orange is what you pay or what is warmer, blue what you get or what is colder. Further from the neutral is lighter on the dark theme and darker on the light theme.
// Cells that are not computed yet are hatched; cells that are an estimate (the degree-day line of the data for the heat demand) are drawn lighter.
import { app } from './app.js';
import { t, lang, locale, fmtNum, fmtDate } from './i18n.js';
import { ui, saveUi, esc, $ } from './shared.js';
import { defineCommands } from './commands.js';
import * as Y from './yearview.js';

const { N, DATES, MONTH, DOM, DOW, MSTART, DIM } = Y;
const fin = Number.isFinite, clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ESSENTIAL_HOURS = ['h_pv', 'h_T'];
const YV = () => { const o = ui.yv || (ui.yv = {}); o.layout = o.layout === 'week' ? 'week' : 'month'; o.ids = Array.isArray(o.ids) ? o.ids : null; o.hours = Array.isArray(o.hours) ? o.hours : ESSENTIAL_HOURS.slice(); o.sort = o.sort || 'group'; o.diff = o.diff || { all: false, ids: {} }; o.tables = o.tables || {}; o.bg = !!o.bg; return o; };
let sheet = null, body = null, built = false, isOpenNow = false, rz = null, lastFocus = null, paintReq = 0, slowReq = 0, slowT = 0;
const S = { hover: null, sel: null, range: null, drag: null, pop: false, query: '' };
const mq = { sm: 640 };
const monthName = (m, style = 'short') => new Intl.DateTimeFormat(locale, { month: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2026, m, 15)));
const weekdayName = (d, style = 'short') => new Intl.DateTimeFormat(locale, { weekday: style, timeZone: 'UTC' }).format(new Date(Date.UTC(2026, 0, 5 + d)));   // 5 Jan 2026 is a Monday
const dayLong = i => new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, MONTH[i], DOM[i])));
const dayShort = i => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, MONTH[i], DOM[i])));
const nfx = (v, d) => (fin(v) ? fmtNum(v, { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
const money = (v, d = 2) => (fin(v) ? fmtNum(v, { style: 'currency', currency: 'EUR', minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
function vtext(def, v, unit = true) { if (!fin(v)) return '–'; if (def.unit === '€') return money(v); const d = Math.abs(v) >= 1000 && def.decimals > 0 ? 0 : def.decimals; return nfx(v, d) + (unit && def.unit ? ' ' + def.unit : ''); }
const sgn = (v, f) => (fin(v) ? (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v)) : '–');
const dateOfPage = i => { const y = (Y.entry() && Y.entry().source === 'y2025') ? '2025' : app.sun.get().date.slice(0, 4); return y + '-' + DATES[i].slice(5); };
const cur = () => Y.entry();

// ---------- styles ----------
const CSS = `
.yv{position:absolute;inset:0;z-index:12;display:flex;flex-direction:column;min-width:0;background:var(--bg);color:var(--ink);font-size:var(--fs-md);--yv-pay:#e08a2c;--yv-gain:#4f9be0;--yv-pv:#f0aa22;--yv-load:#e7ecf3;--yv-temp:#5fb0ee;--yv-room:#ea6a4a;--yv-hl:#ffffff;--yv-sel:#5aa9ff;--yv-hatch:rgba(148,162,182,.35)}
:root[data-theme="light"] .yv{--yv-pay:#c0620a;--yv-gain:#1f6fc0;--yv-pv:#c47f0b;--yv-load:#111b29;--yv-temp:#2f7fc4;--yv-room:#c8412f;--yv-hl:#111b29;--yv-sel:#0a5fc2;--yv-hatch:rgba(85,101,121,.38)}
.yv[hidden]{display:none}
.yv *{box-sizing:border-box}
.yv-head{position:relative;flex:none;padding:var(--sp-2) var(--sp-4) var(--sp-2);background:var(--s1);border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:4px}
.yv-top{display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp-2)}.yv-bar,.yv-bar2{display:contents}
.yv-top h2{margin:0;font-size:var(--fs-lg);font-weight:600}
.yv-top .grow{flex:1 1 8px}
.yv-line{font-size:var(--fs-sm);color:var(--ink2);overflow-wrap:anywhere}
.yv-line.dim{color:var(--dim);font-size:var(--fs-xs)}
.yv-prog{display:flex;align-items:center;gap:var(--sp-2);font-size:var(--fs-sm);color:var(--ink2);min-height:16px}
.yv-prog progress{width:140px;height:6px;accent-color:var(--accent)}
.yv .btn,.yv .seg button{font-size:var(--fs-sm)}
.yv .seg{display:inline-flex}
.yv-body{flex:1 1 auto;min-height:0;overflow:auto;padding:var(--sp-3) var(--sp-4) var(--sp-5);scroll-behavior:auto}
.yv-sec{margin:0 0 var(--sp-5)}
.yv-sec>h3{margin:0 0 var(--sp-2);font-size:var(--fs-md);font-weight:600;color:var(--ink);display:flex;align-items:baseline;gap:var(--sp-2);flex-wrap:wrap}
.yv-sec>h3 small{font-weight:400;color:var(--dim);font-size:var(--fs-xs)}
.yv-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:var(--sp-2)}
.yv-tile{background:var(--s1);border:1px solid var(--line);border-radius:var(--r2);padding:8px 10px;min-width:0;text-align:left;color:var(--ink);font:inherit}
button.yv-tile{cursor:pointer}button.yv-tile:hover,button.yv-tile:focus-visible{border-color:var(--accent);outline:none}
.yv-tile .l{font-size:var(--fs-xs);color:var(--dim)}.yv-tile .v{font-size:var(--fs-xl);font-weight:600;font-variant-numeric:tabular-nums;line-height:1.25}.yv-tile .s{font-size:var(--fs-xs);color:var(--ink2);overflow-wrap:anywhere}
.yv-tile .v small{font-size:var(--fs-sm);font-weight:400;color:var(--ink2)}
.yv-maps{display:grid;gap:var(--sp-4) var(--sp-4)}
.yv-map,.yv-carpet{margin:0;min-width:0;background:var(--s1);border:1px solid var(--line);border-radius:var(--r2);padding:6px 8px 6px}
.yv-map.na{opacity:.6}.yv-carpet .yv-cv{position:relative}
.yv-mh{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 6px;min-height:22px}
.yv-mh b{font-size:var(--fs-sm);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:0 1 auto}.yv-mh .bt{display:flex;gap:2px;flex:none}
.yv-mh .u{color:var(--dim);font-size:var(--fs-xs);white-space:nowrap}
.yv-mh .grow{flex:1 1 4px}
.yv-mh .tot{font-size:var(--fs-sm);font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--ink)}
.yv-mh .tot i{font-style:normal;color:var(--dim);font-size:var(--fs-xs)}
.yv-ib{border:1px solid transparent;background:transparent;color:var(--ink2);border-radius:var(--r1);font-size:var(--fs-xs);padding:1px 5px;cursor:pointer;line-height:1.4}
.yv-ib:hover,.yv-ib[aria-pressed="true"]{background:var(--accent-weak);color:var(--ink);border-color:var(--line2)}
.yv-cv{position:relative;width:100%;touch-action:pan-y;outline:none;margin-top:2px}
.yv-cv canvas{display:block;width:100%}
.yv-cv:focus-visible{box-shadow:0 0 0 2px var(--accent)}
.yv-ov{position:absolute;pointer-events:none;border:2px solid var(--yv-hl);border-radius:1px;display:none;box-shadow:0 0 0 1px rgba(0,0,0,.45)}
.yv-ov.today{border:1.5px solid var(--ink);border-style:dotted;box-shadow:none}
.yv-ov.sel{border-color:var(--yv-sel)}
.yv-ov.rng{border-width:1px;border-color:var(--yv-sel);background:rgba(90,169,255,.18);box-shadow:none}
.yv-strip{display:block;width:100%;margin-top:3px}
.yv-leg{display:flex;align-items:center;gap:6px;font-size:var(--fs-xs);color:var(--dim);margin-top:2px;flex-wrap:wrap}
.yv-leg .gr{flex:0 0 70px;height:7px;border-radius:2px;border:1px solid var(--line)}
.yv-leg span{white-space:nowrap}
.yv-tbl{max-height:260px;overflow:auto;border:1px solid var(--line);border-radius:var(--r1);margin-top:4px}
.yv-tbl table{border-collapse:collapse;font-size:var(--fs-xs);font-variant-numeric:tabular-nums;width:100%}
.yv-tbl th,.yv-tbl td{padding:1px 5px;text-align:right;border-bottom:1px solid var(--line);white-space:nowrap}
.yv-tbl th{position:sticky;top:0;background:var(--s2);color:var(--ink2);font-weight:600}.yv-tbl th:first-child,.yv-tbl td:first-child{text-align:left;color:var(--dim)}
.yv-day{background:var(--s1);border:1px solid var(--line);border-radius:var(--r2);padding:8px 10px}
.yv-day .dh{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;margin-bottom:6px}.yv-day .dh b{font-size:var(--fs-lg)}
.yv-day .kv{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:var(--fs-sm);color:var(--ink2);margin-bottom:6px}.yv-day .kv b{color:var(--ink);font-variant-numeric:tabular-nums}
.yv-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:var(--sp-3)}
.yv-ch{min-width:0}.yv-ch h4{margin:0 0 2px;font-size:var(--fs-sm);font-weight:600;color:var(--ink2)}.yv-ch svg{display:block;width:100%;height:auto;overflow:visible}
.yv-rng{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}.yv-rng td{padding:2px 6px;border-bottom:1px solid var(--line)}.yv-rng td:last-child{text-align:right;font-variant-numeric:tabular-nums}
.yv-hours{display:grid;gap:var(--sp-4);grid-template-columns:repeat(auto-fit,minmax(min(100%,520px),1fr))}
.yv-chips{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:var(--sp-2)}
.yv-chip{border:1px solid var(--line2);background:var(--s1);color:var(--ink2);border-radius:99px;padding:2px 10px;font-size:var(--fs-xs);cursor:pointer}
.yv-chip[aria-pressed="true"]{background:var(--accent-weak);color:var(--ink);border-color:var(--accent)}
.yv-cost{align-items:start;display:grid;gap:var(--sp-4);grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr))}
.yv-cost svg{display:block;width:100%;height:auto;overflow:visible}
.yv-cost .box{background:var(--s1);border:1px solid var(--line);border-radius:var(--r2);padding:8px 10px;min-width:0}
.yv-cost h4{margin:0 0 4px;font-size:var(--fs-sm);font-weight:600;color:var(--ink2)}
.yv-days{width:100%;border-collapse:collapse;font-size:var(--fs-sm)}.yv-days th{font-weight:600;color:var(--ink2);text-align:left;padding:2px 6px;border-bottom:1px solid var(--line2)}.yv-days td{padding:2px 6px;border-bottom:1px solid var(--line);vertical-align:top}.yv-days td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.yv-days button{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;padding:0;text-align:left}
.yv-key{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:var(--fs-xs);color:var(--ink2);margin-top:4px}.yv-key i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
.yv-pop{position:absolute;z-index:3;right:var(--sp-4);top:100%;width:min(420px,calc(100% - 2 * var(--sp-4)));max-height:min(70vh,560px);overflow:auto;background:var(--s1);border:1px solid var(--line2);border-radius:var(--r3);box-shadow:var(--shadow-2);padding:var(--sp-3)}
.yv-pop[hidden]{display:none}.yv-pop h5{margin:var(--sp-2) 0 2px;font-size:var(--fs-xs);color:var(--dim);text-transform:uppercase;letter-spacing:.04em}
.yv-pop label{display:flex;align-items:center;gap:6px;padding:1px 0;font-size:var(--fs-sm);cursor:pointer}.yv-pop label.off{color:var(--dim)}
.yv-pop .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:6px}
.yv-tip{position:fixed;z-index:95;pointer-events:none;max-width:260px;padding:4px 8px;background:var(--s3);color:var(--ink);border:1px solid var(--line2);border-radius:var(--r2);font-size:var(--fs-sm);box-shadow:var(--shadow-1)}
.yv-tip small{color:var(--dim)}
.yv-note{color:var(--dim);font-size:var(--fs-sm)}
@media (max-width:640px){.yv-top{display:block}.yv-bar{display:flex;align-items:center;gap:var(--sp-2)}.yv-bar2{display:flex;align-items:center;gap:var(--sp-2);overflow-x:auto;margin-top:6px;padding-bottom:3px;scrollbar-width:thin}.yv-bar2>*{flex:none}.yv-bar h2{font-size:var(--fs-md)}.yv-prog .yv-note{display:none}.yv-head{padding:var(--sp-2) var(--sp-3)}.yv-body{padding:var(--sp-2) var(--sp-3) var(--sp-5)}.yv-tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.yv-tile .v{font-size:var(--fs-lg)}}
`;

// ---------- the sheet ----------
function build() {
  if (built) return; built = true;
  const st = document.createElement('style'); st.id = 'yvStyle'; st.textContent = CSS; document.head.append(st);
  sheet = document.createElement('section'); sheet.className = 'yv'; sheet.id = 'yearSheet'; sheet.hidden = true; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-modal', 'false'); sheet.setAttribute('aria-label', t('Year overview'));
  sheet.innerHTML = `<div class="yv-head"><div class="yv-top"><div class="yv-bar"><button class="btn sm" type="button" id="yvBack" style="order:1">← ${esc(t('The house'))}</button><h2 style="order:2">${esc(t('Year overview'))}</h2><span class="grow" style="order:5"></span><button class="btn sm" type="button" id="yvChan" aria-haspopup="dialog" aria-expanded="false" style="order:7">${esc(t('Channels'))} ▾</button><button class="btn sm" type="button" id="yvX" aria-label="${esc(t('Close'))}" style="order:10">✕</button></div><div class="yv-bar2"><span class="seg" id="yvSrc" role="group" aria-label="${esc(t('Weather of the year'))}" style="order:3"></span><span class="seg" id="yvLay" role="group" aria-label="${esc(t('Layout of the maps'))}" style="order:4"><button class="segb" type="button" data-l="month">${esc(t('Month × day'))}</button><button class="segb" type="button" data-l="week">${esc(t('Week × weekday'))}</button></span><button class="btn sm" type="button" id="yvDiffAll" hidden aria-pressed="false" style="order:6"></button><button class="btn sm" type="button" id="yvRe" title="${esc(t('Compute the year again'))}" style="order:8">${esc(t('Recompute'))}</button><button class="btn sm" type="button" id="yvCsv" style="order:9">${esc(t('CSV, all channels'))}</button></div></div>
    <div class="yv-prog" id="yvProg"></div><div class="yv-pop" id="yvPop" role="dialog" aria-label="${esc(t('Channels'))}" hidden></div></div>
    <div class="yv-body" id="yvBody"><div class="yv-sec"><div class="yv-line" id="yvWhat"></div><div class="yv-line dim" id="yvAttr"></div><div class="yv-line dim" id="yvHonest"></div></div><section class="yv-sec"><h3>${esc(t('The year in figures'))}</h3><div class="yv-tiles" id="yvTiles"></div></section>
      <section class="yv-sec"><h3 id="yvMapsH"></h3><div class="yv-maps" id="yvMaps"></div><div class="yv-key" id="yvKey"></div></section>
      <section class="yv-sec" id="yvDay" hidden></section>
      <section class="yv-sec"><h3>${esc(t('By hour'))} <small>${esc(t('365 days across, 24 hours down'))}</small></h3><div class="yv-chips" id="yvHChips"></div><div class="yv-hours" id="yvHours"></div></section>
      <section class="yv-sec"><h3>${esc(t('Cost of the year'))}</h3><div class="yv-cost" id="yvCost"></div></section>
      <p class="yv-note" id="yvFoot"></p></div><div class="yv-tip" id="yvTip" hidden></div>`;
  $('stage').append(sheet); body = $('yvBody');
  const g = id => sheet.querySelector('#' + id);
  g('yvBack').onclick = () => close(); g('yvX').onclick = () => close();
  g('yvLay').querySelectorAll('[data-l]').forEach(b => { b.onclick = () => { YV().layout = b.dataset.l; saveUi(); renderMaps(); renderHours(); syncBar(); }; });
  g('yvRe').onclick = () => recompute();
  g('yvCsv').onclick = () => download('fzk-haus-year-' + srcId() + '.csv', Y.exportCsv({ ids: visibleIds() }));
  g('yvChan').onclick = e => { e.stopPropagation(); togglePop(); };
  g('yvDiffAll').onclick = () => { const v = YV(); v.diff.all = !v.diff.all; saveUi(); renderMaps(); syncBar(); renderHours(); };
  sheet.addEventListener('click', e => { if (S.pop && !e.composedPath().some(el => el.id === 'yvPop' || el.id === 'yvChan')) togglePop(false); });
  sheet.addEventListener('keydown', e => {
    if (e.key === 'Escape') { if (S.pop) { togglePop(false); g('yvChan').focus(); } else close(); e.stopPropagation(); e.preventDefault(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.key !== 'Tab') { e.stopPropagation(); return; }
    if (e.key.length === 1) e.stopPropagation();   // single keys are the page's shortcuts: not while this sheet has the keyboard
  });
  rz = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { cancelAnimationFrame(rz.t); rz.t = requestAnimationFrame(() => { if (isOpenNow) { layoutCols(); paint(); } }); }) : null;
  rz && rz.observe(body);
  app.on('theme', () => { if (isOpenNow) { paint(); } });
  app.on('time', () => { if (isOpenNow) placeOverlays(); });
  app.on('year', e => { if (!isOpenNow || !e) return; if (e.what === 'progress' || e.what === 'done') schedulePaint(); else if (e.what === 'stale') syncBar(); else if (e.what === 'channels') { renderAll(); } });
}
const srcId = () => (cur() ? cur().source : 'tmy');
const visibleIds = () => { const ids = chosenIds(); return ids.filter(id => Y.available(id)); };
function download(name, text) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); }
function chosenIds() {
  const v = YV(); let ids = v.ids ? v.ids.filter(id => Y.channelDef(id)) : Y.channelList().filter(d => d.essential).map(d => d.id);
  if (v.sort === 'name') ids = ids.slice().sort((a, b) => Y.channelDef(a).label.localeCompare(Y.channelDef(b).label, locale));
  else if (v.sort === 'total') ids = ids.slice().sort((a, b) => { const x = Y.aggregate(a), y = Y.aggregate(b); return (fin(y && y.year) ? Math.abs(y.year) : -1) - (fin(x && x.year) ? Math.abs(x.year) : -1); });
  else { const order = Y.GROUPS.map(g => g.id), all = Y.channelList().map(d => d.id); ids = ids.slice().sort((a, b) => order.indexOf(Y.channelDef(a).group) - order.indexOf(Y.channelDef(b).group) || all.indexOf(a) - all.indexOf(b)); }
  return ids;
}
const diffOn = id => { const v = YV(); return !!Y.partner() && (v.diff.all || !!v.diff.ids[id]); };

// ---------- header ----------
function syncBar() {
  if (!sheet) return; const e = cur(), p = Y.progress(), v = YV(), g = id => sheet.querySelector('#' + id);
  const srcs = app.weather ? app.weather.sources().map(s => [s.id, Y.sourceLabel(s.id)]) : []; srcs.push(['off', t('Monthly averages')]);
  g('yvSrc').innerHTML = srcs.map(([id, lab]) => `<button class="segb" type="button" data-s="${id}" aria-pressed="${e ? e.source === id : false}">${esc(lab)}</button>`).join('');
  g('yvSrc').querySelectorAll('[data-s]').forEach(b => { b.onclick = () => { if (e && e.source === b.dataset.s) return; compute({ source: b.dataset.s }); }; });
  g('yvLay').querySelectorAll('[data-l]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.l === v.layout)));
  const pt = Y.partner(), da = g('yvDiffAll'); da.hidden = !pt; da.textContent = 'Δ ' + t('2025 − typical year'); da.setAttribute('aria-pressed', String(!!v.diff.all));
  if (e) {
    const what = []; const par = e.meta.params; if (par) {
      what.push(par.tariff === 'tou' ? t('two-band tariff') : t('flat tariff'));
      what.push(par.batteryScale > 0 ? t('battery ×{n}', { n: nfx(par.batteryScale, par.batteryScale % 1 ? 1 : 0) }) : t('no battery')); what.push(t('{n} persons', { n: par.persons }));
      if (par.wiring && par.wiring !== 'designed') what.push(t('wiring: {w}', { w: par.wiring })); const off = Object.entries(par.strings || {}).filter(([, on]) => !on).length; if (off) what.push(t('{n} strings off', { n: off }));
      if (!par.treesShade) what.push(t('trees do not shade')); if (par.pool) what.push(par.pool === 'season' ? t('pool: in season') : par.pool === 'all' ? t('pool: all year') : t('pool: off')); }
    if (e.meta.scenario) what.push(t('weather what-if: {s}', { s: e.meta.scenario }));
    const prices = par ? par.prices : null, tar = prices ? (par.tariff === 'tou' ? t('{a} / {b} per kWh by day / night', { a: money(prices.touDay, 2), b: money(prices.touNight, 2) }) : t('{a} per kWh imported, {b} per kWh exported', { a: money(prices.importPerKwh, 2), b: money(prices.exportPerKwh, 2) })) + ', ' + t('standing charge {a} a month', { a: money(prices.standingPerMonth, 2) }) : '';
    g('yvWhat').innerHTML = `<b>${esc(Y.sourceLabel(e.source))}</b>${e.source === 'off' ? ' · ' + esc(t('typical monthly climate figures, the weather channels are not available')) : ''} · ${esc(what.join(', '))}${tar ? ' · ' + esc(tar) : ''}${Y.isStale() ? ' · <b>' + esc(t('the settings changed: computing again')) + '</b>' : ''}`;
    const attr = e.source !== 'off' && app.weather ? app.weather.attribution(e.source) : ''; g('yvAttr').textContent = attr; g('yvAttr').hidden = !attr;
  } else { g('yvWhat').textContent = ''; g('yvAttr').textContent = ''; }
  g('yvHonest').textContent = t('Simulated with simple models on that weather: not a forecast and not a quote. The weather channels are the data; everything else is computed.');
  const bar = p.state === 'running' || p.state === 'paused' ? `<progress max="${N}" value="${p.phase === 'thermal' || p.energy === N ? p.thermal : p.energy}"></progress>` : '';
  g('yvProg').innerHTML = (p.text ? `<span>${esc(p.text)}${p.state === 'paused' ? ' · ' + esc(t('paused')) : ''}</span>${bar}` : '') + (p.hasThermal && !p.complete && p.thermal < N ? `<span class="yv-note">${esc(t('Lighter cells of the thermal maps are an estimate (degree-day line of the data) until the thermal model has run that day.'))}</span>` : '');
  sheet.querySelector('#yvFoot').textContent = e ? t('Weekdays and weekends follow the calendar of {y}; a day of the weather year is run with its own shading. The thermal channels run the house model once a day on the same weather.', { y: Y.YEAR }) : '';
}

// ---------- channel chooser ----------
function togglePop(on) {
  S.pop = on == null ? !S.pop : on; const pop = sheet.querySelector('#yvPop'); pop.hidden = !S.pop; sheet.querySelector('#yvChan').setAttribute('aria-expanded', String(S.pop));
  if (S.pop) { renderPop(); const q = pop.querySelector('input[type=search]'); q && q.focus(); }
}
function renderPop() {
  const pop = sheet.querySelector('#yvPop'), v = YV(), ids = new Set(chosenIds()), q = S.query.toLowerCase();
  const sorts = [['group', t('By group')], ['total', t('By year total')], ['name', t('By name')]];
  let h = `<div class="row"><input type="search" class="inp" id="yvQ" placeholder="${esc(t('Search channels'))}" aria-label="${esc(t('Search channels'))}" value="${esc(S.query)}" style="flex:1 1 140px">
    <button class="btn sm" type="button" data-a="ess">${esc(t('The essentials'))}</button><button class="btn sm" type="button" data-a="all">${esc(t('Show all'))}</button><button class="btn sm" type="button" data-a="none">${esc(t('None'))}</button></div>
    <div class="row"><label>${esc(t('Sort'))} <select class="inp" id="yvSort" aria-label="${esc(t('Sort'))}">${sorts.map(([k, l]) => `<option value="${k}" ${v.sort === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
    <label><input type="checkbox" id="yvBg" ${v.bg ? 'checked' : ''}> ${esc(t('Keep computing in the background'))}</label></div>`;
  for (const gr of Y.GROUPS) {
    const list = Y.channelList().filter(d => d.group === gr.id && (!q || (d.label + ' ' + d.id).toLowerCase().includes(q)));
    if (!list.length) continue; h += `<h5>${esc(t(gr.en))}</h5>`;
    for (const d of list) { const av = Y.available(d.id); h += `<label class="${av ? '' : 'off'}"><input type="checkbox" data-id="${esc(d.id)}" ${ids.has(d.id) ? 'checked' : ''}> ${esc(d.label)} <span class="yv-note">${esc(d.unit)}${av ? '' : ' · ' + esc(d.needsWeather && cur() && cur().source === 'off' ? t('needs a weather source') : d.only ? t('2025 only') : t('not available'))}</span></label>`; }
  }
  pop.innerHTML = h;
  pop.querySelector('#yvQ').oninput = e => { S.query = e.target.value; const pos = e.target.selectionStart; renderPop(); const q2 = pop.querySelector('#yvQ'); q2.focus(); q2.setSelectionRange(pos, pos); };
  pop.querySelector('#yvSort').onchange = e => { YV().sort = e.target.value; saveUi(); renderMaps(); };
  pop.querySelector('#yvBg').onchange = e => { YV().bg = e.target.checked; saveUi(); Y.setBackground(e.target.checked); };
  pop.querySelectorAll('[data-id]').forEach(c => { c.onchange = () => { const cs = new Set(chosenIds()); if (c.checked) cs.add(c.dataset.id); else cs.delete(c.dataset.id); YV().ids = [...cs]; saveUi(); renderMaps(); }; });
  pop.querySelectorAll('[data-a]').forEach(b => { b.onclick = () => { const a = b.dataset.a; YV().ids = a === 'ess' ? Y.channelList().filter(d => d.essential).map(d => d.id) : a === 'all' ? Y.channelList().filter(d => !d.hidden && Y.available(d.id)).map(d => d.id) : []; saveUi(); renderMaps(); renderPop(); }; });
}

// ---------- tiles ----------
function renderTiles() {
  const e = cur(), box = sheet.querySelector('#yvTiles'); if (!e) { box.innerHTML = ''; return; }
  const s = Y.summary(), D = id => Y.channelDef(id), has = id => Y.available(id) && fin(((Y.aggregate(id) || {}).year));
  const T = [], tile = (label, val, sub, day) => { if (val == null) return; T.push({ label, val, sub, day }); };
  const kwh = v => nfx(v, Math.abs(v) >= 100 ? 0 : 1) + ' <small>kWh</small>';
  if (has('pv')) tile(t('PV production'), kwh(s.production), t('{n} kWh per kWp', { n: nfx(Y.aggregate('yield').year, 0) }));
  if (has('cons')) tile(t('House consumption'), kwh(s.consumption), '');
  if (has('imp')) tile(t('Grid import'), kwh(s.import), '');
  if (has('exp')) tile(t('Grid export'), kwh(s.export), '');
  if (has('selfpct')) tile(t('Self-consumption'), nfx(s.selfConsumptionPct, 0) + ' <small>%</small>', t('of the solar energy'));
  if (has('autarky')) tile(t('Autarky'), nfx(s.autarkyPct, 0) + ' <small>%</small>', t('of the consumption'));
  if (has('bill')) tile(t('Bill, solar and battery'), money(s.bill, 0), t('without solar {a} · solar, no battery {b}', { a: money(s.billNoSolar, 0), b: money(s.billSolarOnly, 0) }));
  if (has('savings')) tile(t('Saved by solar and battery'), money(s.savings, 0), has('savingsBatt') ? t('of which the battery {a}', { a: money(Y.aggregate('savingsBatt').year, 0) }) : '');
  if (has('th_heat')) { const est = s.heatDemandIsEstimate; tile(t('Heat demand'), kwh(s.heatDemandKwh), (est ? t('estimate until every day is computed') + ' · ' : '') + t('heat pump {n} kWh electric from this heat demand (thermal model; the energy model\'s figure is in House consumption)', { n: nfx(s.heatPumpKwh, 0) })); }
  if (has('th_over')) tile(t('Overheating hours'), nfx(s.overheatingHours, 0) + ' <small>h</small>', t('a room above {n} °C', { n: 26 }));
  if (has('frost')) tile(t('Frost days'), nfx(s.frostDays, 0), t('minimum below 0 °C'));
  if (fin(s.poolKwh)) tile(t('Pool electricity'), kwh(s.poolKwh), has('cons_pool') ? t('in the consumption') : t('data profile, not in the bill'));
  if (s.sunniest && has('ghi')) tile(t('Sunniest day'), dayShort(s.sunniest.i), nfx(s.sunniest.value, 1) + ' kWh/m²', s.sunniest.i);
  if (s.hottest && has('tmax')) tile(t('Hottest day'), dayShort(s.hottest.i), nfx(s.hottest.value, 1) + ' °C', s.hottest.i);
  if (s.coldest && has('tmin')) tile(t('Coldest day'), dayShort(s.coldest.i), nfx(s.coldest.value, 1) + ' °C', s.coldest.i);
  if (s.mostExpensive && has('bill')) tile(t('Most expensive day'), dayShort(s.mostExpensive.i), money(s.mostExpensive.value), s.mostExpensive.i);
  void D;
  box.innerHTML = T.map((x, k) => (x.day != null ? `<button class="yv-tile" type="button" data-day="${x.day}" title="${esc(t('Go to this day in the house'))}"><div class="l">${esc(x.label)}</div><div class="v">${x.val}</div><div class="s">${esc(x.sub)}</div></button>` : `<div class="yv-tile"><div class="l">${esc(x.label)}</div><div class="v">${x.val}</div><div class="s">${esc(x.sub)}</div></div>`)).join('') || `<p class="yv-note">${esc(t('Nothing computed yet.'))}</p>`;
  box.querySelectorAll('[data-day]').forEach(b => { b.onclick = () => goToDay(+b.dataset.day); });
}

// ---------- the calendar maps ----------
let tipEl = null;
const geomCache = new Map();
function geom(W) {
  const layout = YV().layout, key = layout + ':' + Math.round(W); let g = geomCache.get(key); if (g) return g;
  if (layout === 'month') { const gx = 22, gy = 15, cw = (W - gx) / 12, rh = W < 330 ? 5 : 6; g = { layout, W, gx, gy, cw, rh, cols: 12, rows: 31, H: gy + 31 * rh + 1 }; }
  else { const gx = 16, gy = 15, cw = (W - gx) / 53, rh = clamp(Math.floor(cw), 6, 11); g = { layout, W, gx, gy, cw, rh, cols: 53, rows: 7, H: gy + 7 * rh + 1, off: DOW[0] }; }
  g.cell = i => (layout === 'month' ? { x: g.gx + MONTH[i] * g.cw, y: g.gy + (DOM[i] - 1) * g.rh } : { x: g.gx + Math.floor((i + g.off) / 7) * g.cw, y: g.gy + ((i + g.off) % 7) * g.rh });
  g.at = (x, y) => {
    if (layout === 'month') { const m = Math.floor((x - g.gx) / g.cw), d = Math.floor((y - g.gy) / g.rh); return m >= 0 && m < 12 && d >= 0 && d < DIM[m] ? MSTART[m] + d : null; }
    const c = Math.floor((x - g.gx) / g.cw), r = Math.floor((y - g.gy) / g.rh); if (c < 0 || r < 0 || r > 6) return null; const i = c * 7 + r - g.off; return i >= 0 && i < N ? i : null;
  };
  if (geomCache.size > 20) geomCache.clear(); geomCache.set(key, g); return g;
}
function layoutCols() {
  const w = body.clientWidth - 2 * 16, maps = sheet.querySelector('#yvMaps'), n = w >= 1080 ? 3 : w >= 640 ? 2 : 1;
  maps.style.gridTemplateColumns = `repeat(${n}, minmax(0, 1fr))`;
}
function renderMaps() {
  const maps = sheet.querySelector('#yvMaps'); if (!maps) return; const e = cur(); const ids = chosenIds();
  sheet.querySelector('#yvMapsH').innerHTML = `${esc(t('Day and month'))} <small>${esc(YV().layout === 'month' ? t('a column a month, a row a day of the month; the bars below are the month') : t('a column a week, a row a weekday, Monday on top; the bars below are the month'))}</small>`;
  maps.innerHTML = ids.map(id => { const d = Y.channelDef(id); if (!d) return ''; return `<figure class="yv-map ${e && Y.available(id) ? '' : 'na'}" data-id="${esc(id)}"><figcaption class="yv-mh"><b title="${esc(d.label)}">${esc(d.label)}</b><span class="u">${esc(d.unit)}</span><span class="grow"></span><span class="tot"></span><span class="bt">
      <button class="yv-ib" type="button" data-b="diff" aria-pressed="false" hidden title="${esc(t('Show 2025 minus the typical year'))}">Δ</button><button class="yv-ib" type="button" data-b="tbl" aria-pressed="${!!YV().tables[id]}" title="${esc(t('Show the days as a table'))}">${esc(t('Table'))}</button><button class="yv-ib" type="button" data-b="csv" title="${esc(t('Download this channel as CSV'))}">CSV</button></span></figcaption>
      <div class="yv-cv" tabindex="0" role="img" aria-label=""><canvas></canvas><div class="yv-ov today"></div><div class="yv-ov sel"></div><div class="yv-ov hl"></div><span class="yv-rngs"></span></div>
      <svg class="yv-strip" viewBox="0 0 300 30" preserveAspectRatio="none" role="img" aria-hidden="true"></svg><div class="yv-tbl" hidden></div><div class="yv-leg"></div></figure>`; }).join('') || `<p class="yv-note">${esc(t('No channel chosen. Open Channels to choose some.'))}</p>`;
  maps.querySelectorAll('.yv-map').forEach(wireMap);
  layoutCols(); paint();
}
function wireMap(fig) {
  const id = fig.dataset.id, cv = fig.querySelector('.yv-cv');
  fig.querySelector('[data-b=diff]').onclick = () => { const v = YV(); v.diff.ids[id] = !v.diff.ids[id]; saveUi(); paintMap(fig); };
  fig.querySelector('[data-b=tbl]').onclick = e => { const v = YV(); v.tables[id] = !v.tables[id]; e.currentTarget.setAttribute('aria-pressed', String(!!v.tables[id])); saveUi(); paintMap(fig); };
  fig.querySelector('[data-b=csv]').onclick = () => download('fzk-haus-year-' + id + '.csv', Y.exportCsv({ ids: [id] }));
  const idxOf = ev => { const r = cv.getBoundingClientRect(), g = geom(r.width); return g.at(ev.clientX - r.left, ev.clientY - r.top); };
  cv.addEventListener('pointermove', ev => { const i = idxOf(ev); if (S.drag && i != null) { S.range = [Math.min(S.drag.i, i), Math.max(S.drag.i, i)]; placeOverlays(); } setHover(i, ev, id); });
  cv.addEventListener('pointerleave', () => { if (!S.drag) setHover(null); });
  cv.addEventListener('pointerdown', ev => { if (ev.button) return; const i = idxOf(ev); if (i == null) return; S.drag = { i, id, moved: false }; S.range = null; try { cv.setPointerCapture(ev.pointerId); } catch { /* gone */ } });
  cv.addEventListener('pointerup', ev => { const d = S.drag; S.drag = null; if (!d) return; const i = idxOf(ev); if (S.range && i != null && S.range[0] !== S.range[1]) { showRange(S.range[0], S.range[1]); } else { S.range = null; if (d.i != null) selectDay(d.i, true); } placeOverlays(); });
  cv.addEventListener('pointercancel', () => { S.drag = null; });
  cv.addEventListener('keydown', ev => {
    const g = geom(cv.getBoundingClientRect().width), month = g.layout === 'month'; let i = S.hover ?? S.sel ?? 0, d = 0;
    if (ev.key === 'ArrowLeft') d = month ? -DIM[Math.max(0, MONTH[i] - 1)] : -7; else if (ev.key === 'ArrowRight') d = month ? DIM[MONTH[i]] : 7; else if (ev.key === 'ArrowUp') d = -1; else if (ev.key === 'ArrowDown') d = 1;
    else if (ev.key === 'Enter' || ev.key === ' ') { selectDay(i, false); ev.preventDefault(); return; } else return;
    ev.preventDefault(); setHover(clamp(i + d, 0, N - 1), null, id, cv);
  });
}
function domainFor(id) {
  const d = Y.channelDef(id), e = cur(); if (diffOn(id)) { const v = Y.diffValues(id); return v ? { dom: Y.diffDomain(v), scale: Y.DIFF_SCALE, vals: v, diff: true } : null; }
  const vals = Y.values(id, e); return vals ? { dom: Y.domainOf(d, vals), scale: d.scale, vals, diff: false } : null;
}
function median(a) { const x = [...a].filter(fin).sort((p, q) => p - q); return x.length ? x[Math.floor(x.length / 2)] : NaN; }
function paint() { cancelAnimationFrame(paintReq); paintReq = 0; if (!isOpenNow) return; sheet.querySelectorAll('.yv-map').forEach(paintMap); paintHours(); placeOverlays(); }
function schedulePaint() {
  if (!paintReq) paintReq = requestAnimationFrame(() => { paintReq = 0; paint(); });
  if (!slowReq) slowReq = setTimeout(() => { slowReq = 0; slowT = performance.now(); if (isOpenNow) { syncBar(); renderTiles(); renderCost(); if (S.sel != null) renderDayPanel(); } }, Math.max(0, 300 - (performance.now() - slowT)));
}
let pat = null;
function hatch(ctx, dpr, th) {
  const k = th + dpr; if (pat && pat.k === k) return pat.p; const c = document.createElement('canvas'); c.width = c.height = Math.round(6 * dpr); const x = c.getContext('2d');
  x.strokeStyle = getComputedStyle(sheet).getPropertyValue('--yv-hatch') || 'rgba(148,162,182,.35)'; x.lineWidth = Math.max(1, dpr); x.beginPath(); x.moveTo(0, c.height); x.lineTo(c.width, 0); x.moveTo(-1, 1); x.lineTo(1, -1); x.moveTo(c.width - 1, c.height + 1); x.lineTo(c.width + 1, c.height - 1); x.stroke();
  pat = { k, p: ctx.createPattern(c, 'repeat') }; return pat.p;
}
function paintMap(fig) {
  const id = fig.dataset.id, d = Y.channelDef(id), e = cur(), cv = fig.querySelector('.yv-cv'), cnv = cv.querySelector('canvas'), tblBox = fig.querySelector('.yv-tbl'), strip = fig.querySelector('.yv-strip'), leg = fig.querySelector('.yv-leg');
  if (!d || !e) return; const av = Y.available(id, e), dm = av ? domainFor(id) : null, th = Y.theme(), diff = !!(dm && dm.diff);
  const dbtn = fig.querySelector('[data-b=diff]'); dbtn.hidden = !Y.partner() || !av; dbtn.setAttribute('aria-pressed', String(diff));
  const asTable = !!YV().tables[id]; tblBox.hidden = !asTable; cv.hidden = asTable; strip.style.display = asTable ? 'none' : '';
  const ag = av ? Y.aggregate(id, e, diff ? dm.vals : undefined) : null, est = Y.estimates(id, e);
  const cap = { sum: t('total'), mean: t('mean'), min: t('lowest'), max: t('highest'), last: t('at year end'), ratio: '' }[d.agg] || '';
  const totEl = fig.querySelector('.tot'); fig.dataset.tot = ag && fin(ag.year) ? (diff ? sgn(ag.year, v => vtext(d, v)) : vtext(d, ag.year, false)) : '–'; fig.dataset.cap = cap;
  if (S.hover == null) setTot(fig);
  fig.querySelector('.yv-mh b').textContent = d.label; fig.querySelector('.u').textContent = d.unit;
  if (!av || !dm) {
    const w = cv.clientWidth || 300, dpr = devicePixelRatio || 1, g = geom(w); cnv.width = Math.round(w * dpr); cnv.height = Math.round(g.H * dpr); cnv.style.height = g.H + 'px';
    const ctx = cnv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, g.H); ctx.fillStyle = hatch(ctx, dpr, th); ctx.fillRect(g.gx, g.gy, w - g.gx, g.H - g.gy);
    leg.innerHTML = `<span>${esc(diff ? t('no value in both years') : d.only ? t('only in the 2025 data') : d.needsWeather && e.source === 'off' ? t('needs a weather source') : t('not available'))}</span>`; strip.innerHTML = ''; tblBox.innerHTML = ''; cv.setAttribute('aria-label', d.label + ': ' + leg.textContent); fig.classList.add('na'); return;
  }
  fig.classList.remove('na');
  if (asTable) { tblBox.innerHTML = tableHtml(d, dm.vals); } else drawCanvas(cnv, cv, id, d, dm, est, th);
  drawStrip(strip, d, ag, dm, th, diff);
  const vals = dm.vals, lo = Math.min(...[...vals].filter(fin)), hi = Math.max(...[...vals].filter(fin)), md = median(vals);
  const gr = Y.gradientOf(dm.scale, dm.dom, 9, th).join(',');
  const f = v => (diff ? sgn(v, x => vtext(d, x, false)) : vtext(d, v, false));
  leg.innerHTML = `${diff ? `<span><b>${esc(t('2025 − typical year'))}</b></span>` : ''}<span>${esc(f(lo))}</span><span class="gr" style="background:linear-gradient(90deg,${gr})"></span><span>${esc(f(hi))}</span><span>${esc(t('median'))} ${esc(f(md))}</span>${est && est.some(Boolean) ? `<span>· ${esc(t('lighter cells: estimate'))}</span>` : ''}`;
  const top = Y.find(id, 'top', 1)[0];
  cv.setAttribute('aria-label', d.label + (ag && fin(ag.year) ? ', ' + cap + ' ' + vtext(d, ag.year) : '') + (top ? ', ' + t('highest on {d}', { d: dayLong(top.i) }) + ' ' + vtext(d, top.value) : '') + '. ' + t('The table shows every day.'));
}
function setTot(fig) { const tot = fig.querySelector('.tot'), c = fig.dataset.cap; tot.innerHTML = (c ? `<i>${esc(c)}</i> ` : '') + esc(fig.dataset.tot || '–'); }
function drawCanvas(cnv, cv, id, d, dm, est, th) {
  const w = Math.max(120, cv.clientWidth || 300), dpr = devicePixelRatio || 1, g = geom(w), cs = getComputedStyle(sheet), dim = cs.getPropertyValue('--dim') || '#94a2b6';
  cnv.width = Math.round(w * dpr); cnv.height = Math.round(g.H * dpr); cnv.style.height = g.H + 'px';
  const ctx = cnv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, g.H);
  ctx.font = '10px ' + (cs.fontFamily || 'sans-serif'); ctx.fillStyle = dim; ctx.textBaseline = 'middle';
  const small = g.cw < 26;
  if (g.layout === 'month') { ctx.textAlign = 'center'; for (let m = 0; m < 12; m++) ctx.fillText(monthName(m, small ? 'narrow' : 'short'), g.gx + (m + 0.5) * g.cw, 7); ctx.textAlign = 'right'; for (const dd of [1, 5, 10, 15, 20, 25, 30]) ctx.fillText(String(dd), g.gx - 3, g.gy + (dd - 0.5) * g.rh); }
  else { ctx.textAlign = 'left'; for (let m = 0; m < 12; m++) { const c = Math.floor((MSTART[m] + g.off) / 7); ctx.fillText(monthName(m, g.cw * 4 < 26 ? 'narrow' : 'short'), g.gx + c * g.cw, 7); } ctx.textAlign = 'right'; for (const r of [0, 2, 4]) ctx.fillText(weekdayName(r, 'narrow'), g.gx - 3, g.gy + (r + 0.5) * g.rh); }
  const hp = hatch(ctx, dpr, th), vals = dm.vals, pad = g.cw > 8 ? 0.5 : 0.25, ph = g.rh > 7 ? 0.5 : 0.25;
  for (let i = 0; i < N; i++) {
    const c = g.cell(i), v = vals[i], col = fin(v) ? Y.colourOf(v, dm.scale, dm.dom, th) : null, wk = g.layout === 'week' && DOW[i] >= 5, ins = wk ? 1 : 0;
    const x = c.x + pad + ins * 0.5, y = c.y + ph + ins * 0.5, cw = g.cw - 2 * pad - ins, ch = g.rh - 2 * ph - ins;
    if (!col) { ctx.fillStyle = hp; ctx.fillRect(x, y, cw, ch); continue; }
    ctx.globalAlpha = est && est[i] ? 0.5 : 1; ctx.fillStyle = Y.rgb(col); ctx.fillRect(x, y, cw, ch); ctx.globalAlpha = 1;
  }
}
function drawStrip(svg, d, ag, dm, th, diff) {
  const W = 300, H = 30, w = svg.parentElement.clientWidth || 300, g = geom(w), gx = g.layout === 'month' ? g.gx : 16, cw = g.layout === 'month' ? g.cw : (w - 16) / 12, sc = 300 / w;
  const v = Array.from(ag.v), fv = v.filter(fin); if (!fv.length) { svg.innerHTML = ''; return; }
  const mx = Math.max(...fv.map(Math.abs), 1e-9), neg = fv.some(x => x < 0), base = neg ? H / 2 : H - 1, scale = neg ? H / 2 - 2 : H - 3;
  const mdom = d.agg === 'sum' && !diff ? Y.domainOf({ ...d, scale: d.scale.type === 'seq' ? { ...d.scale, fixed: [0, mx] } : d.scale }, v) : dm.dom;
  let h = neg ? `<line x1="0" x2="${W}" y1="${base}" y2="${base}" stroke="currentColor" stroke-opacity=".25" stroke-width=".5" vector-effect="non-scaling-stroke"/>` : '';
  v.forEach((x, m) => {
    if (!fin(x)) return; const bh = Math.max(0.6, Math.abs(x) / mx * scale), y = x >= 0 ? base - bh : base, col = Y.colourOf(d.agg === 'sum' || diff ? (diff ? x : x) : x, dm.scale.type === 'seq' ? d.scale : dm.scale, mdom, th), full = ag.n[m] >= DIM[m];
    const bx = (gx + m * cw + cw * 0.12) * sc, bw = cw * 0.76 * sc; h += `<rect x="${bx.toFixed(2)}" y="${y.toFixed(2)}" width="${bw.toFixed(2)}" height="${bh.toFixed(2)}" fill="${Y.rgb(col)}" ${full ? '' : 'opacity=".5"'}><title>${esc(monthName(m, 'long'))}: ${esc(diff ? sgn(x, q => vtext(d, q)) : vtext(d, x))}${ag.est[m] ? ' (' + esc(t('estimate')) + ')' : ''}</title></rect>`;
  });
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.innerHTML = h;
}
function tableHtml(d, vals) {
  let h = `<table><thead><tr><th>${esc(t('Day'))}</th>${Array.from({ length: 12 }, (_, m) => `<th>${esc(monthName(m))}</th>`).join('')}</tr></thead><tbody>`;
  for (let r = 1; r <= 31; r++) { h += `<tr><td>${r}</td>`; for (let m = 0; m < 12; m++) h += `<td>${r <= DIM[m] ? esc(nfx(vals[MSTART[m] + r - 1], d.decimals)) : ''}</td>`; h += '</tr>'; }
  const ag = Y.aggregate(d.id); h += `<tr><td>${esc(t('Month'))}</td>${Array.from(ag.v, v => `<td><b>${esc(nfx(v, d.decimals))}</b></td>`).join('')}</tr>`;
  return h + '</tbody></table>';
}

// ---------- linked highlight, the tooltip, selection ----------
function placeOverlays() {
  if (!sheet) return; const today = (() => { const dt = app.sun.get().date, m = +dt.slice(5, 7) - 1, d = Math.min(+dt.slice(8, 10), DIM[m]); return MSTART[m] + d - 1; })();
  sheet.querySelectorAll('.yv-map').forEach(fig => {
    const cv = fig.querySelector('.yv-cv'); if (cv.hidden) return; const g = geom(cv.clientWidth || 300);
    const put = (el, i, extra) => { if (i == null) { el.style.display = 'none'; return; } const c = g.cell(i); Object.assign(el.style, { display: 'block', left: c.x + 'px', top: c.y + 'px', width: g.cw + 'px', height: g.rh + 'px' }); if (extra) extra(el); };
    put(cv.querySelector('.today'), today); put(cv.querySelector('.sel'), S.sel); put(cv.querySelector('.hl'), S.hover);
    const rs = cv.querySelector('.yv-rngs'); rs.innerHTML = '';
    if (S.range) { const [a, b] = S.range, segs = new Map(); for (let i = a; i <= b; i++) { const c = g.cell(i), k = Math.round(c.x); const s = segs.get(k) || { x: c.x, y0: c.y, y1: c.y }; s.y0 = Math.min(s.y0, c.y); s.y1 = Math.max(s.y1, c.y); segs.set(k, s); }
      for (const s of segs.values()) { const el = document.createElement('div'); el.className = 'yv-ov rng'; Object.assign(el.style, { display: 'block', left: s.x + 'px', top: s.y0 + 'px', width: g.cw + 'px', height: (s.y1 - s.y0 + g.rh) + 'px' }); rs.append(el); } }
  });
  sheet.querySelectorAll('.yv-carpet').forEach(c => { const l = c.querySelector('.cl'), cv = c.querySelector('canvas'); if (!l) return; const w = cv.clientWidth || 300, gx = 24, x = gx + ((S.hover ?? S.sel) + 0.5) / N * (w - gx); l.style.display = S.hover != null || S.sel != null ? 'block' : 'none'; l.style.left = x + 'px'; });
}
let hoverRaf = 0;
function setHover(i, ev, id, anchor) {
  S.hover = i; cancelAnimationFrame(hoverRaf); hoverRaf = requestAnimationFrame(() => {
    placeOverlays();
    sheet.querySelectorAll('.yv-map').forEach(fig => {
      const d = Y.channelDef(fig.dataset.id), dm = fig.classList.contains('na') ? null : domainFor(fig.dataset.id);
      if (i == null) { setTot(fig); return; } const v = dm ? dm.vals[i] : NaN, tot = fig.querySelector('.tot'); tot.innerHTML = `<i>${esc(dayShort(i))}</i> ${esc(dm && dm.diff ? sgn(v, x => vtext(d, x, false)) : vtext(d, v, false))}`;
    });
  });
  const tip = sheet.querySelector('#yvTip');
  if (i == null || !id) { tip.hidden = true; return; }
  const d = Y.channelDef(id), dm = domainFor(id), v = dm ? dm.vals[i] : NaN, e = cur(), es = Y.estimates(id), isEst = es && es[i];
  tip.innerHTML = `<b>${esc(dayLong(i))}</b><br>${esc(d.label)}: ${esc(dm && dm.diff ? sgn(v, x => vtext(d, x)) : vtext(d, v))}${isEst ? `<br><small>${esc(t('estimate'))}</small>` : !fin(v) && e ? `<br><small>${esc(Y.available(id) ? t('not computed yet') : t('not available'))}</small>` : ''}`;
  tip.hidden = false; const tr = tip.getBoundingClientRect(), vw = innerWidth; let x, y;
  if (ev) { x = ev.clientX + 14; y = ev.clientY + 14; } else { const r = (anchor || sheet).getBoundingClientRect(); x = r.left + 20; y = r.top + 20; }
  if (x + tr.width > vw - 6) x = vw - tr.width - 6; if (y + tr.height > innerHeight - 6) y = (ev ? ev.clientY : y) - tr.height - 10; tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, y) + 'px';
}
function selectDay(i, scroll) { S.sel = i; S.range = null; placeOverlays(); renderDayPanel(); const sec = sheet.querySelector('#yvDay'); if (scroll && sec) { const r = sec.getBoundingClientRect(), b = body.getBoundingClientRect(); if (r.top > b.bottom - 120 || r.bottom < b.top) body.scrollTop += r.top - b.top - 8; } app.emit('year', { what: 'select', day: i }); }
function goToDay(i) { const date = dateOfPage(i); close(); try { app.sun.set({ date }); } catch (err) { console.warn('[building] year view: the date could not be set', err); } return date; }

// ---------- the day strip and range totals ----------
function chartSvg(o) {
  const w = 300, h = 84, L = 30, B = 14, pw = w - L - 4, ph = h - B - 4, all = o.series.flatMap(s => s.v.filter(fin)); if (!all.length) return `<p class="yv-note">${esc(t('not computed yet'))}</p>`;
  let lo = o.min ?? Math.min(...all, 0), hi = o.max ?? Math.max(...all); if (hi - lo < 1e-9) hi = lo + 1; const pad = (hi - lo) * 0.06; hi += pad; if (o.min == null && lo < 0) lo -= pad;
  const X = hr => L + hr / 24 * pw, Yy = v => 4 + ph - (v - lo) / (hi - lo) * ph; let s = '';
  for (const tk of [lo, (lo + hi) / 2, hi]) s += `<line x1="${L}" x2="${w - 4}" y1="${Yy(tk).toFixed(1)}" y2="${Yy(tk).toFixed(1)}" stroke="currentColor" stroke-opacity=".12"/><text x="${L - 3}" y="${(Yy(tk) + 3).toFixed(1)}" text-anchor="end" font-size="8" fill="currentColor" fill-opacity=".6">${esc(nfx(tk, Math.abs(hi - lo) < 5 ? 1 : 0))}</text>`;
  for (const hr of [0, 6, 12, 18, 24]) s += `<text x="${X(hr).toFixed(1)}" y="${h - 3}" text-anchor="middle" font-size="8" fill="currentColor" fill-opacity=".6">${hr}</text>`;
  if (o.band) s += `<rect x="${L}" y="${Yy(o.band[1]).toFixed(1)}" width="${pw}" height="${(Yy(o.band[0]) - Yy(o.band[1])).toFixed(1)}" fill="var(--ok)" fill-opacity=".1"/>`;
  for (const se of o.series) {
    const pts = se.v.map((v, hr) => [hr + 0.5, v]).filter(p => fin(p[1])); if (!pts.length) continue;
    const d = pts.map((p, k) => (k ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Yy(p[1]).toFixed(1)).join('');
    if (se.area) s += `<path d="${d}L${X(pts[pts.length - 1][0]).toFixed(1)} ${Yy(Math.max(lo, 0)).toFixed(1)}L${X(pts[0][0]).toFixed(1)} ${Yy(Math.max(lo, 0)).toFixed(1)}Z" fill="${se.color}" fill-opacity=".28" stroke="none"/>`;
    s += `<path d="${d}" fill="none" stroke="${se.color}" stroke-width="${se.w || 1.4}" ${se.dash ? 'stroke-dasharray="3 2"' : ''} ${se.o ? `stroke-opacity="${se.o}"` : ''}/>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(o.label)}" style="color:var(--ink2)">${s}</svg>`;
}
function renderDayPanel() {
  const sec = sheet.querySelector('#yvDay'), i = S.sel, e = cur(); if (i == null || !e) { sec.hidden = true; return; }
  sec.hidden = false; const val = (id) => { const a = Y.values(id, e); return a ? a[i] : NaN; }, D = id => Y.channelDef(id), kv = [];
  const add = (id, label) => { if (Y.available(id, e) && fin(val(id))) kv.push(`<span>${esc(label || D(id).label)} <b>${esc(vtext(D(id), val(id)))}</b></span>`); };
  add('tmean'); add('ghi'); add('pv'); add('cons'); add('imp'); add('exp'); add('bill'); add('billNoSolar'); add('th_heat'); add('th_tmax'); add('th_over');
  const h = e.hourly, o = i * 24, hv = k => (h && h[k] ? Array.from(h[k].subarray(o, o + 24)) : []), hasE = e.energyDone[i] === 1;
  const nz = e.meta.nz || 0, rooms = []; if (e.thermalDone[i] && nz) for (let k = 0; k < nz; k++) rooms.push({ v: Array.from(e.roomsH.subarray((i * nz + k) * 24, (i * nz + k) * 24 + 24)), color: 'var(--yv-room)', o: 0.55, w: 1 });
  const tser = [{ v: hasE ? hv('T') : [], color: 'var(--yv-temp)', w: 1.8 }, ...rooms];
  sec.innerHTML = `<h3>${esc(t('One day'))}</h3><div class="yv-day"><div class="dh"><b>${esc(dayLong(i))}</b><span class="grow" style="flex:1"></span><button class="btn sm" type="button" id="yvGo">${esc(t('Go to this day in the house'))}</button><button class="btn sm" type="button" id="yvDx" aria-label="${esc(t('Close'))}">✕</button></div>
    <div class="kv">${kv.join('') || esc(t('Nothing computed yet.'))}</div>
    <div class="yv-charts"><div class="yv-ch"><h4>${esc(t('Temperature, °C'))}${rooms.length ? ' · ' + esc(t('rooms')) : ''}</h4>${chartSvg({ series: tser, band: rooms.length ? [20, 26] : null, label: t('Temperature, °C') })}</div>
    <div class="yv-ch"><h4>${esc(t('Irradiance, W/m²'))}</h4>${chartSvg({ series: [{ v: hasE ? hv('ghi') : [], color: 'var(--accent)', area: true }], min: 0, label: t('Irradiance, W/m²') })}</div>
    <div class="yv-ch"><h4>${esc(t('Power, kW'))}</h4>${chartSvg({ series: [{ v: hasE ? hv('pv') : [], color: 'var(--yv-pv)', area: true }, { v: hasE ? hv('load') : [], color: 'var(--yv-load)' }, { v: hasE ? hv('imp') : [], color: 'var(--yv-pay)', w: 1.6 }, { v: hasE ? hv('exp') : [], color: 'var(--yv-gain)', dash: true }], min: 0, label: t('Power, kW') })}
      <div class="yv-key"><span><i style="background:var(--yv-pv)"></i>${esc(t('PV'))}</span><span><i style="background:var(--yv-load)"></i>${esc(t('House load'))}</span><span><i style="background:var(--yv-pay)"></i>${esc(t('Grid import'))}</span><span><i style="background:var(--yv-gain)"></i>${esc(t('Grid export'))}</span></div></div></div></div>`;
  sec.querySelector('#yvGo').onclick = () => goToDay(i); sec.querySelector('#yvDx').onclick = () => { S.sel = null; S.range = null; sec.hidden = true; placeOverlays(); };
}
function rangeAgg(id, a, b) {
  const d = Y.channelDef(id), x = Y.values(id); if (!d || !x) return NaN; let n = 0, s = 0, mn = Infinity, mx = -Infinity, last = NaN;
  for (let i = a; i <= b; i++) { const v = x[i]; if (!fin(v)) continue; n++; s += v; mn = Math.min(mn, v); mx = Math.max(mx, v); last = v; }
  if (!n) return NaN; if (d.agg === 'ratio') { const sm = {}; for (const u of d.uses) { const ua = Y.values(u); let q = 0; for (let i = a; i <= b; i++) if (fin(ua[i])) q += ua[i]; sm[u] = q; } return d.ratio(sm); }
  return d.agg === 'sum' ? s : d.agg === 'mean' ? s / n : d.agg === 'min' ? mn : d.agg === 'max' ? mx : last;
}
function showRange(a, b) {
  S.sel = null; const sec = sheet.querySelector('#yvDay'); sec.hidden = false; const ids = visibleIds();
  sec.innerHTML = `<h3>${esc(t('Selected days'))}</h3><div class="yv-day"><div class="dh"><b>${esc(dayShort(a))} – ${esc(dayShort(b))}</b><span class="yv-note">${esc(t('{n} days', { n: b - a + 1 }))}</span><span class="grow" style="flex:1"></span><button class="btn sm" type="button" id="yvDx" aria-label="${esc(t('Close'))}">✕</button></div>
    <table class="yv-rng"><tbody>${ids.map(id => { const d = Y.channelDef(id), v = rangeAgg(id, a, b), cap = { sum: t('total'), mean: t('mean'), min: t('lowest'), max: t('highest'), last: t('at the end'), ratio: '' }[d.agg]; return `<tr><td>${esc(d.label)}</td><td>${esc(cap)}</td><td>${esc(vtext(d, v))}</td></tr>`; }).join('')}</tbody></table></div>`;
  sec.querySelector('#yvDx').onclick = () => { S.range = null; sec.hidden = true; placeOverlays(); }; placeOverlays();
}

// ---------- by hour: the carpets ----------
function renderHours() {
  const v = YV(), chips = sheet.querySelector('#yvHChips'), list = Y.hourlyList();
  chips.innerHTML = list.map(h => `<button class="yv-chip" type="button" data-h="${h.id}" aria-pressed="${v.hours.includes(h.id)}">${esc(h.label)}</button>`).join('');
  chips.querySelectorAll('[data-h]').forEach(b => { b.onclick = () => { const s = new Set(YV().hours); if (s.has(b.dataset.h)) s.delete(b.dataset.h); else s.add(b.dataset.h); YV().hours = [...s]; saveUi(); renderHours(); }; });
  const box = sheet.querySelector('#yvHours');
  box.innerHTML = list.filter(h => v.hours.includes(h.id)).map(h => `<figure class="yv-carpet" data-h="${h.id}"><figcaption class="yv-mh"><b>${esc(h.label)}</b><span class="u">${esc(h.unit)}</span><span class="grow"></span><span class="tot"></span></figcaption><div class="yv-cv" style="position:relative"><canvas></canvas><div class="yv-ov cl" style="top:15px;bottom:0;width:0;border-width:0 0 0 1.5px;display:none"></div></div><div class="yv-leg"></div></figure>`).join('') || `<p class="yv-note">${esc(t('Choose a quantity above.'))}</p>`;
  box.querySelectorAll('.yv-carpet').forEach(fig => {
    const cv = fig.querySelector('canvas'), h = list.find(x => x.id === fig.dataset.h), at = ev => { const r = cv.getBoundingClientRect(), x = ev.clientX - r.left - 24, y = ev.clientY - r.top - 15, w = r.width - 24; if (x < 0 || y < 0 || x >= w) return null; const hr = Math.floor(y / ((r.height - 15) / 24)); return hr >= 0 && hr < 24 ? { i: clamp(Math.floor(x / w * N), 0, N - 1), hr } : null; };
    cv.addEventListener('pointermove', ev => { const p = at(ev); setHover(p ? p.i : null); const tip = sheet.querySelector('#yvTip'); if (!p) { tip.hidden = true; return; } const e = cur(), a = e && e.hourly ? e.hourly[h.key] : null, val = a ? a[p.i * 24 + p.hr] : NaN, ok = e && e.energyDone[p.i];
      tip.innerHTML = `<b>${esc(dayLong(p.i))}, ${p.hr}:00</b><br>${esc(h.label)}: ${ok ? esc(nfx(val, h.unit === 'kW' ? 2 : 1) + ' ' + h.unit) : esc(t('not computed yet'))}`; tip.hidden = false; tip.style.left = Math.min(ev.clientX + 14, innerWidth - 240) + 'px'; tip.style.top = (ev.clientY + 14) + 'px'; });
    cv.addEventListener('pointerleave', () => { setHover(null); sheet.querySelector('#yvTip').hidden = true; });
    cv.addEventListener('click', ev => { const p = at(ev); if (p) selectDay(p.i, true); });
  });
  if (isOpenNow) paintHours();
}
function paintHours() {
  const e = cur(); if (!e || !sheet) return; const th = Y.theme(), cs = getComputedStyle(sheet);
  sheet.querySelectorAll('.yv-carpet').forEach(fig => {
    const h = Y.hourlyList().find(x => x.id === fig.dataset.h), cv = fig.querySelector('.yv-cv'), cnv = cv.querySelector('canvas'), w = Math.max(160, cv.clientWidth || 300), dpr = devicePixelRatio || 1, gx = 24, gy = 15, rowH = w < 420 ? 4 : 6, H = gy + 24 * rowH;
    const a = e.hourly ? e.hourly[h.key] : null, ok = e.energyDone, wxOnly = (h.key === 'T' || h.key === 'ghi') && e.source === 'off';
    cnv.width = Math.round(w * dpr); cnv.height = Math.round(H * dpr); cnv.style.height = H + 'px'; const ctx = cnv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, H); void wxOnly;
    const vals = []; if (a) for (let i = 0; i < N; i++) if (ok[i]) for (let k = 0; k < 24; k++) vals.push(a[i * 24 + k]);
    const def = { scale: h.scale, id: h.id }, dom = Y.domainOf(def, vals), im = new ImageData(N, 24);
    for (let i = 0; i < N; i++) for (let k = 0; k < 24; k++) { const o = (k * N + i) * 4; const c = ok[i] && a ? Y.colourOf(a[i * 24 + k], h.scale, dom, th) : null; if (c) { im.data[o] = c[0]; im.data[o + 1] = c[1]; im.data[o + 2] = c[2]; im.data[o + 3] = 255; } else { im.data[o + 3] = 0; } }
    const off = document.createElement('canvas'); off.width = N; off.height = 24; off.getContext('2d').putImageData(im, 0, 0);
    ctx.imageSmoothingEnabled = false; const hp = hatch(ctx, dpr, th); ctx.fillStyle = hp; ctx.fillRect(gx, gy, w - gx, 24 * rowH); ctx.drawImage(off, 0, 0, N, 24, gx, gy, w - gx, 24 * rowH);
    ctx.font = '10px ' + (cs.fontFamily || 'sans-serif'); ctx.fillStyle = cs.getPropertyValue('--dim') || '#94a2b6'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (let m = 0; m < 12; m++) ctx.fillText(monthName(m, w < 520 ? 'narrow' : 'short'), gx + MSTART[m] / N * (w - gx) + 1, 7);
    ctx.textAlign = 'right'; for (const hr of [0, 6, 12, 18]) ctx.fillText(String(hr), gx - 3, gy + (hr + 0.5) * rowH);
    const lo = vals.length ? Math.min(...vals) : NaN, hi = vals.length ? Math.max(...vals) : NaN, gr = Y.gradientOf(h.scale, dom, 9, th).join(',');
    fig.querySelector('.yv-leg').innerHTML = `<span>${esc(nfx(lo, 1))}</span><span class="gr" style="background:linear-gradient(90deg,${gr})"></span><span>${esc(nfx(hi, 1))} ${esc(h.unit)}</span>${ok.every(Boolean) ? '' : `<span>· ${esc(t('hatched: not computed yet'))}</span>`}`;
    fig.querySelector('.tot').textContent = '';
    cnv.setAttribute('role', 'img'); cnv.setAttribute('aria-label', h.label + ', ' + t('365 days across, 24 hours down'));
  });
  placeOverlays();
}

// ---------- cost ----------
const niceMax = v => { if (!(v > 0)) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))), f = v / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };
function reasonOf(i, dir) {
  const parts = [], e = cur(), val = id => { const a = Y.values(id, e); return a ? a[i] : NaN; }, q = (id, p) => { const a = Y.values(id, e); if (!a) return NaN; const x = [...a].filter(fin).sort((u, v) => u - v); return x.length ? x[Math.floor(p * (x.length - 1))] : NaN; };
  const tm = val('tmean'), gh = val('ghi'), hp = val('cons_heat-pump-space-heating'), ex = val('exp');
  if (dir === 'top') { if (fin(tm) && tm <= q('tmean', 0.25)) parts.push(t('cold ({n} °C mean)', { n: nfx(tm, 1) })); if (fin(gh) && gh <= q('ghi', 0.25)) parts.push(t('dark ({n} kWh/m²)', { n: nfx(gh, 1) })); if (fin(hp) && hp >= q('cons_heat-pump-space-heating', 0.75)) parts.push(t('heat pump {n} kWh', { n: nfx(hp, 1) })); }
  else { if (fin(gh) && gh >= q('ghi', 0.75)) parts.push(t('sunny ({n} kWh/m²)', { n: nfx(gh, 1) })); if (fin(tm) && tm >= q('tmean', 0.5)) parts.push(t('mild ({n} °C mean)', { n: nfx(tm, 1) })); if (fin(ex) && ex > 1) parts.push(t('exports {n} kWh', { n: nfx(ex, 1) })); }
  return parts.join(', ') || '–';
}
function renderCost() {
  const box = sheet.querySelector('#yvCost'), e = cur(); if (!e || !Y.available('bill', e)) { box.innerHTML = `<p class="yv-note">${esc(t('The cost needs the energy model.'))}</p>`; return; }
  const ag = id => Y.aggregate(id, e), imp = ag('costImport'), std = ag('costStanding'), ex = ag('costExport'), bill = ag('bill');
  const W = 400, H = 190, L = 40, B = 18, pw = W - L - 6, ph = H - B - 8; let hi = 0, lo = 0;
  for (let m = 0; m < 12; m++) { hi = Math.max(hi, (imp.v[m] || 0) + (std.v[m] || 0)); lo = Math.min(lo, -(ex.v[m] || 0)); }
  hi = niceMax(hi); lo = lo < 0 ? -niceMax(-lo) : 0; const Yy = v => 8 + ph - (v - lo) / (hi - lo) * ph, bw = pw / 12;
  let s = ''; for (const tk of [lo, 0, hi / 2, hi].filter((v, k, a) => a.indexOf(v) === k)) s += `<line x1="${L}" x2="${W - 6}" y1="${Yy(tk).toFixed(1)}" y2="${Yy(tk).toFixed(1)}" stroke="currentColor" stroke-opacity="${tk === 0 ? .4 : .12}"/><text x="${L - 4}" y="${(Yy(tk) + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="currentColor" fill-opacity=".7">${esc(money(tk, 0))}</text>`;
  for (let m = 0; m < 12; m++) {
    const x = L + m * bw + bw * 0.14, w = bw * 0.72, a = std.v[m] || 0, b = imp.v[m] || 0, c = ex.v[m] || 0, ok = std.n[m] >= DIM[m] && imp.n[m] >= DIM[m];
    s += `<g opacity="${ok ? 1 : .5}"><rect x="${x.toFixed(1)}" y="${Yy(a).toFixed(1)}" width="${w.toFixed(1)}" height="${(Yy(0) - Yy(a)).toFixed(1)}" fill="var(--ink2)" fill-opacity=".55"><title>${esc(t('Standing charge'))}: ${esc(money(a))}</title></rect>
      <rect x="${x.toFixed(1)}" y="${Yy(a + b).toFixed(1)}" width="${w.toFixed(1)}" height="${(Yy(a) - Yy(a + b)).toFixed(1)}" fill="var(--yv-pay)"><title>${esc(monthName(m, 'long'))} · ${esc(t('Import cost'))}: ${esc(money(b))}</title></rect>
      <rect x="${x.toFixed(1)}" y="${Yy(0).toFixed(1)}" width="${w.toFixed(1)}" height="${(Yy(-c) - Yy(0)).toFixed(1)}" fill="var(--yv-gain)"><title>${esc(t('Export revenue'))}: ${esc(money(c))}</title></rect>
      ${fin(bill.v[m]) ? `<line x1="${(x - 1).toFixed(1)}" x2="${(x + w + 1).toFixed(1)}" y1="${Yy(bill.v[m]).toFixed(1)}" y2="${Yy(bill.v[m]).toFixed(1)}" stroke="var(--ink)" stroke-width="2"><title>${esc(t('Bill'))}: ${esc(money(bill.v[m]))}</title></line>` : ''}</g><text x="${(L + m * bw + bw / 2).toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="9" fill="currentColor" fill-opacity=".7">${esc(monthName(m, 'narrow'))}</text>`;
  }
  const bars = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('Monthly bill: import cost, standing charge, export revenue'))}" style="color:var(--ink2)">${s}</svg><div class="yv-key"><span><i style="background:var(--yv-pay)"></i>${esc(t('Import cost'))}</span><span><i style="background:var(--ink2);opacity:.6"></i>${esc(t('Standing charge'))}</span><span><i style="background:var(--yv-gain)"></i>${esc(t('Export revenue'))}</span><span><i style="background:var(--ink);height:3px;vertical-align:2px"></i>${esc(t('Bill'))}</span></div>`;
  // the cumulative lines
  const cs = [['cumBillNoSolar', t('without solar'), 'var(--dim)', '4 3'], ['cumBillSolar', t('solar, no battery'), 'var(--yv-pv)', ''], ['cumBill', t('solar and battery'), 'var(--accent)', '']].map(([id, label, color, dash]) => ({ id, label, color, dash, a: Y.values(id, e) })).filter(x => x.a);
  const ok = cs.every(x => fin(x.a[N - 1])); let top = 1, bot = 0; for (const x of cs) for (let i = 0; i < N; i += 1) if (fin(x.a[i])) { top = Math.max(top, x.a[i]); bot = Math.min(bot, x.a[i]); }
  const hi2 = niceMax(top), lo2 = bot < 0 ? -niceMax(-bot) : 0, LW = 46, Y2 = v => 8 + ph - (v - lo2) / (hi2 - lo2) * ph, X2 = i => LW + i / (N - 1) * (W - LW - 70);
  let s2 = ''; for (const tk of [lo2, 0, hi2 / 2, hi2].filter((v, k, a) => a.indexOf(v) === k)) s2 += `<line x1="${LW}" x2="${W - 70}" y1="${Y2(tk).toFixed(1)}" y2="${Y2(tk).toFixed(1)}" stroke="currentColor" stroke-opacity="${tk === 0 ? .4 : .12}"/><text x="${LW - 4}" y="${(Y2(tk) + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="currentColor" fill-opacity=".7">${esc(money(tk, 0))}</text>`;
  for (let m = 0; m < 12; m++) s2 += `<text x="${X2(MSTART[m] + 14).toFixed(1)}" y="${H - 5}" text-anchor="middle" font-size="9" fill="currentColor" fill-opacity=".7">${esc(monthName(m, 'narrow'))}</text>`;
  const ends = []; for (const x of cs) { let d = '', last = -1; for (let i = 0; i < N; i++) if (fin(x.a[i])) { d += (d ? 'L' : 'M') + X2(i).toFixed(1) + ' ' + Y2(x.a[i]).toFixed(1); last = i; } if (d) { s2 += `<path d="${d}" fill="none" stroke="${x.color}" stroke-width="2" ${x.dash ? `stroke-dasharray="${x.dash}"` : ''}/>`; ends.push({ y: Y2(x.a[last]), label: money(x.a[last], 0), color: x.color, name: x.label }); } }
  ends.sort((p, q) => p.y - q.y); for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 11) ends[k].y = ends[k - 1].y + 11;
  for (const en of ends) s2 += `<text x="${W - 66}" y="${(en.y + 3).toFixed(1)}" font-size="9.5" font-weight="600" fill="${en.color}">${esc(en.label)}</text>`;
  const lines = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('Cumulative bill through the year'))}" style="color:var(--ink2)">${s2}</svg><div class="yv-key">${cs.map(x => `<span><i style="background:${x.color}"></i>${esc(x.label)}</span>`).join('')}</div>${ok ? '' : `<p class="yv-note">${esc(t('The lines end where the computed days end.'))}</p>`}`;
  const rowsOf = dir => Y.find('bill', dir, 5, e).map(f => `<tr><td><button type="button" data-day="${f.i}" title="${esc(t('Go to this day in the house'))}">${esc(dayLong(f.i))}</button></td><td class="n">${esc(money(f.value))}</td><td>${esc(reasonOf(f.i, dir))}</td></tr>`).join('');
  const tbl = `<table class="yv-days"><thead><tr><th>${esc(t('Day'))}</th><th>${esc(t('Bill'))}</th><th>${esc(t('Why'))}</th></tr></thead><tbody><tr><th colspan="3">${esc(t('Most expensive'))}</th></tr>${rowsOf('top')}<tr><th colspan="3">${esc(t('Cheapest'))}</th></tr>${rowsOf('bottom')}</tbody></table>`;
  box.innerHTML = `<div class="box"><h4>${esc(t('Bill by month'))}</h4>${bars}</div><div class="box"><h4>${esc(t('Cumulative bill'))}</h4>${lines}</div><div class="box"><h4>${esc(t('Most expensive and cheapest days'))}</h4>${tbl}</div>`;
  box.querySelectorAll('[data-day]').forEach(b => { b.onclick = () => goToDay(+b.dataset.day); });
}

// ---------- open, close, compute ----------
function renderAll() { if (!sheet) return; syncBar(); renderTiles(); renderMaps(); renderHours(); renderCost(); if (S.sel != null) renderDayPanel(); }
async function compute(o = {}) {
  syncBar();
  try { const p = Y.compute(o); setTimeout(() => { if (isOpenNow) syncBar(); }, 60); const r = await p; if (isOpenNow) { syncBar(); renderTiles(); renderCost(); paint(); } return r; } catch (err) { console.error('[building] year view: compute failed', err); if (app.notify) app.notify(t('The year could not be computed: {e}', { e: err.message || err })); throw err; }
}
function recompute() { return compute({ force: true }); }
export function open(o = {}) {
  build(); if (isOpenNow) return (o.source || o.force || o.thermalDays != null || o.energy === false) ? compute(o).then(() => app.yearview) : Promise.resolve(app.yearview);
  lastFocus = document.activeElement; isOpenNow = true; sheet.hidden = false; S.hover = null; Y.setWanted(true); Y.setBackground(YV().bg);
  document.documentElement.dataset.yearOpen = '1'; syncBar(); renderAll(); sheet.querySelector('#yvBack').focus({ preventScroll: true });
  app.emit('year', { what: 'open' }); app.log && app.log('info', 'user', t('Year overview'), { command: 'year.open' });
  return compute(o).then(() => app.yearview);
}
export function close() {
  if (!isOpenNow) return; isOpenNow = false; sheet.hidden = true; togglePop(false); Y.setWanted(false); delete document.documentElement.dataset.yearOpen; sheet.querySelector('#yvTip').hidden = true;
  try { if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true }); } catch { /* gone */ }
  app.requestRender && app.requestRender(); app.emit('year', { what: 'close' });
}

// ---------- terminal, commands, the Energy tab, tools ----------
const num = (v, d = 0) => nfx(v, d);
function printSummary(io) {
  const s = Y.summary(); if (!s) { io.text(t('Nothing computed yet. Run: year compute')); return; }
  io.text(`${s.label}${s.complete ? '' : ' (' + t('not complete') + ')'}`);
  const rows = [[t('PV production'), num(s.production) + ' kWh'], [t('House consumption'), num(s.consumption) + ' kWh'], [t('Grid import'), num(s.import) + ' kWh'], [t('Grid export'), num(s.export) + ' kWh'], [t('Self-consumption'), num(s.selfConsumptionPct) + ' %'], [t('Autarky'), num(s.autarkyPct) + ' %'],
    [t('Bill, solar and battery'), money(s.bill)], [t('Bill without solar'), money(s.billNoSolar)], [t('Bill with solar, no battery'), money(s.billSolarOnly)], [t('Heat demand'), num(s.heatDemandKwh) + ' kWh' + (s.heatDemandIsEstimate ? ' (' + t('estimate') + ')' : '')], [t('Overheating hours'), num(s.overheatingHours) + ' h'], [t('Frost days'), num(s.frostDays)]];
  io.table([t('Figure'), t('Year')], rows.map(([a, b]) => ({ a, b })), { keys: ['a', 'b'] });
  for (const [k, lab] of [['sunniest', t('Sunniest day')], ['hottest', t('Hottest day')], ['coldest', t('Coldest day')], ['mostExpensive', t('Most expensive day')]]) if (s[k]) io.dim(lab + ': ' + DATES[s[k].i] + ' (' + nfx(s[k].value, 1) + ')');
}
function registerTerminal() {
  if (!app.terminal || !app.terminal.register) return;
  app.terminal.register({ name: 'year', summary: t('The year overview: heat maps of the simulated year'), usage: 'year [open|close|summary|compute [tmy|y2025|off]|channels|top <channel> [n]|bottom <channel> [n]]', group: 'Page',
    complete: args => (args.length <= 1 ? ['open', 'close', 'summary', 'compute', 'channels', 'top', 'bottom'] : args[0] === 'compute' ? ['tmy', 'y2025', 'off'] : Y.channelList().map(d => d.id)),
    async run(args, io) {
      const a = (args || []).filter(Boolean), sub = a[0] || 'open';
      if (sub === 'open') { await app.yearview.open(); printSummary(io); return true; }
      if (sub === 'close') { close(); return true; }
      if (sub === 'summary') { printSummary(io); return true; }
      if (sub === 'compute') { io.dim(t('Computing…')); const r = await Y.compute({ source: a[1], force: a[2] === 'force' }); io.text(r.state + (r.complete ? '' : ' (' + t('not complete') + ')')); printSummary(io); return true; }
      if (sub === 'channels') { io.table(['id', t('Data channel'), t('Unit'), t('Year')], Y.channelList().map(d => { const g = Y.aggregate(d.id); return { id: d.id, n: d.label, u: d.unit, y: g && fin(g.year) ? nfx(g.year, d.decimals) : '–' }; }), { keys: ['id', 'n', 'u', 'y'], page: 60 }); return true; }
      if (sub === 'top' || sub === 'bottom') { const id = a[1]; if (!Y.channelDef(id)) throw new Error(t('No channel "{id}". Try: year channels', { id })); const d = Y.channelDef(id); io.table([t('Day'), d.label], Y.find(id, sub, +a[2] || 5).map(f => ({ d: f.date, v: vtext(d, f.value) })), { keys: ['d', 'v'] }); return true; }
      throw new Error(t('Unknown: year {sub}', { sub }));
    } });
}
function enTabButton() {
  // the Energy tab is built when the model has loaded: look for its CSV button a few times after the tab opens, then give up
  const add = () => { const p = document.getElementById('tp-energy'), csv = p && p.querySelector('#enCsvY'); if (!p) return true; if (p.querySelector('#enYear')) return true; if (!csv) return false; const b = document.createElement('button'); b.className = 'btn sm'; b.type = 'button'; b.id = 'enYear'; b.textContent = t('Year overview'); b.onclick = () => open(); csv.after(b); return true; };
  const seek = () => { let n = 0; const tick = () => { if (add() || ++n > 40) return; setTimeout(tick, 250); }; tick(); };
  app.on('tab', e => { if (e && e.tab === 'energy') seek(); });
  if (app.shell && app.shell.state().bottom === 'energy') seek();
}
export function yearTools() {
  const need = () => { const e = Y.entry(); if (!e) throw new Error('No year computed yet. Call compute_year first (or open the year overview).'); return e; };
  return [
    { name: 'get_year_summary', description: 'The year overview of the simulated year: key figures (production, consumption, import, export, bill in the three cases, heat demand, overheating hours, frost days, the extreme days) and the 12 monthly values of every channel, for the active weather source. Weather channels are data; everything else is simulated.', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
      execute: async () => { if (!Y.entry()) await Y.compute({}); const e = need(), d = Y.dataOut({ values: false }), months = Object.fromEntries(Object.entries(d.channels).map(([k, c]) => [k, { label: c.label, unit: c.unit, aggregate: c.aggregate, monthly: c.monthly, year: c.year }])); return { summary: Y.summary(), source: e.source, attribution: e.meta.attribution, progress: Y.progress(), channels: months }; } },
    { name: 'get_year_channel', description: 'The 365 daily values of one year-overview channel (id from get_year_summary), with its unit and monthly and year aggregate. Days run from 1 January.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, annotations: { readOnlyHint: true },
      execute: async ({ id }) => { if (!Y.entry()) await Y.compute({}); const c = app.yearview.channel(id); if (!c) throw new Error('No channel "' + id + '". Channels: ' + Y.channelList().map(d => d.id).join(', ')); return c; } },
    { name: 'find_days', description: 'The n highest or lowest days of a year-overview channel, with their dates and values.', inputSchema: { type: 'object', properties: { channel: { type: 'string' }, which: { type: 'string', enum: ['top', 'bottom'] }, n: { type: 'number' } }, required: ['channel'] }, annotations: { readOnlyHint: true },
      execute: async ({ channel, which = 'top', n = 5 }) => { if (!Y.entry()) await Y.compute({}); if (!Y.channelDef(channel)) throw new Error('No channel "' + channel + '".'); return Y.find(channel, which === 'bottom' ? 'bottom' : 'top', Math.min(30, n)); } },
    { name: 'compute_year', description: 'Compute the year overview on the active weather source (or source: tmy, y2025, off). A year takes about 15 seconds for the energy channels, then the thermal model runs a day at a time in the background.', inputSchema: { type: 'object', properties: { source: { type: 'string', enum: ['tmy', 'y2025', 'off'] }, thermalDays: { type: 'number' } } }, annotations: { readOnlyHint: false },
      execute: async ({ source, thermalDays }) => { const r = await Y.compute({ source, thermalDays }); return { state: r.state, complete: r.complete, progress: Y.progress() }; } },
  ];
}

export function initYearview() {
  if (app.registerReset) app.registerReset('view', () => { if (!isOpenNow) return false; close(); return 'year overview'; }, 'year overview', () => isOpenNow);
  build(); const api = Y.createApi(); Y.watch();
  Object.assign(api, { open, close, isOpen: () => isOpenNow, compute: o => compute(o), recompute, selectDay: i => { if (!isOpenNow) return false; selectDay(i, false); return true; }, goToDay, cellColour: (id, i) => Y.colourFor(id, i), tools: yearTools, element: () => sheet, state: () => ({ open: isOpenNow, hover: S.hover, selected: S.sel, range: S.range, layout: YV().layout, channels: chosenIds() }) });
  app.yearview = api;
  defineCommands([{ id: 'year.open', title: 'Year overview', group: 'Simulate', keys: 'G Y', enabled: () => (app.weather || (app.systems && app.systems.energy) ? false : t('needs the weather layer or the energy section')), run: () => open() }, { id: 'year.close', title: 'Close the year overview', group: 'Simulate', enabled: () => (isOpenNow ? false : t('the year overview is not open')), run: () => close() }]);
  registerTerminal(); enTabButton();
  return api;
}
