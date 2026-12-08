// The Energy tab of the bottom panel: what the house takes from the sun, the battery and the grid now, over a day, over a year, and what the bill
// would be (energy.js has the model, no DOM). Plain SVG, the look of the readings cards; it works in the bottom panel and in the right dock.
// The "what if" controls change the model's parameters, never the data: they are boxed apart and each one that differs from the data is listed.
import { app } from './app.js';
import { t, fmtNum, fmtDate, L } from './i18n.js';
import { esc, $ } from './shared.js';

const C = { shade: '#c2410c', mis: '#7c3aed', pv: '#e8a317', bat: '#2a9d78', imp: '#d4574f', exp: '#3b82d6', load: 'var(--ink)', soc: '#7a5ccf', grid: 'var(--line)', txt: 'var(--dim)' };
const nf = (v, d = 1) => fmtNum(+v, { minimumFractionDigits: d, maximumFractionDigits: d });
const kw = w => nf(w / 1000, Math.abs(w) < 100 ? 2 : 1);
const eur = v => fmtNum(+v, { style: 'currency', currency: 'EUR' });
const kwh = v => nf(v, 1) + ' kWh';
const pct = v => nf(v, 0) + ' %';
const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, i, 1)));
const monthShort = i => fmtDate(MONTHS[i], { month: 'short', timeZone: 'UTC' });
const monthLong = i => fmtDate(MONTHS[i], { month: 'long', timeZone: 'UTC' });
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const CSS = `
.en{display:flex;flex-direction:column;height:100%;min-height:0}
.en-body{flex:1;min-height:0;overflow:auto;padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3)}
.en h4{margin:0 0 6px;font-size:var(--fs-xs);font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
.en-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:var(--sp-3)}
.en-card{background:var(--s1);border:1px solid var(--line);border-radius:var(--r2);padding:var(--sp-3);min-width:0}
.en-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.en-tile{background:var(--s2);border:1px solid var(--line);border-radius:var(--r2);padding:8px 10px;min-width:0}
.en-tile .l{font-size:var(--fs-xs);color:var(--dim);letter-spacing:.04em;text-transform:uppercase;display:flex;gap:6px;align-items:center}
.en-tile .l i{width:9px;height:9px;border-radius:50%;display:inline-block;flex:none}
.en-tile .v{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.25} .en-tile .v small{font-size:var(--fs-sm);font-weight:500;color:var(--ink2)}
.en-tile .s{font-size:var(--fs-xs);color:var(--ink2);min-height:16px}
.en-bar{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--line);flex:none;font-size:var(--fs-sm)}
.en-bar .grow{flex:1}
.en-flow svg{width:100%;height:auto;max-height:230px;display:block}
.en-flow .nd{fill:var(--s2);stroke:var(--line2)} .en-flow text{fill:var(--ink);font-size:11px;font-family:inherit} .en-flow .val{fill:var(--ink);font-size:10.5px;font-variant-numeric:tabular-nums;paint-order:stroke;stroke:var(--s1);stroke-width:3px}
.en-flow .ln{fill:none;stroke-linecap:round;opacity:.9} .en-flow .dash{fill:none;stroke:var(--s1);stroke-width:1.6;stroke-dasharray:1 9;stroke-linecap:round;opacity:.9}
.en-anim .en-flow .dash{animation:enflow 1.1s linear infinite} @keyframes enflow{to{stroke-dashoffset:-20}}
@media (prefers-reduced-motion:reduce){.en-anim .en-flow .dash{animation:none}}
.en-chart svg{width:100%;display:block;overflow:visible} .en-chart text{fill:var(--dim);font-size:10.5px;font-family:inherit;font-variant-numeric:tabular-nums}
.en-chart .ax{stroke:var(--line);stroke-width:1} .en-chart .zero{stroke:var(--line2)} .en-chart .now{stroke:var(--c-sel);stroke-width:1.2;stroke-dasharray:4 3}
.en-leg{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:var(--fs-xs);color:var(--ink2);margin-top:4px} .en-leg i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.en-tab{width:100%;border-collapse:collapse;font-size:var(--fs-xs);font-variant-numeric:tabular-nums} .en-tab th{text-align:right;padding:3px 6px;color:var(--ink2);border-bottom:1px solid var(--line);font-weight:600;white-space:nowrap} .en-tab td{text-align:right;padding:2px 6px;border-bottom:1px solid var(--line)} .en-tab th:first-child,.en-tab td:first-child{text-align:left}
.en-wrap{overflow:auto;max-height:260px}
.en-if{border:1px dashed var(--line2);border-radius:var(--r2);padding:var(--sp-3);background:transparent}
.en-if .row{justify-content:flex-start;display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap;margin:6px 0;font-size:var(--fs-sm)} .en-if .row>span:first-child{min-width:128px;color:var(--ink2)}
.en-if .inp.n{width:78px}
.en-chip{display:inline-block;font-size:var(--fs-xs);padding:1px 8px;border-radius:99px;border:1px solid var(--warn);color:var(--ink);margin:2px 4px 2px 0}
.en-banner{border:1px solid var(--warn);background:var(--s2);border-radius:var(--r2);padding:8px 10px;font-size:var(--fs-sm)} .en-banner.bad{border-color:var(--bad)}
.en-cases{width:100%;border-collapse:collapse;font-size:var(--fs-sm);font-variant-numeric:tabular-nums} .en-cases th{font-size:var(--fs-xs);color:var(--dim);font-weight:600;text-align:right;padding:3px 6px} .en-cases td{text-align:right;padding:3px 6px;border-top:1px solid var(--line)} .en-cases th:first-child,.en-cases td:first-child{text-align:left;color:var(--ink2)} .en-cases td.b{font-weight:600}
.en-sm{font-size:var(--fs-xs);color:var(--dim);line-height:1.5}
.en-ctl{display:flex;flex-wrap:wrap;gap:6px var(--sp-3);align-items:center;margin-bottom:8px;font-size:var(--fs-sm)} .en-ctl>.l{color:var(--ink2)}
.segb[disabled]{opacity:.45;cursor:not-allowed}
.en-arr{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:var(--sp-3);align-items:start}
.en-ctl .seg,.en-if .seg{flex-wrap:wrap;max-width:100%} .en-ctl .segb,.en-if .segb{white-space:nowrap}
.en-sch svg{width:100%;height:auto;display:block;max-width:520px} .en-sch text{fill:var(--ink);font-size:8.5px;font-family:inherit;font-variant-numeric:tabular-nums;pointer-events:none}
.en-str{display:flex;flex-direction:column;gap:6px;font-size:var(--fs-sm)} .en-str .s{border-left:4px solid var(--line2);padding:3px 8px;background:var(--s2);border-radius:var(--r2);min-width:0} .en-str .s .m{color:var(--ink2);font-size:var(--fs-xs)}
.en-curves{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,230px));gap:8px 14px;margin-top:8px} .en-curves figure{margin:0;min-width:0} .en-curves figcaption{font-size:var(--fs-xs);color:var(--dim)} .en-curves svg{width:100%;height:auto;display:block}
.en-curves text{fill:var(--dim);font-size:8px;font-family:inherit;font-variant-numeric:tabular-nums} .en-curves .ax{stroke:var(--line);stroke-width:1} .en-curves .cv{fill:none;stroke-width:1.6} .en-curves .pw{fill:none;stroke:#9a6a00;stroke-width:1;stroke-dasharray:3 2}
.en details.as>summary{cursor:pointer;font-size:var(--fs-sm);color:var(--ink2);min-height:28px;display:flex;align-items:center}
.en details.as li{margin:4px 0;font-size:var(--fs-xs);color:var(--ink2)} .en details.as ul{margin:6px 0 0;padding-left:18px}
`;

export function initEnergyUi(svc, en) {
  const root = $('tp-energy'); if (!root) { console.warn('[building] no #tp-energy in the page'); return; }
  const E = en.data, sun = app.sun, inv = E.inverter, bat = E.battery, A = E.pv.arrays[0];
  const style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
  const S = id => $(id);
  const strs = en.strings;
  root.innerHTML = `<div class="en">
    <div class="en-bar"><b>${esc(t('Energy'))}</b><span class="muted" id="enSub"></span><span class="grow"></span>
      <label class="opt" style="min-height:0"><input type="checkbox" id="enTint"> ${esc(t('Colour the panels by sun now'))}</label>
      <button class="btn sm" type="button" id="enShow">${esc(t('Show the array'))}</button>
      <button class="btn sm" type="button" id="enCsvD">${esc(t('Day CSV'))}</button><button class="btn sm" type="button" id="enCsvY">${esc(t('Year CSV'))}</button></div>
    <div class="en-body" id="enBody">
      <div id="enBanner"></div>
      <section aria-labelledby="enH1"><h4 id="enH1">${esc(t('Now'))}</h4>
        <div class="en-grid"><div class="en-card"><div class="en-tiles" id="enTiles"></div><div class="en-sm" id="enNowNote" style="margin-top:8px"></div></div><div class="en-card en-flow" id="enFlow"></div></div></section>
      <section aria-labelledby="enHA"><h4 id="enHA">${esc(t('Array'))}</h4>
        <div class="en-card" id="enArray"><div class="en-ctl" id="enArrCtl"></div><div class="en-sm" id="enArrNote" style="margin-bottom:8px"></div>
          <div class="en-arr"><div class="en-sch" id="enArrSch"></div><div class="en-str" id="enArrStr"></div></div>
          <div class="en-curves" id="enArrCurves"></div><div class="en-leg" id="enArrLeg"></div>
          <div id="enCmp" style="margin-top:10px"></div></div></section>
      <section aria-labelledby="enH2"><h4 id="enH2">${esc(t('Day'))}</h4>
        <div class="en-card"><div class="en-bar" style="border:0;padding:0 0 8px"><input type="date" id="enDate" class="inp" aria-label="${esc(t('Date'))}"><button class="btn sm" type="button" data-d="06-21">${esc(t('21 June'))}</button><button class="btn sm" type="button" data-d="12-21">${esc(t('21 December'))}</button>
          <span class="grow"></span><span class="seg" role="group" aria-label="${esc(t('Chart or table'))}"><button class="segb on" type="button" data-v="chart">${esc(t('Chart'))}</button><button class="segb" type="button" data-v="table">${esc(t('Table'))}</button></span></div>
          <div id="enDayChart" class="en-chart"></div><div id="enDayTable" class="en-wrap" hidden></div><div class="en-sm" id="enDayNote" style="margin-top:6px"></div></div></section>
      <section aria-labelledby="enH3"><h4 id="enH3">${esc(t('Year'))}</h4>
        <div class="en-grid"><div class="en-card"><div id="enYearChart" class="en-chart"></div><div id="enBillChart" class="en-chart" style="margin-top:10px"></div></div>
        <div class="en-card"><div class="en-tiles" id="enYearTiles"></div><div id="enCases" style="margin-top:10px"></div><div class="en-sm" id="enYearNote" style="margin-top:8px"></div></div></div></section>
      <section aria-labelledby="enH4"><h4 id="enH4">${esc(t('What if'))}</h4><div class="en-if" id="enIf"></div></section>
      <section aria-labelledby="enHG" id="enGasSec" hidden><h4 id="enHG">${esc(t('Propane (gas hob)'))}</h4><div class="en-card" id="enGas"></div></section>
      <details class="as" id="enAs"><summary>${esc(t('Assumptions'))}</summary><div class="en-sm" id="enAsNote"></div><ul id="enAsList"></ul></details>
    </div></div>`;

  // ---------- helpers ----------
  const visible = () => { try { return app.shell.state().bottom === 'energy' && root.clientWidth > 0; } catch { return root.clientWidth > 0; } };
  const nm = x => L(x);
  const svg = (w, h, inner, label) => `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(label)}">${inner}</svg>`;
  const hh = h => en.hhmm(h);
  function niceMax(v) { const p = Math.pow(10, Math.floor(Math.log10(Math.max(v, 1e-9)))), m = v / p; return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(x => m <= x + 1e-9) || 10) * p; }

  // ---------- now: tiles, power flow ----------
  function drawNow(c) {
    const pvMax = A.peakKw * 1000, mode = c.batteryW > 5 ? t('charging') : c.batteryW < -5 ? t('discharging') : t('idle'), g = c.gridW;
    const tile = (col, label, val, unit, sub) => `<div class="en-tile"><div class="l"><i style="background:${col}"></i>${esc(label)}</div><div class="v">${val} <small>${esc(unit)}</small></div><div class="s">${sub}</div></div>`;
    S('enTiles').innerHTML =
      tile(C.pv, t('Solar'), kw(c.pvW), 'kW', esc(t('{p} % of {k} kWp', { p: nf(100 * c.pvW / pvMax, 0), k: nf(A.peakKw, 2) }))) +
      tile('var(--ink2)', t('House'), kw(c.loadW), 'kW', esc(t('{d} kWh today', { d: nf(c.day.totals.consumptionKwh, 1) }))) +
      tile(C.bat, t('Battery'), nf(c.socPct, 0), '%', esc(mode + (Math.abs(c.batteryW) > 5 ? ' · ' + kw(Math.abs(c.batteryW)) + ' kW' : '') + ' · ' + nf(c.socPct / 100 * bat.nominalKwh * en.params().batteryScale, 1) + ' kWh')) +
      tile(g >= 0 ? C.imp : C.exp, t('Grid'), kw(Math.abs(g)), 'kW', esc(Math.abs(g) < 5 ? t('no exchange') : g > 0 ? t('importing') : t('exporting')));
    const note = []; if (c.outage) note.push(t('No supply at the house: the street connection is cut, so nothing runs, the solar panels and the battery included (grid-tied, no backup).'));
    S('enNowNote').textContent = c.outage ? note[0] : t('At {time} on {date}. Typical-day figures from the model, not a measurement.', { time: hh(c.time), date: fmtDate(new Date(c.date + 'T12:00:00Z'), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) });
    drawFlow(c);
  }
  function drawFlow(c) {
    const day = c.day, S_ = day.series, hmin = c.time, at = a => { const x = clamp(hmin / en.DT - 0.5, 0, en.NS - 1), i = Math.floor(x), j = Math.min(en.NS - 1, i + 1), f = x - i; return a[i] * (1 - f) + a[j] * f; };
    const pv = c.pvW, toLoad = at(S_.toLoadW), ch = at(S_.chargeW), dis = at(S_.dischargeW), ex = at(S_.exportW), im = at(S_.importW), tohouse = toLoad + dis;
    const N = { pv: [52, 36], inv: [180, 36], bat: [308, 36], house: [180, 152], grid: [52, 152] };
    const wd = w => (w < 5 ? 1.2 : 2 + 7 * Math.min(1, w / 6000));
    const arrow = (a, b, w, col, lab, rev) => {
      const [x0, y0] = rev ? b : a, [x1, y1] = rev ? a : b, on = w >= 5, dx = x1 - x0, dy = y1 - y0, L_ = Math.hypot(dx, dy), ux = dx / L_, uy = dy / L_, pad = 30, sx = x0 + ux * pad, sy = y0 + uy * pad, ex_ = x1 - ux * pad, ey = y1 - uy * pad;
      const mx = (sx + ex_) / 2, my = (sy + ey) / 2;
      return `<line class="ln" x1="${sx}" y1="${sy}" x2="${ex_}" y2="${ey}" stroke="${on ? col : 'var(--line2)'}" stroke-width="${wd(w)}" ${on ? '' : 'stroke-dasharray="2 4"'}/>` +
        (on ? `<line class="dash" x1="${sx}" y1="${sy}" x2="${ex_}" y2="${ey}"/><path d="M${ex_ + ux * 7} ${ey + uy * 7} l${-ux * 9 - uy * 5} ${-uy * 9 + ux * 5} l0 0 M${ex_ + ux * 7} ${ey + uy * 7} l${-ux * 9 + uy * 5} ${-uy * 9 - ux * 5}" stroke="${col}" stroke-width="2" fill="none" stroke-linecap="round"/>` : '') +
        (on ? `<text class="val" x="${mx + (Math.abs(uy) > 0.5 ? 8 : 0)}" y="${my - (Math.abs(uy) > 0.5 ? 0 : 6)}" text-anchor="${Math.abs(uy) > 0.5 ? 'start' : 'middle'}">${kw(w)} kW</text>` : '');
    };
    const node = (k, label, col) => `<rect class="nd" x="${N[k][0] - 30}" y="${N[k][1] - 15}" width="60" height="30" rx="7" style="${col ? 'stroke:' + col : ''}"/><text x="${N[k][0]}" y="${N[k][1] + 4}" text-anchor="middle"${label.length > 9 ? ' textLength="54" lengthAdjust="spacingAndGlyphs"' : ''}>${esc(label)}</text>`;   // a long word ("Wechselrichter") is squeezed into its box
    const inner = arrow(N.pv, N.inv, pv, C.pv) + arrow(N.inv, N.bat, Math.max(ch, dis), C.bat, '', dis > ch) + arrow(N.inv, N.house, tohouse, C.pv) + arrow(N.inv, N.grid, ex, C.exp) + arrow(N.grid, N.house, im, C.imp) +
      node('pv', t('Solar'), C.pv) + node('inv', t('Inverter'), '') + node('bat', t('Battery'), C.bat) + node('house', t('House'), '') + node('grid', t('Grid'), g_(c));
    S('enFlow').innerHTML = svg(360, 190, inner, t('Power flow now: solar {a} kW, house {b} kW, battery {c} kW, grid {d} kW', { a: kw(c.pvW), b: kw(c.loadW), c: kw(c.batteryW), d: kw(c.gridW) }));
    root.classList.toggle('en-anim', animOn());
  }
  const g_ = c => (c.gridW < -5 ? C.exp : c.gridW > 5 ? C.imp : '');
  const animOn = () => { try { return svc.isFlowAnimation() && visible() && !matchMedia('(prefers-reduced-motion: reduce)').matches && (!app.scenery || app.scenery.get().animate); } catch { return false; } };

  // ---------- the day ----------
  let dayView = 'chart', lastDay = null;
  function drawDay(day, c) {
    lastDay = day; const w = Math.max(280, Math.floor(S('enDayChart').clientWidth || root.clientWidth - 40)), narrow = w < 420, h = narrow ? 210 : 250, L0 = 38, R0 = 8, T0 = 16, B0 = 20, ser = day.series;
    const pos = new Float32Array(en.NS), neg = new Float32Array(en.NS); let mp = 0, mn = 0;
    for (let s = 0; s < en.NS; s++) { pos[s] = Math.max(ser.loadW[s], ser.pvW[s] + ser.lossShadeW[s] + ser.lossMismatchW[s]); neg[s] = ser.chargeW[s] + ser.exportW[s]; mp = Math.max(mp, pos[s]); mn = Math.max(mn, neg[s]); }
    const top = niceMax(Math.max(mp, 1000) / 1000) * 1000, bot = mn > 200 ? niceMax(mn / 1000) * 1000 : 0, x = hr => L0 + (w - L0 - R0) * hr / 24, y = v => T0 + (h - T0 - B0) * (top - v) / (top + bot);
    let g = '';
    const step = top / 1000 > 6 ? 2000 : top / 1000 > 2.5 ? 1000 : 500;
    for (let v = -Math.floor(bot / step) * step; v <= top + 1; v += step) g += `<line class="ax" x1="${L0}" x2="${w - R0}" y1="${y(v)}" y2="${y(v)}"/><text x="${L0 - 5}" y="${y(v) + 3.5}" text-anchor="end">${nf(v / 1000, step < 1000 ? 1 : 0)}</text>`;
    for (let hr = 0; hr <= 24; hr += narrow ? 6 : 3) g += `<text x="${x(hr)}" y="${h - 5}" text-anchor="middle">${String(hr).padStart(2, '0')}:00</text>`;
    g += `<text x="2" y="9" style="text-anchor:start">kW</text>`;
    const band = (lo, hi, col, op = 0.9) => { // area between two arrays, step by step
      let p = ''; for (let s = 0; s < en.NS; s++) p += `${s ? 'L' : 'M'}${x(s * en.DT)} ${y(hi[s])}L${x((s + 1) * en.DT)} ${y(hi[s])}`;
      for (let s = en.NS - 1; s >= 0; s--) p += `L${x((s + 1) * en.DT)} ${y(lo[s])}L${x(s * en.DT)} ${y(lo[s])}`; return `<path d="${p}Z" fill="${col}" fill-opacity="${op}"/>`; };
    const z = new Float32Array(en.NS), a1 = Float32Array.from(ser.toLoadW), a2 = Float32Array.from(ser.toLoadW, (v, s) => v + ser.dischargeW[s]), a3 = Float32Array.from(a2, (v, s) => v + ser.importW[s]);
    const n1 = Float32Array.from(ser.chargeW, v => -v), n2 = Float32Array.from(ser.chargeW, (v, s) => -v - ser.exportW[s]);
    g += band(z, a1, C.pv) + band(a1, a2, C.bat) + band(a2, a3, C.imp);
    g += band(n1, z, C.bat, 0.55) + band(n2, n1, C.exp, 0.8);
    // what the shade took: the direct shade (the potential of the modules at their own maximum power point under what the trees leave), then what the wiring loses on top of that
    const lsh = Float32Array.from(ser.pvW, (v, s) => v + ser.lossShadeW[s]), lmi = Float32Array.from(lsh, (v, s) => v + ser.lossMismatchW[s]), hasLoss = day.shadeLossKwh > 0.005 || day.mismatchKwh > 0.005;
    if (hasLoss) g += `<defs><pattern id="enHS" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="${C.shade}" fill-opacity=".16"/><line x1="0" y1="0" x2="0" y2="5" stroke="${C.shade}" stroke-width="1.4"/></pattern><pattern id="enHM" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><rect width="5" height="5" fill="${C.mis}" fill-opacity=".16"/><line x1="0" y1="0" x2="0" y2="5" stroke="${C.mis}" stroke-width="1.4"/></pattern></defs>` + band(ser.pvW, lsh, 'url(#enHS)', 1) + band(lsh, lmi, 'url(#enHM)', 1);
    const line = (arr, col, wd, dash) => { let p = ''; for (let s = 0; s < en.NS; s++) p += `${s ? 'L' : 'M'}${x((s + 0.5) * en.DT)} ${y(arr[s])}`; return `<path d="${p}" fill="none" stroke="${col}" stroke-width="${wd}" ${dash ? `stroke-dasharray="${dash}"` : ''}/>`; };
    g += line(ser.pvW, '#9a6a00', 1.4, '3 2') + line(ser.loadW, 'var(--ink)', 1.6);
    g += `<line class="zero" x1="${L0}" x2="${w - R0}" y1="${y(0)}" y2="${y(0)}"/><line class="now" id="enNowLine" x1="${x(c.time)}" x2="${x(c.time)}" y1="${T0}" y2="${h - B0}"/>`;
    S('enDayChart').innerHTML = svg(w, h, g, t('Day {date}: production, consumption, battery and grid over 24 hours', { date: day.date })) +
      // the state of charge, a second axis on its own strip
      (() => { const h2 = 70, y2 = v => 6 + (h2 - 6 - 16) * (100 - v) / 100; let p = ''; for (let s = 0; s < en.NS; s++) p += `${s ? 'L' : 'M'}${x((s + 0.5) * en.DT)} ${y2(ser.socPct[s])}`;
        const has = en.params().batteryScale > 0 && day.batteryConnected;
        const inner = [0, 50, 100].map(v => `<line class="ax" x1="${L0}" x2="${w - R0}" y1="${y2(v)}" y2="${y2(v)}"/><text x="${L0 - 5}" y="${y2(v) + 3.5}" text-anchor="end">${v}</text>`).join('') + `<text x="2" y="9" style="text-anchor:start">%</text>` +
          (has ? `<path d="${p}L${x(24)} ${y2(0)}L${x(0)} ${y2(0)}Z" fill="${C.soc}" fill-opacity=".18"/><path d="${p}" fill="none" stroke="${C.soc}" stroke-width="1.6"/>` : `<text x="${(L0 + w) / 2}" y="${h2 / 2}" text-anchor="middle">${esc(t('no battery'))}</text>`) + `<line class="now" id="enNowLine2" x1="${x(c.time)}" x2="${x(c.time)}" y1="4" y2="${h2 - 16}"/>`;
        return svg(w, h2, inner, t('Battery state of charge over the day')); })() +
      `<div class="en-leg"><span><i style="background:${C.pv}"></i>${esc(t('solar to the house'))}</span><span><i style="background:${C.bat}"></i>${esc(t('battery'))}</span><span><i style="background:${C.imp}"></i>${esc(t('from the grid'))}</span><span><i style="background:${C.exp}"></i>${esc(t('to the grid'))}</span><span><i style="background:${C.soc}"></i>${esc(t('battery charge (below)'))}</span><span>━ ${esc(t('house'))}</span><span>┅ ${esc(t('solar total'))}</span>${day.shadeLossKwh > 0.005 ? `<span><i style="background:${C.shade}"></i>${esc(t('lost to shade'))}</span>` : ''}${day.mismatchKwh > 0.005 ? `<span><i style="background:${C.mis}"></i>${esc(t('lost to mismatch in the wiring'))}</span>` : ''}</div>`;
    const cv = S('enDayChart'); cv.onclick = e => { const svgEl = cv.querySelector('svg'); if (!svgEl) return; const r = svgEl.getBoundingClientRect(), hr = ((e.clientX - r.left) / r.width * w - L0) / (w - L0 - R0) * 24; if (hr >= 0 && hr <= 24) sun.set({ time: Math.min(24, hr) }); };
    cv._geom = { x: x(0), w, L0, R0 };
    // table
    let rows = ''; const hk = (a, hr) => { let s = 0; for (let k = 0; k < 4; k++) s += a[hr * 4 + k]; return s * en.DT / 1000; };
    for (let hr = 0; hr < 24; hr++) rows += `<tr><td>${String(hr).padStart(2, '0')}:00</td><td>${nf(hk(ser.pvW, hr), 2)}</td><td>${nf(hk(ser.loadW, hr), 2)}</td><td>${nf(hk(ser.toLoadW, hr), 2)}</td><td>${nf(hk(ser.dischargeW, hr), 2)}</td><td>${nf(hk(ser.importW, hr), 2)}</td><td>${nf(hk(ser.chargeW, hr), 2)}</td><td>${nf(hk(ser.exportW, hr), 2)}</td><td>${nf(ser.socPct[hr * 4 + 3], 0)}</td></tr>`;
    const T = day.totals; rows += `<tr><td><b>${esc(t('Total'))}</b></td><td><b>${nf(T.productionKwh, 1)}</b></td><td><b>${nf(T.consumptionKwh, 1)}</b></td><td><b>${nf(T.selfConsumedKwh, 1)}</b></td><td><b>${nf(T.fromBatteryKwh, 1)}</b></td><td><b>${nf(T.importedKwh, 1)}</b></td><td><b>${nf(T.toBatteryKwh, 1)}</b></td><td><b>${nf(T.exportedKwh, 1)}</b></td><td></td></tr>`;
    S('enDayTable').innerHTML = `<table class="en-tab"><caption class="sr">${esc(t('Energy per hour, kWh'))}</caption><thead><tr><th>${esc(t('Hour'))}</th><th>${esc(t('Solar'))}</th><th>${esc(t('House'))}</th><th>${esc(t('Solar to house'))}</th><th>${esc(t('Battery to house'))}</th><th>${esc(t('From grid'))}</th><th>${esc(t('To battery'))}</th><th>${esc(t('To grid'))}</th><th>${esc(t('Charge %'))}</th></tr></thead><tbody>${rows}</tbody></table>`;
    S('enDayNote').innerHTML = esc(t('{prod} kWh from the sun, {cons} kWh used, {self} % of the solar energy used in the house, {aut} % of the use covered without the grid, bill for the day {bill}. Energy in kWh per hour in the table.', { prod: nf(T.productionKwh, 1), cons: nf(T.consumptionKwh, 1), self: nf(T.selfConsumptionPct, 0), aut: nf(T.autarkyPct, 0), bill: eur(T.bill.total) })) + (day.usedThermalRun ? ' ' + esc(t('The heat pump follows the thermal model\'s run for this day.')) : ' ' + esc(t('The heat pump follows the degree-day line of the data.'))) + (day.shadeLossKwh > 0.005 || day.mismatchKwh > 0.005 ? ' ' + esc(t('Shade took {a} kWh from the panels today (direct), the wiring lost {b} kWh more (mismatch); bypass diodes conducted {h} substring-hours.', { a: nf(day.shadeLossKwh, 2), b: nf(day.mismatchKwh, 2), h: nf(day.pv.bypassSubHours, 1) })) : '') + ' ' + esc(t('Computed in {ms} ms.', { ms: nf(day.ms, 0) }));
    S('enDate').value = day.date;
  }
  function moveNow(c) {
    const cv = S('enDayChart'), g = cv._geom; if (!g) return; const xx = g.L0 + (g.w - g.L0 - g.R0) * c.time / 24;
    for (const id of ['enNowLine', 'enNowLine2']) { const l = S(id); if (l) { l.setAttribute('x1', xx); l.setAttribute('x2', xx); } }
  }

  // ---------- the year ----------
  let year = null, yearStale = true;
  function drawYear() {
    year = en.runYear({ _store: true }); yearStale = false;
    const w = Math.max(280, Math.floor(S('enYearChart').clientWidth || 340)), narrow = w < 420, h = 220, L0 = 40, R0 = 6, T0 = 16, B0 = 20, M = year.months;
    const mx = niceMax(Math.max(...M.map(m => Math.max(m.productionKwh, m.consumptionKwh))) / 100) * 100, x0 = m => L0 + (w - L0 - R0) * m / 12, bw = (w - L0 - R0) / 12 * 0.4, y = v => T0 + (h - T0 - B0) * (mx - v) / mx;
    let g = ''; const st = mx > 1200 ? 500 : mx > 600 ? 200 : 100;
    for (let v = 0; v <= mx; v += st) g += `<line class="ax" x1="${L0}" x2="${w - R0}" y1="${y(v)}" y2="${y(v)}"/><text x="${L0 - 5}" y="${y(v) + 3.5}" text-anchor="end">${fmtNum(v)}</text>`;
    g += `<text x="2" y="9" style="text-anchor:start">kWh</text>`;
    const stack = (xx, parts) => { let acc = 0, out = ''; for (const [v, col] of parts) { if (v > 0) out += `<rect x="${xx}" y="${y(acc + v)}" width="${bw}" height="${Math.max(0, y(acc) - y(acc + v))}" fill="${col}"/>`; acc += v; } return out; };
    M.forEach((m, i) => {
      const xx = x0(i) + (w - L0 - R0) / 12 * 0.08;
      g += stack(xx, [[m.selfConsumedKwh, C.pv], [m.toBatteryKwh, C.bat], [m.exportedKwh + m.curtailedKwh, C.exp]]);
      g += stack(xx + bw + 1.5, [[m.selfConsumedKwh, C.pv], [m.fromBatteryKwh, C.bat], [m.importedKwh, C.imp]]);
      g += `<text x="${x0(i) + (w - L0 - R0) / 24}" y="${h - 5}" text-anchor="middle">${esc(narrow ? monthShort(i).slice(0, 1) : monthShort(i))}</text>`;
    });
    S('enYearChart').innerHTML = `<div class="en-sm" style="margin-bottom:4px">${esc(t('Per month: left bar solar produced, right bar house used (kWh)'))}</div>` + svg(w, h, g, t('Production and consumption per month')) +
      `<div class="en-leg"><span><i style="background:${C.pv}"></i>${esc(t('solar used directly'))}</span><span><i style="background:${C.bat}"></i>${esc(t('via the battery'))}</span><span><i style="background:${C.exp}"></i>${esc(t('exported'))}</span><span><i style="background:${C.imp}"></i>${esc(t('imported'))}</span></div>`;
    // the bill per month
    const h2 = 130, mb = Math.max(...M.map(m => Math.max(m.billNoPvEur, m.billEur))), top = niceMax(mb / 10) * 10 || 10, yb = v => 16 + (h2 - 16 - 20) * (top - v) / top;
    let b = ''; for (const v of [0, top / 2, top]) b += `<line class="ax" x1="${L0}" x2="${w - R0}" y1="${yb(v)}" y2="${yb(v)}"/><text x="${L0 - 5}" y="${yb(v) + 3.5}" text-anchor="end">${fmtNum(v, { maximumFractionDigits: 0 })}</text>`;
    b += `<text x="2" y="9" style="text-anchor:start">€</text>`;
    M.forEach((m, i) => { const xx = x0(i) + (w - L0 - R0) / 12 * 0.08, vals = [[m.billNoPvEur, 'var(--line2)'], [m.billEur, C.pv]]; vals.forEach(([v, col], k) => { const x1 = xx + k * (bw + 1.5), yy = yb(Math.max(v, 0)), y0 = yb(0); b += `<rect x="${x1}" y="${Math.min(yy, y0)}" width="${bw}" height="${Math.abs(y0 - yy)}" fill="${col}"/>`; }); b += `<text x="${x0(i) + (w - L0 - R0) / 24}" y="${h2 - 5}" text-anchor="middle">${esc(narrow ? monthShort(i).slice(0, 1) : monthShort(i))}</text>`; });
    S('enBillChart').innerHTML = `<div class="en-sm" style="margin-bottom:4px">${esc(t('Bill per month (€): without solar, with the setup chosen'))}</div>` + svg(w, h2, b, t('Electricity bill per month'));
    // totals
    const T = year.totals, d = year.params.tariff === 'tou' ? t('two price bands') : t('flat rate');
    const tile = (col, label, val, sub) => `<div class="en-tile"><div class="l"><i style="background:${col}"></i>${esc(label)}</div><div class="v">${val}</div><div class="s">${sub}</div></div>`;
    S('enYearTiles').innerHTML = tile('var(--line2)', t('Bill without solar'), eur(T.noPv.billEur), esc(t('{k} kWh imported', { k: fmtNum(Math.round(T.noPv.importedKwh)) }))) +
      tile(C.pv, t('Bill with solar'), eur(T.pvOnly.billEur), esc(t('saves {s}', { s: eur(T.noPv.billEur - T.pvOnly.billEur) }))) +
      tile(C.bat, t('Bill with solar and battery'), eur(T.pvBattery.billEur), esc(t('saves {s}', { s: eur(T.noPv.billEur - T.pvBattery.billEur) }))) +
      tile(C.pv, t('Specific yield'), `${fmtNum(Math.round(year.specificYieldKwhPerKwp))} <small>kWh/kWp</small>`, esc(t('{u} without shade from trees', { u: fmtNum(Math.round(year.specificYieldUnshadedKwhPerKwp)) })));
    const row = (label, f, bold) => `<tr><td>${esc(label)}</td>${['noPv', 'pvOnly', 'pvBattery'].map(k => `<td class="${bold ? 'b' : ''}">${f(T[k], k)}</td>`).join('')}</tr>`;
    S('enCases').innerHTML = `<table class="en-cases"><caption class="sr">${esc(t('The year in three set-ups'))}</caption><thead><tr><th></th><th>${esc(t('No solar'))}</th><th>${esc(t('Solar'))}</th><th>${esc(t('Solar + battery'))}</th></tr></thead><tbody>` +
      row(t('Solar produced'), (c, k) => (k === 'noPv' ? '—' : fmtNum(Math.round(c.productionKwh)) + ' kWh')) + row(t('House used'), c => fmtNum(Math.round(c.consumptionKwh)) + ' kWh') +
      row(t('Shading loss'), (c, k) => (k === 'noPv' ? '—' : fmtNum(Math.round(year.shade.lossKwh + year.shade.mismatchKwh)) + ' kWh (' + nf(year.shadingLossPct, 1) + ' %)')) + row(t('of which mismatch'), (c, k) => (k === 'noPv' ? '—' : fmtNum(Math.round(year.shade.mismatchKwh)) + ' kWh (' + nf(year.shade.mismatchPct, 1) + ' %)')) +
      row(t('Imported'), c => fmtNum(Math.round(c.importedKwh)) + ' kWh') + row(t('Exported'), c => fmtNum(Math.round(c.exportedKwh)) + ' kWh') +
      row(t('Self-consumption'), (c, k) => (k === 'noPv' ? '—' : pct(c.selfConsumptionPct))) + row(t('Autarky'), c => pct(c.autarkyPct)) + row(t('Bill'), c => eur(c.billEur), true) + `</tbody></table>`;
    if (year.weather) S('enYearNote').textContent = t('Tariff: {d}, standing charge {s} a year included. Every day of the year with the hours of {w} ({days} days, {g} kWh/m² a year on the horizontal), {n} ms. A simple model, not a yield forecast and not a quote.', { d, s: eur(T.pvBattery.standingEur), w: year.weather.label, days: year.daysRun, g: fmtNum(Math.round(year.annualGhiKwhM2)), n: nf(year.ms, 0) });
    else S('enYearNote').textContent = t('Tariff: {d}, standing charge {s} a year included. One typical day a month times the days of the month, typical climate (Karlsruhe, {g} kWh/m² a year on the horizontal), {n} ms. A simple model, not a yield forecast and not a quote.', { d, s: eur(T.pvBattery.standingEur), g: fmtNum(Math.round(year.annualGhiKwhM2)), n: nf(year.ms, 0) });
    S('enYearNote').textContent += ' ' + t('Bypass diodes conducted {h} substring-hours ({a} hours with at least one).', { h: fmtNum(Math.round(year.shade.diodeSubstringHours)), a: fmtNum(Math.round(year.shade.diodeActiveHours)) });
  }

  // ---------- what if ----------
  function drawIf() {
    const P = en.params(), D = en.defaults(), pr = P.prices;
    const num = (id, v, step = 0.01, min = 0) => `<input class="inp n" type="number" id="${id}" value="${v}" step="${step}" min="${min}" inputmode="decimal">`;
    const bs = [0, 0.5, 1, 2];
    S('enIf').innerHTML = `<p class="en-sm" style="margin:0 0 6px">${esc(t('These change the model, not the building or its data. Each change is listed here; Reset puts the data\'s values back.'))}</p><div id="enChips"></div>
      <div class="row"><span>${esc(t('Solar strings'))}</span>${strs.map(s => `<label class="opt" style="min-height:0"><input type="checkbox" data-str="${esc(s.id)}" ${P.strings[s.id] ? 'checked' : ''}> ${esc(t('String {n}', { n: s.id.replace(/\D+/g, '') }))} <span class="muted">${nf(s.peakW / 1000, 2)} kWp</span></label>`).join('')}</div>
      <div class="row"><span>${esc(t('Wiring'))}</span><span class="seg" role="group" aria-label="${esc(t('Wiring'))}">${wiringSeg(P)}</span></div>
      <div class="row"><span>${esc(t('Strings run along'))}</span><span class="seg" role="group" aria-label="${esc(t('Strings run along'))}">${stringingSeg(P)}</span></div>
      <div class="row"><span>${esc(t('MPPT'))}</span><label class="opt" style="min-height:0"><input type="checkbox" data-mp="mpptGlobal" ${P.mpptGlobal ? 'checked' : ''}> ${esc(t('finds the global maximum (off: only the first, highest-voltage one)'))}</label><label class="opt" style="min-height:0"><input type="checkbox" data-mp="mpptWindow" ${P.mpptWindow ? 'checked' : ''}> ${esc(t('keeps to the inverter\'s voltage window'))}</label><label class="opt" style="min-height:0"><input type="checkbox" data-mp="mpptCurrentLimit" ${P.mpptCurrentLimit ? 'checked' : ''}> ${esc(t('keeps to its {a} A input limit', { a: en.electrical.constants().imaxMppt }))}</label></div>
      <div class="row"><span>${esc(t('Battery size'))}</span><span class="seg" role="group" aria-label="${esc(t('Battery size'))}">${bs.map(v => `<button type="button" class="segb${P.batteryScale === v ? ' on' : ''}" data-bat="${v}">${v === 0 ? esc(t('none')) : nf(v * bat.nominalKwh, v * bat.nominalKwh % 1 ? 1 : 0) + ' kWh'}</button>`).join('')}</span></div>
      <div class="row"><span>${esc(t('Tariff'))}</span><span class="seg" role="group" aria-label="${esc(t('Tariff'))}"><button type="button" class="segb${P.tariff === 'flat' ? ' on' : ''}" data-tar="flat">${esc(t('Flat rate'))}</button><button type="button" class="segb${P.tariff === 'tou' ? ' on' : ''}" data-tar="tou">${esc(t('Two price bands'))}</button></span></div>
      <div class="row"><span>${esc(t('Prices (€ per kWh)'))}</span>${P.tariff === 'tou' ? `<label>${esc(t('day'))} ${num('enPDay', pr.touDay)}</label><label>${esc(t('night'))} ${num('enPNight', pr.touNight)}</label>` : `<label>${esc(t('import'))} ${num('enPImp', pr.importPerKwh)}</label>`}<label>${esc(t('export'))} ${num('enPExp', pr.exportPerKwh)}</label><label>${esc(t('standing, € a month'))} ${num('enPStand', pr.standingPerMonth, 0.5)}</label></div>
      ${app.pool && app.pool.energyDay ? `<div class="row"><span>${esc(t('Swimming pool'))}</span><span class="seg" role="group" aria-label="${esc(t('Swimming pool'))}">${[['season', t('in season')], ['all', t('all year')], ['off', t('off')]].map(([v, l]) => `<button type="button" class="segb${P.pool === v ? ' on' : ''}" data-pool="${v}">${esc(l)}</button>`).join('')}</span><span class="muted">${esc(t('simulated: May to September by default'))}</span></div>` : ''}
      <div class="row"><span>${esc(t('People in the house'))}</span>${num('enPers', P.persons, 1, 1)}<span class="muted">${esc(t('the data assumes {n}', { n: D.persons }))}</span></div>
      <div class="row"><span>${esc(t('Shade'))}</span><label class="opt" style="min-height:0"><input type="checkbox" id="enTrees" ${P.treesShade ? 'checked' : ''}> ${esc(t('Trees shade the solar panels'))}</label><span class="seg" role="group" aria-label="${esc(t('Tree height for the shade'))}">${[['', t('as planted')], ['8', t('trimmed to {h} m', { h: 8 })], ['6', t('trimmed to {h} m', { h: 6 })], ['4', t('trimmed to {h} m', { h: 4 })], ['none', t('none')]].map(([v, l]) => `<button type="button" class="segb${(v === '' && P.treesShade && P.treeHeightM == null) || (v === 'none' && !P.treesShade) || (v !== '' && v !== 'none' && P.treesShade && P.treeHeightM === +v) ? ' on' : ''}" data-tree="${v}">${esc(l)}</button>`).join('')}</span><label class="opt" style="min-height:0"><input type="checkbox" data-mp="skyView" ${P.skyView ? 'checked' : ''}> ${esc(t('Trees also hide part of the sky (diffuse light)'))}</label><label class="opt" style="min-height:0"><input type="checkbox" id="enThermal" ${P.useThermal ? 'checked' : ''}> ${esc(t('Heat demand from the thermal run when there is one for the day'))}</label></div>
      <div class="row"><span>${esc(t('Snow'))}</span><label class="opt" style="min-height:0"><input type="checkbox" data-mp="snowOnModules" ${P.snowOnModules ? 'checked' : ''}> ${esc(t('What-if: snow on the modules takes away the share of the light the snow depth of the weather covers (the cover the 3D view draws; with a weather source only)'))}</label></div>
      <div class="row"><button type="button" class="btn sm" id="enReset">${esc(t('Reset to the data'))}</button></div>`;
    const diffs = []; if (Object.entries(P.strings).some(([k, v]) => v !== D.strings[k])) diffs.push(t('{n} of {m} strings on', { n: Object.values(P.strings).filter(Boolean).length, m: strs.length }));
    if (P.batteryScale !== D.batteryScale) diffs.push(P.batteryScale === 0 ? t('no battery') : t('battery {k} kWh', { k: nf(P.batteryScale * bat.nominalKwh, 1) }));
    if (P.tariff !== D.tariff) diffs.push(t('two price bands')); for (const k of Object.keys(D.prices)) if (P.prices[k] !== D.prices[k]) { diffs.push(t('prices changed')); break; }
    if (P.pool !== D.pool) diffs.push(t('pool: {m}', { m: P.pool === 'all' ? t('all year') : t('off') }));
    if (P.persons !== D.persons) diffs.push(t('{n} people', { n: P.persons })); if (P.treesShade !== D.treesShade) diffs.push(t('trees do not shade'));
    if (P.wiring !== D.wiring) diffs.push(t('wiring: {w}', { w: WL[P.wiring]() })); if (P.stringing !== D.stringing) diffs.push(t('strings by columns')); if (P.treesShade && P.treeHeightM != null) diffs.push(t('trees trimmed to {h} m', { h: P.treeHeightM }));
    if (!P.skyView) diffs.push(t('diffuse light not shaded')); if (!P.mpptGlobal) diffs.push(t('MPPT finds only the first maximum')); if (!P.mpptWindow) diffs.push(t('no MPPT voltage window')); if (P.mpptCurrentLimit) diffs.push(t('MPPT input current limit on')); if (P.useThermal !== D.useThermal) diffs.push(t('degree-day heat demand')); if (P.snowOnModules) diffs.push(t('snow on the modules'));
    S('enChips').innerHTML = diffs.length ? diffs.map(x => `<span class="en-chip">${esc(x)}</span>`).join('') : `<span class="en-sm">${esc(t('Nothing changed: the data\'s values are in use.'))}</span>`;
    const set = o => { try { en.setParams(o); } catch (e) { app.notify && app.notify(e.message); } };
    S('enIf').querySelectorAll('[data-str]').forEach(b => b.onchange = () => set({ strings: { [b.dataset.str]: b.checked } }));
    S('enIf').querySelectorAll('[data-bat]').forEach(b => b.onclick = () => set({ batteryScale: +b.dataset.bat }));
    S('enIf').querySelectorAll('[data-pool]').forEach(b => b.onclick = () => set({ pool: b.dataset.pool }));
    S('enIf').querySelectorAll('[data-tar]').forEach(b => b.onclick = () => set({ tariff: b.dataset.tar }));
    const pin = (id, key) => { const e = S(id); if (e) e.onchange = () => set({ prices: { [key]: +e.value } }); };
    pin('enPDay', 'touDay'); pin('enPNight', 'touNight'); pin('enPImp', 'importPerKwh'); pin('enPExp', 'exportPerKwh'); pin('enPStand', 'standingPerMonth');
    S('enPers').onchange = e => set({ persons: +e.target.value }); S('enTrees').onchange = e => set({ treesShade: e.target.checked }); S('enThermal').onchange = e => set({ useThermal: e.target.checked });
    S('enReset').onclick = () => en.reset();
  }

  // ---------- the array: the modules as on the roof, the strings, the curves ----------
  const STRC = ['#3b82f6', '#06b6d4', '#84cc16'], PCT = f => Math.round(100 * f);
  const rgb = (r, g, b) => `rgb(${Math.round(255 * r)},${Math.round(255 * g)},${Math.round(255 * b)})`, hexCss = h => '#' + h.toString(16).padStart(6, '0');
  const rampCss = f => rgb(0.08 + 0.92 * f, 0.1 + 0.62 * f, 0.18 + 0.05 * f), heldCss = f => rgb(0.15 + 0.45 * f, 0.25 + 0.5 * f, 0.3 + 0.45 * f);
  const subCss = (sb, ref) => (sb.status === 1 ? hexCss(en.TINT.bypass) : sb.status === 3 ? hexCss(en.TINT.limiting) : sb.G < 5 ? rampCss(0) : (sb.status === 2 ? heldCss : rampCss)(clamp(sb.G / Math.max(ref, 400), 0, 1)));
  const WL = { designed: () => t('As designed: 3 strings, one MPPT each'), parallel: () => t('3 strings in parallel on one MPPT'), optimisers: () => t('Module optimisers'), micro: () => t('Micro-inverters'), long: () => t('One string of 24') };
  const longReason = w => (w.reason ? t('{n} modules in series: open-circuit voltage {v} V is over the inverter\'s {m} V input limit', { n: w.reason.n, v: w.reason.voc, m: w.reason.max }) : '');
  const wiringSeg = P => en.wirings().map(w => `<button type="button" class="segb${P.wiring === w.id ? ' on' : ''}" data-wir="${w.id}" aria-pressed="${P.wiring === w.id}" ${w.enabled ? '' : `disabled title="${esc(longReason(w))}"`}>${esc(WL[w.id]())}</button>`).join('');
  const stringingSeg = P => { const off = P.wiring === 'optimisers' || P.wiring === 'micro'; return ['rows', 'columns'].map(k => `<button type="button" class="segb${P.stringing === k ? ' on' : ''}" data-strg="${k}" aria-pressed="${P.stringing === k}" ${off ? `disabled title="${esc(t('Not used: every module works on its own.'))}"` : ''}>${esc(k === 'rows' ? t('rows (as in the data)') : t('columns'))}</button>`).join(''); };
  const modLevel = w => w === 'optimisers' || w === 'micro';   // every module on its own tracker: the "string current" is the module's
  const statusText = (c, w) => [t('working at its own maximum'), t('bypassed: its diode conducts'), modLevel(w) ? t('sunlit, but held back by the other substrings of its module') : t('sunlit, but held back by the string current'), modLevel(w) ? t('limits the module current') : t('limits the string current')][c] || '';
  const where = m => t('row {r}, column {c}', { r: m.row, c: m.col });
  function curveSvg(ki, c, snap) {
    const cv = en.stringCurve(ki, c.time, c.day); if (!cv || !cv.pts.length) return '';
    const w = 150, h = 112, L0 = 22, R0 = 4, T0 = 6, B0 = 17, vmax = 330, imax = 16, x = V => L0 + (w - L0 - R0) * clamp(V, 0, vmax) / vmax, y = I => T0 + (h - T0 - B0) * (1 - clamp(I, 0, imax) / imax);
    const pm = Math.max(...cv.pts.map(q => q.P), 1), yp = P => T0 + (h - T0 - B0) * (1 - clamp(P, 0, pm) / pm); let iv = '', pw = '';
    for (const q of cv.pts) { const X = x(q.V).toFixed(1); iv += `${iv ? 'L' : 'M'}${X} ${y(q.I).toFixed(1)}`; pw += `${pw ? 'L' : 'M'}${X} ${yp(q.P).toFixed(1)}`; }
    let g = [0, 8, 16].map(I => `<line class="ax" x1="${L0}" x2="${w - R0}" y1="${y(I)}" y2="${y(I)}"/><text x="${L0 - 3}" y="${y(I) + 3}" text-anchor="end">${I}</text>`).join('') + [0, 100, 200, 300].map(V => `<text x="${x(V)}" y="${h - 5}" text-anchor="middle">${V}</text>`).join('') + `<text x="${w - R0}" y="${h - 5}" text-anchor="end" style="text-anchor:end"></text>`;
    if (cv.vmin > 0) g += `<rect x="${L0}" y="${T0}" width="${x(cv.vmin) - L0}" height="${h - T0 - B0}" fill="var(--line)" fill-opacity=".45"/>`;
    g += `<path class="pw" d="${pw}"/><path class="cv" d="${iv}" stroke="${STRC[ki % 3]}"/>`;
    if (cv.local && cv.global && Math.abs(cv.local.P - cv.global.P) > 0.01 * cv.global.P) g += `<path d="M${x(cv.local.V) - 3} ${y(cv.local.I) - 3}l6 6m0 -6l-6 6" stroke="var(--ink2)" stroke-width="1.3" fill="none"/>`;
    if (cv.global) g += `<circle cx="${x(cv.global.V)}" cy="${y(cv.global.I)}" r="4.6" fill="none" stroke="var(--ink)" stroke-width="1.2"/>`;
    if (cv.op.P > 0 || cv.op.I > 0) g += `<circle cx="${x(cv.op.V)}" cy="${y(cv.op.I)}" r="2.8" fill="${STRC[ki % 3]}" stroke="var(--s1)" stroke-width="1"/>`;
    g += `<text x="${L0 + 2}" y="${T0 + 7}" style="text-anchor:start">A</text><text x="${w - R0}" y="${T0 + 7}" style="text-anchor:end">V</text>`;
    return svg(w, h, g, t('Current and power against voltage of string {n}', { n: cv.id.replace(/\D+/g, '') }));
  }
  function drawArray(c) {
    const P = en.params(), snap = en.arrayAt(c.time, c.day); if (!snap) return;
    const ref = c.day.series.poaUnshadedWm2[snap.step], ws = en.wirings(), lw = ws.find(w => w.id === 'long'), modeMod = snap.wiring === 'optimisers' || snap.wiring === 'micro';
    S('enArrCtl').innerHTML = `<span class="l">${esc(t('Wiring'))}</span><span class="seg" role="group" aria-label="${esc(t('Wiring'))}">${wiringSeg(P)}</span><span class="l">${esc(t('Strings run along'))}</span><span class="seg" role="group" aria-label="${esc(t('Strings run along'))}">${stringingSeg(P)}</span>`;
    S('enArrNote').textContent = t('Each module has three substrings (vertical thirds, one bypass diode each). At {time}: {b} of {n} substrings bypassed.', { time: hh(c.time), b: snap.bypassedTotal, n: snap.modules.length * 3 }) + (lw && !lw.enabled ? ' ' + t('One string of 24 is not offered: {r}.', { r: longReason(lw) }) : '');
    const mo = snap.modules, cols = Math.max(...mo.map(m => m.col)), rows = Math.max(...mo.map(m => m.row)), TW = 42, TH = 60, GX = 6, GY = 8, PX = 4, PY = 12, W = PX * 2 + cols * TW + (cols - 1) * GX, H = PY + 4 + rows * TH + (rows - 1) * GY + 12;
    let g = `<text x="${PX}" y="9" style="text-anchor:start;fill:var(--dim)">${esc(t('ridge'))}</text><text x="${PX}" y="${H - 2}" style="text-anchor:start;fill:var(--dim)">${esc(t('eaves'))}</text>`;
    for (const m of mo) {
      const x = PX + (cols - m.col) * (TW + GX), y = PY + (rows - m.row) * (TH + GY), sc = STRC[m.stringIndex % 3], sw = (TW - 6) / 3; let st = '';
      m.subs.forEach((sb, k) => { const sx = x + 3 + k * sw, cx = sx + sw / 2, cy = y + 3 + (TH - 16) / 2; st += `<rect x="${sx + 0.5}" y="${y + 3}" width="${sw - 1}" height="${TH - 16}" rx="1.5" fill="${m.active ? subCss(sb, ref) : rampCss(0)}"/>`; if (sb.status === 1 && m.active) st += `<path d="M${cx - 3} ${cy - 4}h6l-3 6zM${cx - 3.5} ${cy + 3.5}h7" fill="#fff" stroke="#fff" stroke-width="1.1" opacity=".92"/>`; });
      const tip = `${m.id} · ${where(m)} · ${t('String {n}', { n: m.string.replace(/\D+/g, '') })}\n${m.subs.map((sb, k) => `${k + 1}: ${nf(sb.G, 0)} W/m², ${PCT(sb.shaded)} % ${t('shaded')}, ${statusText(sb.status, snap.wiring)}`).join('\n')}\n${nf(m.powerW, 0)} W / ${nf(m.unshadedW, 0)} W`;
      g += `<g opacity="${m.active ? 1 : 0.35}"><title>${esc(tip)}</title><rect x="${x}" y="${y}" width="${TW}" height="${TH}" rx="4" fill="var(--s2)" stroke="${sc}" stroke-width="2"/>${st}<text x="${x + TW / 2}" y="${y + TH - 3.5}" text-anchor="middle">${nf(m.powerW, 0)}</text></g>`;
    }
    S('enArrSch').innerHTML = svg(W, H, g, t('The array as on the roof, 24 modules with three substrings each, grouped by string'));
    // the strings
    let html = '';
    if (snap.wiring === 'parallel' && snap.mppt) { const q = snap.mppt[0]; html += `<div class="en-sm">${esc(t('One MPPT input at {v} V takes {i} A from the three strings together ({p} kW).', { v: nf(q.V, 0), i: nf(q.I, 1), p: kw(q.P) }))}${P.mpptCurrentLimit ? '' : ' ' + esc(t('The data\'s inverter takes {lim} A per input, and three strings of this module add up to {i} A at their rating: switch the input limit on in What if to see what it holds the array to.', { lim: snap.imax, i: nf(strs.length * en.pvModule.imp, 1) }))}</div>`; }
    for (const sx of snap.strings) {
      const sc = STRC[sx.index % 3], mods_ = snap.modules.filter(m => m.stringIndex === sx.index), held = mods_.filter(m => m.subs.some(b => b.status === 2)).length; let body, det = '';
      if (!sx.active) body = esc(t('switched off in What if'));
      else if (modeMod) { body = `${kw(sx.powerW)} kW · ${esc(t('{n} diodes conducting', { n: sx.nBypassed }))}`; det = t('Every module works at its own maximum, so a shaded module does not hold back the others.'); }
      else if (!sx.on) { body = esc(t('no output now')); det = t('Dark, or fewer working substrings than the inverter\'s {v} V window allows.', { v: snap.window[0] }); }
      else {
        body = `${nf(sx.voltageV, 0)} V · ${nf(sx.currentA, 1)} A · ${kw(sx.powerW)} kW · ${esc(t('{n} diodes conducting', { n: sx.nBypassed }))}`;
        det = sx.limitedBy ? t('Current limited by substring {k} of the module at {w}.', { k: sx.limitedBy.substring + 1, w: where(snap.modules[sx.limitedBy.moduleIndex]) }) : t('All substrings alike: nothing limits the current.');
        if (held) det += ' ' + t('{n} sunlit modules held back by it.', { n: held });
      }
      html += `<div class="s" style="border-left-color:${sc}"><b>${esc(t('String {n}', { n: sx.id.replace(/\D+/g, '') }))}</b> <span class="muted">${esc(t('{n} modules', { n: sx.ids.length }))}</span><div>${body}</div><div class="m">${esc(det)}</div></div>`;
    }
    S('enArrStr').innerHTML = html;
    // the curves of each string (not when every module has its own maximum power point tracker)
    S('enArrCurves').innerHTML = modeMod ? '' : snap.strings.filter(x => x.active).map(x => `<figure>${curveSvg(x.index, c, snap)}<figcaption>${esc(t('String {n}', { n: x.id.replace(/\D+/g, '') }))} · ${kw(x.powerW)} kW</figcaption></figure>`).join('');
    const sw_ = (col, l, ring) => `<span><i style="background:${col};${ring ? 'border-radius:50%' : ''}"></i>${esc(l)}</span>`;
    S('enArrLeg').innerHTML = sw_(rampCss(0.9), t('substring by its irradiance')) + sw_(hexCss(en.TINT.bypass), t('bypassed')) + sw_(hexCss(en.TINT.limiting), modeMod ? t('limits the module current') : t('limits the string current')) + sw_(heldCss(0.7), modeMod ? t('sunlit, held back by its module') : t('sunlit, held back by the string')) + sw_('transparent;border:2px solid ' + STRC[0], t('outline: one colour per string')) + (modeMod ? '' : `<span>● ${esc(t('working point'))} ○ ${esc(t('best point'))} ✕ ${esc(t('first maximum'))} ┅ ${esc(t('power'))}</span>`);
  }
  // the wirings side by side, a year each
  let cmp = null;
  function compare() { S('enCmp').innerHTML = `<span class="en-sm">${esc(t('Running a year for each wiring…'))}</span>`; setTimeout(() => { try { cmp = en.compareWirings(); } catch (e) { cmp = { error: e.message }; } drawCmp(); }, 40); }
  function drawCmp() {
    const box = S('enCmp'); if (!box) return;
    if (!cmp) { box.innerHTML = `<button class="btn sm" type="button" id="enCmpGo">${esc(t('Compare the wirings over a year'))}</button> <span class="en-sm">${esc(t('Six runs of a year; a few seconds.'))}</span>`; return; }
    if (cmp.error) { box.innerHTML = `<div class="en-banner bad">${esc(cmp.error)}</div>`; return; }
    const tr = r => `<tr><td>${esc(WL[r.wiring]())}${r.wiring === 'designed' || r.wiring === 'parallel' ? ' · ' + esc(r.stringing === 'rows' ? t('strings by rows') : t('strings by columns')) : ''}</td><td class="b">${fmtNum(Math.round(r.productionKwh))}</td><td>${nf(r.shadingLossPct, 1)} %</td><td>${nf(r.vsBoundPct, 1)} %</td><td>${fmtNum(Math.round(r.diodeSubstringHours))}</td></tr>`;
    box.innerHTML = `<table class="en-cases"><caption class="sr">${esc(t('The wirings over a year'))}</caption><thead><tr><th>${esc(t('Wiring'))}</th><th>${esc(t('kWh a year'))}</th><th>${esc(t('Shading loss'))}</th><th>${esc(t('Mismatch against module level'))}</th><th>${esc(t('Diode hours'))}</th></tr></thead><tbody>${cmp.rows.map(tr).join('')}</tbody></table>
      <div class="en-sm" style="margin-top:4px">${esc(t('Shading loss: against the same wiring unshaded. Mismatch: against every module at its own maximum power point with no conversion loss ({k} kWh). Diode hours: substring-hours with a bypass diode conducting. {w}; {ms} ms.', { k: fmtNum(Math.round(cmp.boundKwh)), w: cmp.weather ? cmp.weather.label : t('typical climate'), ms: fmtNum(cmp.ms) }))} <button class="btn sm" type="button" id="enCmpGo">${esc(t('Run again'))}</button></div>`;
  }
  root.addEventListener('click', e => {
    const b = e.target.closest && e.target.closest('[data-wir],[data-strg],[data-tree],#enCmpGo'); if (!b || b.disabled) return;
    try {
      if (b.dataset.wir) en.setParams({ wiring: b.dataset.wir }); else if (b.dataset.strg) en.setParams({ stringing: b.dataset.strg });
      else if (b.dataset.tree != null) en.setParams(b.dataset.tree === 'none' ? { treesShade: false } : b.dataset.tree === '' ? { treesShade: true, treeHeightM: null } : { treesShade: true, treeHeightM: +b.dataset.tree });
      else if (b.id === 'enCmpGo') compare();
    } catch (err) { app.notify && app.notify(err.message); }
  });
  root.addEventListener('change', e => { const c = e.target; if (c && c.dataset && c.dataset.mp) { try { en.setParams({ [c.dataset.mp]: c.checked }); } catch (err) { app.notify && app.notify(err.message); } } });

  // ---------- assumptions ----------
  const tx = s => (app.i18n.lang !== 'en' && app.i18n.has(s) ? app.i18n.t(s) : app.i18n.modelText(s));   // a value of the data that is English text only: the page's translation, else the model's words in it
  function drawAssumptions() {
    S('enAsNote').textContent = t('This is a simple model on typical climate figures: not a yield forecast and not a quote. The tariffs are round figures for a German household, VAT included, not a supplier\'s offer. Every number below is an assumption of the data.');
    S('enAsList').innerHTML = E.assumptions.concat(en.pvAssumptions).map(a => { const v = a.value === true ? t('yes') : a.value === false ? t('no') : typeof a.value === 'number' ? fmtNum(a.value) : tx(String(a.value)); return `<li><b>${esc(nm(a.what))}</b>: ${esc(v)}${a.unit ? ' ' + esc(tx(a.unit)) : ''}${a.source === 'assumed' ? ' <span class="muted">· ' + esc(t('assumed: not in the data')) + '</span>' : ''}${a.note ? ' <span class="muted">· ' + esc(nm(a.note)) + '</span>' : ''}</li>`; }).join('');
  }

  // ---------- the whole tab ----------
  let raf = 0, dirty = { day: true, year: true, ifs: true, cmp: true, gas: true }, lastNow = null, gasDrawn = false;
  function banner(c) {
    const d = c.day, msgs = [];
    if (d.outage) msgs.push(['bad', t('No supply: the street connection is cut (power cut, service fuse out). Nothing runs; the solar panels and the battery cannot feed the house either (grid-tied, no backup).')]);
    else if (!d.inverterConnected) msgs.push(['', t('The inverter is off or its breaker is out: the solar panels and the battery are not connected.')]);
    S('enBanner').innerHTML = msgs.map(([k, m]) => `<div class="en-banner ${k}" role="status">${esc(m)}</div>`).join('');
  }
  // The second energy carrier (data energy.propane, 2026-12-01): propane for the gas hob, kg and kWh per day and per year as its own line. The cost appears only when a price is typed: the data has none
  // (what-if `propanePricePerKg`, default null). The hood's fan electricity is inside the household profile already (energy.hood.includedInHousehold): shown, not added.
  const PRICE_KEY = 'fzk.energy.propanePrice';
  const getPrice = () => { try { const v = parseFloat(localStorage.getItem(PRICE_KEY)); return Number.isFinite(v) && v > 0 ? v : null; } catch { return null; } };
  function drawGas() {
    const P = svc.data.energy && svc.data.energy.propane, sec = S('enGasSec'); if (!P || !P.annual) { sec.hidden = true; return; } sec.hidden = false;
    const A = P.annual, g = app.gas && app.gas.today ? app.gas.today() : { kg: 0, kwhHi: 0 }, hood = svc.data.energy.hood || {}, month = new Date().getUTCMonth(), price = getPrice();
    const tileG = (l, v, s) => `<div class="en-tile"><div class="l">${esc(l)}</div><div class="v">${v}</div><div class="s">${s}</div></div>`;
    const mKg = P.monthlyKg ? P.monthlyKg[(Number((c0() || '').slice(5, 7)) || month + 1) - 1] : null, hi = A.fuelKwhHi / A.propaneKg;
    S('enGas').innerHTML = `<div class="en-tiles">${
      tileG(t('Today (simulated)'), `${nf(g.kg, 2)}<small> kg</small>`, esc(t('{k} kWh of heat input', { k: nf(g.kwhHi, 1) })))
    }${tileG(t('A typical day this month'), mKg != null ? `${nf(mKg / 30, 2)}<small> kg</small>` : '-', esc(mKg != null ? t('{k} kWh of heat input', { k: nf(mKg / 30 * hi, 1) }) : ''))
    }${tileG(t('Per year'), `${nf(A.propaneKg, 1)}<small> kg</small>`, esc(t('{k} kWh heat input (Hi), {c} cylinders of {kg} kg', { k: nf(A.fuelKwhHi, 0), c: nf(A.cylinderChangesPerYear, 1), kg: A.cylinderKg })))
    }${tileG(t('CO₂ per year'), `${nf(A.co2Kg, 0)}<small> kg</small>`, esc(t('{n} kWh of electricity less than the electric hob', { n: nf(A.electricityRemovedKwh, 0) })))
    }${price != null ? tileG(t('Cost per year'), eur(A.propaneKg * price), esc(t('{kg} kg at {p} per kg (what-if)', { kg: nf(A.propaneKg, 1), p: eur(price) }))) : ''}</div>
      <div class="row" style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap"><label for="enPropPrice" class="en-sm">${esc(t('Propane price, € per kg (what-if; the data has no price)'))}</label>
      <input id="enPropPrice" type="number" min="0" step="0.05" inputmode="decimal" value="${price != null ? price : ''}" style="width:90px" placeholder="${esc(t('none'))}"></div>
      <div class="en-sm" style="margin-top:6px">${esc(t('Extract hood fan: {a} kWh a year, already inside the household profile; heat loss through the hood about {b} kWh a year (simulated, not added).', { a: nf(hood.annualFanKwh || 0, 1), b: nf(hood.annualVentilationHeatLossKwh || 0, 0) }))}</div>`;
    const inp = S('enGas').querySelector('#enPropPrice'); if (inp) inp.onchange = () => { try { const v = parseFloat(inp.value); if (Number.isFinite(v) && v > 0) localStorage.setItem(PRICE_KEY, String(v)); else localStorage.removeItem(PRICE_KEY); } catch { /* none */ } drawGas(); };
  }
  const c0 = () => (lastNow && lastNow.date) || '';
  app.on('gas', () => { if (visible()) drawGas(); });
  function render() {
    raf = 0; if (!visible()) return;
    const c = en.current(); lastNow = c; const date = c.date;
    S('enSub').textContent = fmtDate(new Date(date + 'T12:00:00Z'), { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) + ' · ' + (c.day && c.day.weather ? t('Weather: {w}', { w: c.day.weather.label + (c.day.weather.simulated ? ' + ' + t('what-if') : '') }) : t('Weather: monthly climate figures'));
    banner(c); drawNow(c); drawArray(c); if (dirty.cmp) { drawCmp(); dirty.cmp = false; }
    if (dirty.day || c.day !== lastDay) { drawDay(c.day, c); dirty.day = false; } else moveNow(c);
    if (dirty.ifs) { drawIf(); dirty.ifs = false; }
    if (!gasDrawn || dirty.gas) { drawGas(); gasDrawn = true; dirty.gas = false; }
    if (dirty.year || yearStale) { drawYear(); dirty.year = false; }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(render); };
  app.on('energy', e => { if (e && (e.reason === 'params')) { dirty.ifs = true; dirty.day = true; yearStale = true; cmp = null; dirty.cmp = true; } else if (e && e.reason !== 'time' && e.reason !== 'update' && e.reason !== 'tint') { dirty.day = true; yearStale = true; cmp = null; dirty.cmp = true; }
    if (e && (e.reason === 'time' || e.reason === 'update' || e.reason === 'params')) { try { const sel = app.selectedInfo && app.selectedInfo(); if (sel && en.modules.some(m => m.id === sel.id)) app.refreshInfo && app.refreshInfo(); } catch { /* nothing selected */ } }
    schedule(); });
  app.on('tab', e => { if (e && e.tab === 'energy') { dirty.day = dirty.year = dirty.ifs = true; schedule(); } root.classList.toggle('en-anim', animOn()); });
  app.on('theme', () => { dirty.day = dirty.year = true; schedule(); }); app.on('shellresize', () => { dirty.day = dirty.year = true; schedule(); }); addEventListener('resize', () => { dirty.day = dirty.year = true; schedule(); });
  app.on('flow', () => { root.classList.toggle('en-anim', animOn()); });
  app.on('scenery', () => { root.classList.toggle('en-anim', animOn()); });

  // ---------- the bar ----------
  S('enTint').onchange = e => en.setModuleTint(e.target.checked);
  S('enShow').onclick = () => { const objs = en.modules.map(m => svc.thingFor(m.id) && svc.thingFor(m.id).obj).filter(Boolean); try { svc.setLayer('energy', true); } catch { /* no layer */ } if (app.mode === 'orbit') app.focus(objs); };
  const dl_ = (name, text) => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
  S('enCsvD').onclick = () => { const r = en.runDay(null, { _store: true }); dl_(`fzk-haus-energy-day-${r.date}.csv`, en.csvDay(r)); };
  S('enCsvY').onclick = () => { const r = en.runYear({ _store: true }); dl_('fzk-haus-energy-year.csv', en.csvYear(r)); };
  S('enDate').onchange = e => { if (e.target.value) sun.set({ date: e.target.value }); };
  root.querySelectorAll('[data-d]').forEach(b => b.onclick = () => sun.set({ date: `2026-${b.dataset.d}` }));
  root.querySelectorAll('.segb[data-v]').forEach(b => b.onclick = () => { dayView = b.dataset.v; root.querySelectorAll('.segb[data-v]').forEach(x => x.classList.toggle('on', x === b)); S('enDayChart').hidden = dayView !== 'chart'; S('enDayTable').hidden = dayView !== 'table'; });
  drawAssumptions();

  // ---------- the inspector: what the model says about the thing picked ----------
  app.registerInfo(thing => {
    if (thing.kind !== 'pickable' || !svc.has(thing.id)) return null;
    const th = svc.thingFor(thing.id), ty = th.d.type, c = en.current(), box = document.createElement('div'), row = (k, v) => { const d = document.createElement('div'); d.className = 'kv'; d.innerHTML = `<b>${esc(k)}</b> ${esc(v)}`; box.appendChild(d); };
    if (ty === 'pv-module') {
      const i = en.modules.findIndex(m => m.id === th.id), S_ = c.day.series, h = c.time, x = clamp(h / en.DT - 0.5, 0, en.NS - 1), a = Math.floor(x), b = Math.min(en.NS - 1, a + 1), f = x - a, G = S_.moduleWm2[a * en.modules.length + i] * (1 - f) + S_.moduleWm2[b * en.modules.length + i] * f, ref = S_.poaUnshadedWm2[a] * (1 - f) + S_.poaUnshadedWm2[b] * f;
      row(t('Irradiance now:'), `${nf(G, 0)} W/m²${ref > 5 ? ' (' + nf(100 * G / ref, 0) + ' % of unshaded)' : ''}`);
      const snap = en.arrayAt(h, c.day), mo = snap && snap.modules[i];
      if (mo) {
        row(t('String:'), `${t('String {n}', { n: mo.string.replace(/\D+/g, '') })} · ${WL[snap.wiring]()}${mo.active ? '' : ' · ' + t('switched off in What if')}`);
        mo.subs.forEach((sb, k) => row(t('Substring {n}:', { n: k + 1 }), `${nf(sb.G, 0)} W/m² · ${PCT(sb.shaded)} % ${t('of the beam shaded')} · ${statusText(sb.status, snap.wiring)}`));
        const sx = snap.strings[mo.stringIndex];
        if (sx && sx.currentA != null && mo.active) row(t('String now:'), `${nf(sx.voltageV, 0)} V · ${nf(sx.currentA, 1)} A · ${sx.limitedBy ? t('limited by substring {k} of the module at {w}', { k: sx.limitedBy.substring + 1, w: where(snap.modules[sx.limitedBy.moduleIndex]) }) : t('nothing limits it')}`);
        row(t('Power now:'), `${nf(mo.powerW, 0)} W ${t('against')} ${nf(mo.unshadedW, 0)} W ${t('unshaded')} (DC, ${t('after losses')})`);
      }
    } else if (ty === 'battery-storage') { row(t('State of charge now:'), `${nf(c.socPct, 0)} % (${nf(c.socPct / 100 * bat.nominalKwh * en.params().batteryScale, 1)} kWh)`); row(t('Power now:'), c.batteryW > 5 ? t('charging {k} kW', { k: kw(c.batteryW) }) : c.batteryW < -5 ? t('discharging {k} kW', { k: kw(-c.batteryW) }) : t('idle')); }
    else if (ty === 'hybrid-inverter') { row(t('Solar output now:'), `${kw(c.pvW)} kW (${t('rated {k} kW', { k: nf(inv.ratedAcKw, 0) })})`); row(t('Clipped today:'), kwh(c.day.totals.clippedKwh)); }
    else if (ty === 'utility-meter') { row(t('Grid now:'), c.gridW > 5 ? t('importing {k} kW', { k: kw(c.gridW) }) : c.gridW < -5 ? t('exporting {k} kW', { k: kw(-c.gridW) }) : t('no exchange')); row(t('Today:'), t('imported {a} kWh, exported {b} kWh', { a: nf(c.day.totals.importedKwh, 1), b: nf(c.day.totals.exportedKwh, 1) })); }
    else return null;
    return box;
  });
  app.refreshInfo && app.refreshInfo();

  const open = () => { if (app.shell) app.shell.openTab('energy'); schedule(); return app.energy; };
  Object.assign(app.energy, { open, stub: false, ui: { render, schedule, year: () => year, view: () => ({ dayView }) } });
  if (visible() || (app.shell && app.shell.state().bottom === 'energy')) schedule();
}
