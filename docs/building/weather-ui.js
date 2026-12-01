// The Weather section: the side panel on the rail (source, now, simulate, effects, sources), the Weather tab of the bottom panel (the day, the year,
// SPARQL on the weather graph) and a one-line strip in the Sun panel. Plain SVG; the page's colours; numbers and dates in the page's language.
// Everything it shows comes from app.weather (weather.js); nothing here changes the data: the "simulate" layer is an override on top of it.
import { app } from './app.js';
import { t, lang, L, fmtNum, fmtDate } from './i18n.js';
import { $, esc, ui, fmt, nf } from './shared.js';
import { PRESET_ORDER, PRESET_LABELS, VARIABLES, SITE_THING } from './weather.js';
import { icon } from './icons.js';

const COL = { T: '#f2a33a', GHI: '#ffd54a', DNI: '#ff8a3d', DHI: '#6fb6ff', wind: '#8fb8a0', rain: '#4a8fd8', cloud: '#9bb7d4' };
const NAMES = () => [t('N'), t('NE'), t('E'), t('SE'), t('S'), t('SW'), t('W'), t('NW')];
const compass = d => NAMES()[Math.round((((d % 360) + 360) % 360) / 45) % 8];
const monthName = (i, o = 'short') => fmtDate(new Date(Date.UTC(2000, i, 1)), { month: o, timeZone: 'UTC' });
const pad = n => String(n).padStart(2, '0');
const f0 = v => fmtNum(Math.round(v)), f1 = v => nf(v, 1);
const levelOf = (id, v) => { const d = VARIABLES.find(x => x.id === id); if (!d || !d.levels || v == null) return null; return d.levels.find((l, i) => v >= l.min && (v < l.max || i === d.levels.length - 1)) || null; };
const chip = (id, v) => { const l = levelOf(id, v); return l ? `<span class="wx-lv"><i style="background:${l.color}"></i>${esc(L(l))}</span>` : ''; };

const STYLE = `
.wx-seg{display:flex;gap:4px;flex-wrap:wrap;margin:2px 0 6px}.wx-seg .btn{flex:1 1 auto}
.wx-sub{font-size:var(--fs-xs);color:var(--dim);margin:0 0 var(--sp-2);line-height:1.5}
.wx-banner{display:flex;align-items:center;gap:8px;justify-content:space-between;border:1px solid var(--c-sel);border-left-width:3px;border-radius:var(--r2);padding:6px 8px;margin:6px 0;font-size:var(--fs-sm);background:var(--s2)}
.wx-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:6px;margin:6px 0}
.wx-tile{background:var(--s2);border:1px solid var(--line);border-radius:var(--r2);padding:6px 8px;min-width:0}
.wx-tile .k{font-size:var(--fs-xs);color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wx-tile .v{font-size:var(--fs-lg,16px);font-weight:600;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:4px;flex-wrap:wrap}
.wx-tile .v small{font-size:var(--fs-xs);color:var(--dim);font-weight:400}
.wx-tile .s{font-size:var(--fs-xs);color:var(--dim);font-variant-numeric:tabular-nums}
.wx-lv{display:inline-flex;align-items:center;gap:4px;font-size:var(--fs-xs);font-weight:400;color:var(--ink2)}.wx-lv i{width:8px;height:8px;border-radius:50%;display:inline-block}
.wx-pre{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin:4px 0}.wx-pre .btn{padding:0 4px;font-size:var(--fs-xs);justify-content:center;min-width:0}
.wx-ov{display:flex;align-items:center;gap:6px;font-size:var(--fs-sm);margin:4px 0}.wx-ov label{display:flex;align-items:center;gap:6px;flex:1;min-width:0}.wx-ov b{min-width:56px;text-align:right;font-variant-numeric:tabular-nums;font-weight:500}
.wx-attr{font-size:var(--fs-xs);color:var(--dim);line-height:1.5;margin:4px 0}
.wx-chart{position:relative;margin:4px 0 10px}.wx-chart svg{display:block;width:100%;overflow:visible}.wx-chart .ttl{font-size:var(--fs-xs);font-weight:600;color:var(--ink2);margin:0 0 2px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;min-height:30px;align-content:flex-start}
.wx-chart .tip{position:absolute;pointer-events:none;background:var(--s3,var(--s2));border:1px solid var(--line2,var(--line));border-radius:var(--r2);padding:3px 6px;font-size:var(--fs-xs);white-space:nowrap;font-variant-numeric:tabular-nums;z-index:3;display:none}
.wx-leg{display:flex;gap:10px;flex-wrap:wrap;font-size:var(--fs-xs);color:var(--ink2)}.wx-leg i{display:inline-block;width:10px;height:3px;border-radius:2px;margin-right:4px;vertical-align:middle}
.wx-tab{padding:var(--sp-3);overflow:auto;height:100%}.wx-tab .wx-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:0 var(--sp-4)}
.wx-tbl{border-collapse:collapse;font-size:var(--fs-xs);font-variant-numeric:tabular-nums;width:100%}.wx-tbl th,.wx-tbl td{padding:2px 6px;text-align:right;border-bottom:1px solid var(--line)}.wx-tbl th:first-child,.wx-tbl td:first-child{text-align:left}
.wx-cell{cursor:pointer}.wx-cell:hover{stroke:var(--ink);stroke-width:1}
.wx-find{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin:4px 0}.wx-find .btn{padding:0 4px;font-size:var(--fs-xs);min-width:0;justify-content:center}
.wx-q{display:block;width:100%;text-align:left;margin:4px 0}.wx-q small{display:block;color:var(--dim);font-size:var(--fs-xs);font-weight:400;white-space:normal}
`;

const niceTicks = (lo, hi, n = 5) => {
  const span = hi - lo || 1, raw = span / n, p = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / p, st = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p, out = [];
  for (let v = Math.ceil(lo / st - 1e-9) * st; v <= hi + 1e-9; v += st) out.push(+v.toFixed(6)); return out;
};

export function initWeatherUi() {
  const W = app.weather;
  if (!document.getElementById('wxStyle')) { const s = document.createElement('style'); s.id = 'wxStyle'; s.textContent = STYLE; document.head.appendChild(s); }
  const sec = $('weatherSec'), tab = $('tp-weather');
  let view = 'day', tbl = false, strip = 'temp', sparqlMsg = '', sideKey = '', tabKey = '';
  const css = k => getComputedStyle(document.documentElement).getPropertyValue(k).trim() || '#888';
  const sideOpen = () => { const p = $('pane-weather'); return !!p && !p.hidden && !$('side').hidden; };
  const tabOpen = () => !!app.shell && app.shell.state().bottom === 'weather';
  const dateNow = () => app.sun.get().date;
  const dateText = (d, withYear) => { const [y, m, dd] = d.split('-').map(Number); return fmtDate(new Date(Date.UTC(withYear ? y : 2000, m - 1, dd)), withYear ? { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' } : { day: 'numeric', month: 'long', timeZone: 'UTC' }); };
  const srcName = id => (id === 'off' ? t('Off') : id === 'tmy' ? t('Typical year (PVGIS TMY)') : t('Year 2025 (ERA5)'));
  const whichDay = () => { const s = W.source(), d = dateNow(); const m = W.mapDate(d); return s === 'tmy' ? t('the weather of a typical {date}', { date: dateText(m) }) : s === 'y2025' ? t('the weather of {date}', { date: dateText(m, true) }) : t('The weather is off: the models use their own typical day.'); };

  // ---------- small charts ----------
  // o: { w, h, x: [min, max], y: [min, max], yTicks, xTicks, xFmt, yFmt, series: [{pts: [[x, y]], color, area, dash, width, bars}], band: [lo, hi], now, right: {y: [lo, hi], fmt, series} }
  function chartSvg(o) {
    const w = o.w, h = o.h, L_ = 34, R_ = o.right ? 30 : 8, T_ = 6, B_ = 18, pw = w - L_ - R_, ph = h - T_ - B_;
    const X = v => L_ + pw * (v - o.x[0]) / (o.x[1] - o.x[0]), Y = (v, y = o.y) => T_ + ph * (1 - (v - y[0]) / (y[1] - y[0]));
    let s = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(o.label || '')}" font-size="10" font-family="inherit">`;
    if (o.band) { const b0 = Math.max(o.band[0], o.y[0]), b1 = Math.min(o.band[1], o.y[1]); if (b1 > b0) s += `<rect x="${L_}" y="${Y(b1)}" width="${pw}" height="${Y(b0) - Y(b1)}" fill="#4caf50" opacity=".13"/>`; }
    for (const v of o.yTicks) s += `<line x1="${L_}" x2="${w - R_}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line)" stroke-width="1"/><text x="${L_ - 4}" y="${Y(v) + 3}" text-anchor="end" fill="var(--dim)">${esc(o.yFmt(v))}</text>`;
    for (const v of o.xTicks) s += `<line x1="${X(v)}" x2="${X(v)}" y1="${T_}" y2="${T_ + ph}" stroke="var(--line)" stroke-width="1" opacity=".5"/><text x="${X(v)}" y="${h - 4}" text-anchor="middle" fill="var(--dim)">${esc(o.xFmt(v))}</text>`;
    if (o.right) for (const v of o.right.ticks) s += `<text x="${w - R_ + 4}" y="${Y(v, o.right.y) + 3}" fill="var(--dim)">${esc(o.right.fmt(v))}</text>`;
    const draw = (se, yr) => {
      if (se.bars) { const bw = Math.max(1, pw / se.pts.length * 0.8); return se.pts.map(([x, v]) => (v > 0 ? `<rect x="${X(x) - bw / 2}" y="${Y(v, yr)}" width="${bw}" height="${Math.max(0, Y(0, yr) - Y(v, yr))}" fill="${se.color}" opacity=".8"/>` : '')).join(''); }
      const d = se.pts.map(([x, v], i) => (i ? 'L' : 'M') + X(x).toFixed(1) + ' ' + Y(v, yr).toFixed(1)).join('');
      let r = ''; if (se.area) r += `<path d="${d}L${X(se.pts[se.pts.length - 1][0]).toFixed(1)} ${Y(0, yr)}L${X(se.pts[0][0]).toFixed(1)} ${Y(0, yr)}Z" fill="${se.color}" opacity=".2"/>`;
      return r + `<path d="${d}" fill="none" stroke="${se.color}" stroke-width="${se.width || 1.6}"${se.dash ? ` stroke-dasharray="${se.dash}"` : ''} stroke-linejoin="round"/>`;
    };
    for (const se of o.series) s += draw(se, o.y);
    if (o.right) for (const se of o.right.series) s += draw(se, o.right.y);
    if (o.now != null) s += `<line x1="${X(o.now)}" x2="${X(o.now)}" y1="${T_}" y2="${T_ + ph}" stroke="var(--c-sel)" stroke-width="1.2" stroke-dasharray="4 3"/>`;
    s += `<line class="hv" x1="0" x2="0" y1="${T_}" y2="${T_ + ph}" stroke="var(--ink)" stroke-width="1" opacity="0" />`;
    return { svg: s + '</svg>', X, L_, pw, T_, ph };
  }
  // hover: the values of the nearest sample, and a click that sets the clock
  function hover(host, ch, o, rows, textOf) {
    const svg = host.querySelector('svg'), tip = host.querySelector('.tip'), hv = svg.querySelector('.hv'); if (!svg || !tip) return;
    const at = e => { const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * o.w, x = o.x[0] + (px - ch.L_) / ch.pw * (o.x[1] - o.x[0]); return x; };
    svg.onpointermove = e => {
      const x = at(e); if (x < o.x[0] || x > o.x[1]) { tip.style.display = 'none'; hv.setAttribute('opacity', '0'); return; }
      let bi = 0; for (let i = 1; i < rows.length; i++) if (Math.abs(rows[i].x - x) < Math.abs(rows[bi].x - x)) bi = i;
      const px = ch.X(rows[bi].x); hv.setAttribute('x1', px); hv.setAttribute('x2', px); hv.setAttribute('opacity', '.5');
      tip.innerHTML = textOf(rows[bi]); tip.style.display = 'block'; const hw = host.clientWidth, tw = tip.offsetWidth; tip.style.left = Math.min(Math.max(0, px - tw / 2), hw - tw) + 'px'; tip.style.top = '14px';
    };
    svg.onpointerleave = () => { tip.style.display = 'none'; hv.setAttribute('opacity', '0'); };
    if (o.clickTime) svg.onclick = e => { const x = at(e); if (x >= 0 && x <= 24) app.sun.set({ time: Math.min(24, Math.max(0, x)) }); };
  }
  const hh = h => pad(Math.floor(h)) + ':' + pad(Math.round((h % 1) * 60));
  const hourFmt = v => pad(v) + ':00';

  // ---------- the day charts ----------
  function dayCharts(host, w, compact) {
    const date = dateNow(), now = app.sun.get().time, sim = W.simulated();
    const rows = W.day(date, { stepMinutes: 30 }); if (!rows.length) { host.innerHTML = ''; return; }
    const data = sim ? W.day(date, { stepMinutes: 30, data: true }) : null;
    const gh = compact ? 84 : 130, xt = compact ? [0, 6, 12, 18, 24] : [0, 3, 6, 9, 12, 15, 18, 21, 24];
    const mk = (title, legend, o, textOf, extra = '') => {
      const el = document.createElement('div'); el.className = "wx-chart"; el.innerHTML = `<div class="ttl"><span>${esc(title)}</span>${compact ? "" : `<span class="wx-leg">${legend}</span>`}</div>${extra}<span class="tip"></span>`;
      const c = chartSvg(o); el.querySelector('.tip').insertAdjacentHTML('beforebegin', c.svg); host.appendChild(el);
      hover(el, c, o, rows.map(r => ({ ...r, x: r.h })), textOf);
    };
    const base = { w, h: gh, x: [0, 24], xTicks: xt, xFmt: hourFmt, now, clickTime: true };
    host.innerHTML = '';
    const T = rows.map(r => r.T), all = T.concat(data ? data.map(r => r.T) : []);
    let lo = Math.floor(Math.min(...all) / 5) * 5 - 0, hi = Math.ceil(Math.max(...all) / 5) * 5; if (hi - lo < 10) hi = lo + 10;
    const conv = c => (ui.units === 'imperial' ? c * 9 / 5 + 32 : c), uT = ui.units === 'imperial' ? '°F' : '°C';
    mk(t('Outdoor temperature'), `<span><i style="background:${COL.T}"></i>${esc(sim ? t('simulated') : srcName(W.source()))}</span>${sim ? `<span><i style="background:${COL.T};opacity:.5"></i>${esc(t('data'))}</span>` : ''}<span><i style="background:#4caf50;opacity:.4"></i>${esc(t('comfortable 18 to 26'))}</span>`,
      { ...base, y: [lo, hi], yTicks: niceTicks(lo, hi, 4), yFmt: v => f0(conv(v)), band: [18, 26], series: [...(data ? [{ pts: data.map(r => [r.h, r.T]), color: COL.T, dash: '3 3', width: 1.2 }] : []), { pts: rows.map(r => [r.h, r.T]), color: COL.T, width: 2 }], label: t('Outdoor temperature') + ' ' + uT },
      r => `${hh(r.h)} · ${nf(conv(r.T), 1)} ${uT} · ${f0(r.RH)} % ${esc(t('humidity'))}`);
    const gm = Math.max(200, ...rows.map(r => r.GHI), ...rows.map(r => r.DNI)), gt = Math.ceil(gm / 200) * 200;
    mk(t('Irradiance'), ['GHI', 'DNI', 'DHI'].map(k => `<span><i style="background:${COL[k]}"></i>${esc({ GHI: t('global'), DNI: t('direct'), DHI: t('diffuse') }[k])}</span>`).join('') + '<span>W/m²</span>',
      { ...base, y: [0, gt], yTicks: niceTicks(0, gt, 4), yFmt: f0, series: [{ pts: rows.map(r => [r.h, r.GHI]), color: COL.GHI, area: true, width: 2 }, { pts: rows.map(r => [r.h, r.DNI]), color: COL.DNI, width: 1.4 }, { pts: rows.map(r => [r.h, r.DHI]), color: COL.DHI, width: 1.4 }], label: t('Irradiance') },
      r => `${hh(r.h)} · ${f0(r.GHI)} / ${f0(r.DNI)} / ${f0(r.DHI)} W/m² (${esc(t('global'))} / ${esc(t('direct'))} / ${esc(t('diffuse'))})`);
    if (compact) return;
    const wm = Math.max(5, Math.ceil(Math.max(...rows.map(r => r.wind)) / 5) * 5);
    mk(t('Wind (10 m)'), `<span><i style="background:${COL.wind}"></i>m/s</span>`,
      { ...base, y: [0, wm], yTicks: niceTicks(0, wm, 4), yFmt: f0, series: [{ pts: rows.map(r => [r.h, r.wind]), color: COL.wind, width: 2 }], label: t('Wind (10 m)') },
      r => `${hh(r.h)} · ${nf(r.wind, 1)} m/s ${esc(compass(r.windDir))} (${f0(r.windDir)}°)`);
    const pm = Math.max(2, Math.ceil(Math.max(...rows.map(r => r.precip || 0), 0.1)));
    mk(t('Rain and cloud cover'), `<span><i style="background:${COL.rain}"></i>mm/h</span><span><i style="background:${COL.cloud}"></i>% ${esc(t('cloud'))}</span>`,
      { ...base, w, y: [0, pm], yTicks: niceTicks(0, pm, 3), yFmt: v => nf(v, pm < 4 ? 1 : 0), series: [{ pts: rows.map(r => [r.h, r.precip || 0]), color: COL.rain, bars: true }], right: { y: [0, 100], ticks: [0, 50, 100], fmt: f0, series: [{ pts: rows.map(r => [r.h, r.cloud * 100]), color: COL.cloud, width: 1.6 }] }, label: t('Rain and cloud cover') },
      r => `${hh(r.h)} · ${nf(r.precip || 0, 1)} mm/h · ${f0(r.cloud * 100)} % ${esc(t('cloud'))}${W.source() === 'tmy' ? ' (' + esc(t('apparent')) + ')' : ''}`);
  }
  function dayTable(host) {
    const rows = W.day(dateNow(), { stepMinutes: 60 });
    host.innerHTML = `<table class="wx-tbl"><tr><th>${esc(t('Time'))}</th><th>°C</th><th>% rh</th><th>m/s</th><th>${esc(t('dir'))}</th><th>GHI</th><th>DNI</th><th>DHI</th><th>% ${esc(t('cloud'))}</th><th>mm/h</th></tr>` +
      rows.slice(0, 24).map(r => `<tr><td>${hh(r.h)}</td><td>${f1(r.T)}</td><td>${f0(r.RH)}</td><td>${f1(r.wind)}</td><td>${compass(r.windDir)}</td><td>${f0(r.GHI)}</td><td>${f0(r.DNI)}</td><td>${f0(r.DHI)}</td><td>${f0(r.cloud * 100)}</td><td>${nf(r.precip || 0, 1)}</td></tr>`).join('') + '</table>';
  }

  // ---------- the year ----------
  function yearView(host, w) {
    const src = W.source(); if (src === 'off') { host.innerHTML = `<p class="note">${esc(t('The weather is off.'))}</p>`; return; }
    const other = src === 'tmy' ? 'y2025' : 'tmy', M = W.monthly(src), O = W.monthly(other), years = W.sourceYears();
    const order = M.calendarMonth.map(m => m - 1);
    const xt = [...Array(12).keys()].map(i => i + 0.5);
    const base = { w, h: 150, x: [0, 12], xTicks: xt, xFmt: v => monthName(Math.floor(v), 'narrow') };
    const unit = M.units;
    host.innerHTML = '';
    const mkc = (title, legend, o, rowsFn) => {
      const el = document.createElement('div'); el.className = 'wx-chart'; el.innerHTML = `<div class="ttl"><span>${esc(title)}</span><span class="wx-leg">${legend}</span></div><span class="tip"></span>`;
      const c = chartSvg(o); el.querySelector('.tip').insertAdjacentHTML('beforebegin', c.svg); host.appendChild(el);
      hover(el, c, o, rowsFn.rows, rowsFn.text);
    };
    const gh = M.ghi, go = O.ghi, gmax = Math.ceil(Math.max(...gh, ...go) / 50) * 50;
    const bars = { pts: gh.map((v, i) => [i + 0.5, v]), color: COL.GHI, bars: true };
    mkc(t('Irradiation per month (kWh/m²)'), `<span><i style="background:${COL.GHI}"></i>${esc(srcName(src))}</span><span><i style="background:var(--ink2)"></i>${esc(srcName(other))}</span>`,
      { ...base, y: [0, gmax], yTicks: niceTicks(0, gmax, 4), yFmt: f0, series: [bars, { pts: go.map((v, i) => [i + 0.5, v]), color: 'var(--ink2)', width: 1.4 }], label: t('Irradiation per month (kWh/m²)') },
      { rows: gh.map((v, i) => ({ x: i + 0.5, i })), text: r => `${monthName(r.i, 'long')} · ${f0(gh[r.i])} kWh/m² (${srcName(src)}) · ${f0(go[r.i])} (${srcName(other)})${src === 'tmy' ? ' · ' + t('from {year}', { year: years[r.i].sourceYear }) : ''}` });
    const tmax = Math.ceil(Math.max(...M.tmax, ...O.tmax) / 5) * 5, tmin = Math.floor(Math.min(...M.tmin, ...O.tmin) / 5) * 5;
    mkc(t('Temperature per month (mean, lowest, highest)'), `<span><i style="background:${COL.T}"></i>${esc(srcName(src))}</span><span><i style="background:var(--ink2)"></i>${esc(srcName(other))}</span>`,
      { ...base, y: [tmin, tmax], yTicks: niceTicks(tmin, tmax, 4), yFmt: f0, series: [{ pts: M.tmax.map((v, i) => [i + 0.5, v]), color: COL.T, width: 1, dash: '3 3' }, { pts: M.tmin.map((v, i) => [i + 0.5, v]), color: COL.T, width: 1, dash: '3 3' }, { pts: M.tmean.map((v, i) => [i + 0.5, v]), color: COL.T, width: 2 }, { pts: O.tmean.map((v, i) => [i + 0.5, v]), color: 'var(--ink2)', width: 1.4 }], label: t('Temperature per month (mean, lowest, highest)') },
      { rows: M.tmean.map((v, i) => ({ x: i + 0.5, i })), text: r => `${monthName(r.i, 'long')} · ${f1(M.tmean[r.i])} °C (${f1(M.tmin[r.i])} / ${f1(M.tmax[r.i])}) · ${t('frost days')} ${M.frost[r.i]}` });
    const fm = Math.max(5, Math.ceil(Math.max(...M.frost, ...O.frost) / 5) * 5);
    mkc(t('Frost days per month'), `<span><i style="background:${COL.rain}"></i>${esc(srcName(src))}</span><span><i style="background:var(--ink2)"></i>${esc(srcName(other))}</span>`,
      { ...base, h: 100, y: [0, fm], yTicks: niceTicks(0, fm, 3), yFmt: f0, series: [{ pts: M.frost.map((v, i) => [i + 0.5, v]), color: COL.rain, bars: true }, { pts: O.frost.map((v, i) => [i + 0.5, v]), color: 'var(--ink2)', width: 1.4 }], label: t('Frost days per month') },
      { rows: M.frost.map((v, i) => ({ x: i + 0.5, i })), text: r => `${monthName(r.i, 'long')} · ${M.frost[r.i]} ${t('frost days')} · ${O.frost[r.i]} (${srcName(other)})` });
    if (src === 'tmy') host.insertAdjacentHTML('beforeend', `<p class="wx-sub">${esc(t('Each month of the typical year is a real month of another year:'))} ${years.map(m => `${monthName(m.month - 1)} ${m.sourceYear}`).join(' · ')}.</p>`);
    stripView(host, w);
  }
  // the 365 days as cells, a row per month: click one to set the page's date
  function stripView(host, w) {
    const src = W.source(), days = W.daysOfYear(2025), D = days.map(d => W.daily(d, src));
    const key = strip === 'temp' ? 'tmean' : 'ghi', vals = D.map(d => d[key]), lo = Math.min(...vals), hi = Math.max(...vals);
    const col = v => { const k = (v - lo) / (hi - lo || 1); if (strip === 'temp') { const r = k < 0.5 ? 60 + 190 * k * 2 : 250, g = k < 0.5 ? 120 + 110 * k * 2 : 230 - 170 * (k - 0.5) * 2, b = k < 0.5 ? 235 - 40 * k * 2 : 195 - 150 * (k - 0.5) * 2; return `rgb(${r | 0},${g | 0},${b | 0})`; } return `rgb(${(70 + 185 * k) | 0},${(80 + 140 * k) | 0},${(120 - 60 * k) | 0})`; };
    const left = 30, cw = Math.max(5, (w - left - 4) / 31), ch = 11, h = 12 * ch + 4;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(t('Daily values of the year, a row per month'))}" font-size="9" font-family="inherit">`;
    const cur = W.mapDate(dateNow());
    days.forEach((d, i) => { const m = +d.slice(5, 7) - 1, dd = +d.slice(8, 10) - 1; s += `<rect class="wx-cell" data-d="${d}" x="${left + dd * cw}" y="${2 + m * ch}" width="${cw - 1}" height="${ch - 1}" fill="${col(vals[i])}"${d === cur ? ' stroke="var(--c-sel)" stroke-width="1.6"' : ''}><title>${esc(dateText(d) + ' · ' + (strip === 'temp' ? f1(vals[i]) + ' °C' : nf(vals[i], 1) + ' kWh/m²'))}</title></rect>`; });
    for (let m = 0; m < 12; m++) s += `<text x="${left - 4}" y="${2 + m * ch + 8}" text-anchor="end" fill="var(--dim)">${esc(monthName(m))}</text>`;
    const unitS = strip === 'temp' ? '°C' : 'kWh/m²';
    const el = document.createElement('div'); el.className = 'wx-chart';
    el.innerHTML = `<div class="ttl"><span>${esc(t('Every day of the year (a UTC day): click to go there'))}</span><span class="seg"><button class="segb" type="button" data-k="temp" aria-pressed="${strip === 'temp'}">${esc(t('Temperature'))}</button><button class="segb" type="button" data-k="ghi" aria-pressed="${strip === 'ghi'}">${esc(t('Irradiation'))}</button></span></div>${s}</svg><div class="wx-sub">${esc(f1(lo) + ' – ' + f1(hi) + ' ' + unitS)}</div>`;
    host.appendChild(el);
    el.querySelectorAll('.segb').forEach(b => { b.onclick = () => { strip = b.dataset.k; renderTab(true); }; });
    el.querySelectorAll('.wx-cell').forEach(c => { c.onclick = () => { const md = c.dataset.d.slice(5), yr = src === 'y2025' ? 2025 : +dateNow().slice(0, 4); app.sun.set({ date: yr + '-' + md }); }; });
  }

  // ---------- SPARQL ----------
  const PRE = 'PREFIX sosa: <http://www.w3.org/ns/sosa/>\nPREFIX w: <https://w3id.org/rete/cad/weather#>\nPREFIX wx: <https://w3id.org/rete/cad/fzk-haus/wx/>\nPREFIX time: <http://www.w3.org/2006/time#>\nPREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>\n';
  const QUERIES = () => [
    { label: t('The hottest day of 2025'), desc: t('The day with the highest daily maximum, its irradiation and mean temperature.'),
      q: PRE + 'SELECT ?date ?tmax_C ?ghi_kWh_m2 ?tmean_C WHERE {\n  wx:coll-y2025-day-tmax sosa:hasMember ?o . ?o sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmax_C .\n  wx:coll-y2025-day-ghi sosa:hasMember ?g . ?g sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?ghi_kWh_m2 .\n  wx:coll-y2025-day-tmean sosa:hasMember ?m . ?m sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmean_C .\n  ?day time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .\n} ORDER BY DESC(?tmax_C) LIMIT 1' },
    { label: t('Irradiation per month: typical year against 2025'), desc: t('Global horizontal irradiation per calendar month in kWh/m², the real year each typical month comes from.'),
      q: PRE + 'SELECT ?month ?tmy_kWh_m2 ?tmy_from_year ?y2025_kWh_m2 (ROUND((?y - ?t) * 10) / 10 AS ?diff_kWh_m2) WHERE {\n  wx:coll-tmy-month-ghi sosa:hasMember ?a . ?a w:calendarMonth ?month ; w:sourceYear ?tmy_from_year ; sosa:hasSimpleResult ?t .\n  wx:coll-y2025-month-ghi sosa:hasMember ?b . ?b w:calendarMonth ?month ; sosa:hasSimpleResult ?y .\n  BIND(?t AS ?tmy_kWh_m2) BIND(?y AS ?y2025_kWh_m2)\n} ORDER BY ?month' },
    { label: t('The five sunniest days of 2025'), desc: t('The days with the highest global irradiation, with their mean temperature.'),
      q: PRE + 'SELECT ?date ?ghi_kWh_m2 ?tmean_C WHERE {\n  wx:coll-y2025-day-ghi sosa:hasMember ?o . ?o sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?ghi_kWh_m2 .\n  wx:coll-y2025-day-tmean sosa:hasMember ?m . ?m sosa:phenomenonTime ?day ; sosa:hasSimpleResult ?tmean_C .\n  ?day time:hasBeginning ?b . ?b time:inXSDDateTimeStamp ?date .\n} ORDER BY DESC(?ghi_kWh_m2) LIMIT 5' },
  ];
  async function runQuery(k) {
    const Q = QUERIES()[k]; sparqlMsg = t('running on the weather graph…'); renderTab(true);
    try {
      const Qm = await import('./queries.js'); const j = await W.sparql(Q.q);
      if (app.console && app.console.setText) app.console.setText(Qm.QNS + '\n' + Q.q);
      const r = Qm.toResult(Q.label, j); r.query = Q.q; r.source = 'ready'; app.results.show(r, { open: true });
      sparqlMsg = t('{n} rows in {ms} ms. The rows are in the Results tab; the query is in the SPARQL tab (which queries the house graph: run it on the weather file).', { n: j.rows.length, ms: j.ms });
    } catch (e) { sparqlMsg = t('The weather graph could not be opened: {m}', { m: String(e.message || e).slice(0, 120) }); }
    renderTab(true);
  }

  // ---------- the side panel ----------
  const PRE_BTN = id => `<button class="btn sm" type="button" data-pre="${id}" aria-pressed="${W.scenario().preset === id}">${esc(t(PRESET_LABELS[id]))}</button>`;
  const tile = (k, v, sub) => `<div class="wx-tile"><div class="k">${esc(k)}</div><div class="v">${v}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
  const arrow = d => `<svg width="22" height="22" viewBox="-11 -11 22 22" aria-hidden="true"><circle r="10" fill="none" stroke="var(--line2,var(--line))"/><text y="-3.5" text-anchor="middle" font-size="6" fill="var(--dim)" transform="translate(0,-3)">${esc(t('N'))}</text><g transform="rotate(${(d + 180) % 360})"><path d="M0 -7L3 4L0 2L-3 4Z" fill="${COL.wind}"/></g></svg>`;
  function nowTiles(w) {
    if (!w) return `<p class="wx-sub">${esc(t('The weather is off: sun, shadows and the thermal day use the page\'s own typical day.'))}</p>`;
    const g = W.ground(), cond = VARIABLES.find(v => v.id === 'weather-conditions').values.find(x => x.id === w.conditions);
    const P = w.precip || 0, ptype = { none: t('none'), rain: t('rain'), sleet: t('sleet'), snow: t('snow'), hail: t('hail') }[w.precipType];
    const tiles = [
      tile(t('Temperature'), `${nf(ui.units === 'imperial' ? w.T * 9 / 5 + 32 : w.T, 1)}<small>${ui.units === 'imperial' ? '°F' : '°C'}</small>`, chip('weather-air-temperature', w.T)),
      tile(t('Humidity'), `${f0(w.RH)}<small>% rh</small>`, chip('weather-relative-humidity', w.RH)),
      tile(t('Wind'), `${nf(w.wind, 1)}<small>m/s</small> ${arrow(w.windDir)}`, `${esc(compass(w.windDir))} ${f0(w.windDir)}° · ${chip('weather-wind-speed', w.wind)}`),
      tile(t('Global irradiance'), `${f0(w.GHI)}<small>W/m²</small>`, `${esc(t('direct'))} ${f0(w.DNI)} · ${esc(t('diffuse'))} ${f0(w.DHI)}`),
      tile(t('Cloud cover'), `${f0(w.cloud * 100)}<small>%</small>`, (w.cloudApparent ? esc(t('apparent, from the sun')) + ' · ' : '') + chip('weather-cloud-cover', w.cloud * 100)),
      tile(t('Precipitation'), `${nf(P, 1)}<small>mm/h</small>`, `${esc(ptype)} · ${chip('weather-precipitation-rate', P)}${w.precipKnown ? '' : ' · ' + esc(t('not in the typical year'))}`),
      tile(t('Conditions'), esc(L(cond)), ''),
      tile(t('Snow on the ground'), `${nf(g.snowCm, 1)}<small>cm</small>`, chip('weather-snow-depth', g.snowCm)),
      tile(t('Ground wetness'), `${f0(g.wet * 100)}<small>%</small>`, chip('weather-ground-wetness', g.wet * 100)),
    ];
    return `<div class="wx-tiles">${tiles.join('')}</div><button class="btn sm" type="button" data-readings style="margin:0 0 6px">${esc(t('Show readings'))}</button>`;
  }
  function renderSide(force) {
    if (!W.active() && W.source() !== 'off') return;
    const sc = W.scenario(), s = W.source(), key = JSON.stringify([s, sc, lang, ui.units, W.fx(), dateNow(), Math.round(app.sun.get().time * 60), ui.theme]);
    if (!force && key === sideKey) return; const prevTop = sec.parentElement ? sec.parentElement.scrollTop : 0;
    // keep a slider that is being dragged
    if (!force && sec.contains(document.activeElement) && document.activeElement.type === 'range') { updateLive(); return; }
    sideKey = key; const w = W.now(), sim = W.simulated(), fx = W.fx();
    const ov = (id, label, min, max, step, val, unit, on) => `<div class="wx-ov"><label><input type="checkbox" data-ov="${id}" ${on ? 'checked' : ''}><span>${esc(label)}</span></label><input type="range" class="rng" data-sl="${id}" min="${min}" max="${max}" step="${step}" value="${val}" aria-label="${esc(label)}" style="flex:1.2" ${on ? '' : 'disabled'}><b data-v="${id}">${esc(unit)}</b></div>`;
    sec.innerHTML = `<p class="wx-sub">${esc(t('Hourly weather at the house, from the typical year and from 2025. Reanalysis on a grid of 10 to 25 km, not a station at the house.'))}</p>
      <div class="wx-seg" role="group" aria-label="${esc(t('Weather source'))}">${['tmy', 'y2025', 'off'].map(id => `<button class="btn sm${s === id ? ' on' : ''}" type="button" data-src="${id}" aria-pressed="${s === id}">${esc(srcName(id))}</button>`).join('')}</div>
      <p class="wx-sub" id="wxWhich">${esc(whichDay())}</p>
      ${s === 'off' ? '' : `<p class="wx-attr" id="wxAttr">${esc(W.attribution(s))}</p>`}
      ${sim ? `<div class="wx-banner" role="status"><span>${esc(t('Simulated weather: {what}. The graph\'s data is unchanged.', { what: W.describeScenario() }))}</span><button class="btn sm" type="button" data-reset>${esc(t('Reset'))}</button></div>` : ''}
      <details class="sec" open><summary>${esc(t('Now'))}</summary><div class="sec-b" id="wxNow">${nowTiles(w)}<div id="wxMini"></div></div></details>
      <details class="sec" ${s === 'off' ? '' : 'open'}><summary>${esc(t('Simulate'))}</summary><div class="sec-b">
        <p class="wx-sub">${esc(t('Presets change the whole day on top of the data: a simple scaling of the clear-sky sun, not a weather model.'))}</p>
        <div class="wx-pre">${PRESET_ORDER.map(PRE_BTN).join('')}</div>
        <div class="wx-ov"><span style="flex:1">${esc(t('Temperature offset'))}</span><input type="range" class="rng" data-sl="dT" min="-15" max="15" step="0.5" value="${sc.dT}" aria-label="${esc(t('Temperature offset'))}" style="flex:1.4"><b data-v="dT">${esc((sc.dT > 0 ? '+' : sc.dT < 0 ? '−' : '') + Math.abs(sc.dT) + ' K')}</b></div>
        ${ov('cloud', t('Cloud cover'), 0, 100, 5, Math.round((sc.cloud ?? (w ? w.cloud : 0.3)) * 100), Math.round((sc.cloud ?? (w ? w.cloud : 0.3)) * 100) + ' %', sc.cloud != null)}
        ${ov('rain', t('Rain'), 0, 20, 0.5, sc.rain ?? 0, (sc.rain ?? 0) + ' mm/h', sc.rain != null)}
        ${ov('wind', t('Wind'), 0, 25, 0.5, sc.wind ?? (w ? Math.round(w.wind * 2) / 2 : 3), (sc.wind ?? (w ? Math.round(w.wind * 2) / 2 : 3)) + ' m/s', sc.wind != null)}
        ${ov('windDir', t('Wind from'), 0, 359, 5, sc.windDir ?? (w ? Math.round(w.windDir / 5) * 5 : 270), (sc.windDir ?? (w ? Math.round(w.windDir / 5) * 5 : 270)) + '° ' + compass(sc.windDir ?? (w ? w.windDir : 270)), sc.windDir != null)}
        <p class="wx-sub">${esc(t('Cloud cover c scales the global irradiance by 1 − 0.75 c^3.4 and the direct beam by (1 − c)^2 on the clear-sky values; the rest is diffuse. Rain means at least 90 % cloud. Without a cloud setting the irradiance is the data\'s.'))}</p>
        <div class="grp" style="font-size:var(--fs-xs);color:var(--dim);margin:6px 0 2px">${esc(t('Find a day like this in the data'))}</div>
        <div class="wx-find">${['hottest', 'coldest', 'sunniest', 'dullest', 'windiest', 'wettest'].map(k => `<button class="btn sm" type="button" data-find="${k}" ${W.findDay(k) ? '' : 'disabled'} title="${esc(k === 'wettest' && s === 'tmy' ? t('The typical year has no precipitation') : '')}">${esc({ hottest: t('Hottest'), coldest: t('Coldest'), sunniest: t('Sunniest'), dullest: t('Dullest'), windiest: t('Windiest'), wettest: t('Wettest') }[k])}</button>`).join('')}</div>
      </div></details>
      <details class="sec" open><summary>${esc(t('Effects in the 3D view'))}</summary><div class="sec-b">
        <label class="opt"><input type="checkbox" data-look ${Object.values(fx).some(Boolean) ? 'checked' : ''}><span><b>${esc(t('Show the weather in the 3D view'))}</b></span></label>
        ${[['light', t('Sky and light')], ['clouds', t('Clouds')], ['rain', t('Rain and snow')], ['wind', t('Wind in the trees')]].map(([k, l]) => `<label class="opt"><input type="checkbox" data-fx="${k}" ${fx[k] ? 'checked' : ''}><span>${esc(l)}</span></label>`).join('')}
        <p class="wx-sub">${esc(t('Rain, snow and gusts move only while the scenery animation is on (Look, quality medium or high).'))}</p>
      </div></details>
      <details class="sec"><summary>${esc(t('Sources and limits'))}</summary><div class="sec-b">
        ${W.sources().map(x => `<p class="wx-attr"><b>${esc(x.label)}</b><br>${esc(x.attribution)}</p>`).join('')}
        <p class="wx-sub">${esc(t('The typical year is twelve real months of different years joined: not a real year and not a forecast. The year 2025 is a reanalysis for a grid cell about 1 km from the house.'))}</p>
        <p class="wx-sub">${esc(t('Weather variables (temperature, wind, precipitation, snow depth and others) are defined by the page and are listed in the States panel; they are not yet in the published graph.'))}</p>
      </div></details>`;
    if (sec.parentElement) sec.parentElement.scrollTop = prevTop;
    wireSide(); drawMini();
  }
  function updateLive() { const w = W.now(); const n = $('wxNow'); if (n && w) { const m = $('wxMini'); const keep = m; n.innerHTML = nowTiles(w); n.appendChild(keep); } drawMini(); }
  function drawMini() { const host = $('wxMini'); if (!host || !W.active()) return; dayCharts(host, Math.max(200, host.clientWidth || sec.clientWidth - 24 || 260), true); }
  function wireSide() {
    sec.querySelectorAll('[data-src]').forEach(b => { b.onclick = () => W.setSource(b.dataset.src); });
    sec.querySelectorAll('[data-pre]').forEach(b => { b.onclick = () => W.setScenario(b.dataset.pre); });
    const r = sec.querySelector('[data-reset]'); if (r) r.onclick = () => W.resetScenario();
    sec.querySelectorAll('[data-find]').forEach(b => { b.onclick = () => W.jumpTo(b.dataset.find); });
    const lk = sec.querySelector('[data-look]'); if (lk) lk.onchange = () => W.setFx({ light: lk.checked, clouds: lk.checked, rain: lk.checked, wind: lk.checked });   // one switch for the whole look; the four below are its parts
    sec.querySelectorAll('[data-fx]').forEach(b => { b.onchange = () => W.setFx({ [b.dataset.fx]: b.checked }); });
    const unit = { dT: v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v) + ' K', cloud: v => v + ' %', rain: v => v + ' mm/h', wind: v => v + ' m/s', windDir: v => v + '° ' + compass(v) };
    sec.querySelectorAll('[data-sl]').forEach(sl => {
      const id = sl.dataset.sl, lab = sec.querySelector(`[data-v="${id}"]`);
      sl.oninput = () => { const v = +sl.value; lab.textContent = unit[id](v); W.setScenario({ [id]: id === 'cloud' ? v / 100 : v }); };
    });
    sec.querySelectorAll('[data-ov]').forEach(cb => { cb.onchange = () => { const id = cb.dataset.ov, sl = sec.querySelector(`[data-sl="${id}"]`); W.setScenario({ [id]: cb.checked ? (id === 'cloud' ? +sl.value / 100 : +sl.value) : null }); }; });
  }

  // ---------- the tab ----------
  function renderTab(force) {
    if (!tab) return;
    const s = W.source(), key = JSON.stringify([s, W.scenario(), lang, ui.units, view, tbl, strip, dateNow(), Math.round(app.sun.get().time * 20), sparqlMsg, ui.theme, tab.clientWidth]);
    if (!force && key === tabKey) return; tabKey = key;
    const w = Math.max(280, Math.min(560, Math.floor((tab.clientWidth || 600) / ((tab.clientWidth || 600) > 700 ? 2 : 1) - 28)));
    tab.innerHTML = `<div class="wx-tab"><div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px"><span class="seg" role="group" aria-label="${esc(t('Weather view'))}">${[['day', t('The day')], ['year', t('The year')], ['sparql', t('SPARQL')]].map(([k, l]) => `<button class="segb" type="button" data-view="${k}" aria-pressed="${view === k}">${esc(l)}</button>`).join('')}</span><span class="wx-sub" style="margin:0;flex:1">${esc(whichDay())} · ${esc(srcName(s))}${W.simulated() ? ' · ' + esc(t('simulated')) + ': ' + esc(W.describeScenario()) : ''}</span>${view === 'day' ? `<button class="btn sm" type="button" data-tbl aria-pressed="${tbl}">${esc(t('Table'))}</button>` : ''}</div><div id="wxTabBody"></div></div>`;
    tab.querySelectorAll('[data-view]').forEach(b => { b.onclick = () => { view = b.dataset.view; renderTab(true); }; });
    const tb = tab.querySelector('[data-tbl]'); if (tb) tb.onclick = () => { tbl = !tbl; renderTab(true); };
    const body = $('wxTabBody');
    if (s === 'off') { body.innerHTML = `<p class="note">${esc(t('The weather is off. Pick a source in the Weather panel.'))}</p>`; return; }
    body.style.maxWidth = ''; if (view === 'day') { if (tbl) dayTable(body); else { body.className = 'wx-cols'; dayCharts(body, w, false); } }
    else if (view === 'year') { body.className = ''; body.style.maxWidth = Math.min(560, w + 20) + 'px'; yearView(body, Math.min(560, w + 20)); }
    else {
      body.innerHTML = `<p class="note">${esc(t('Ready queries on the weather graph (the .rete next to the weather file). They run in the page\'s engine, the rows go to the Results tab.'))}</p>${QUERIES().map((q, i) => `<button class="btn wx-q" type="button" data-q="${i}">${esc(q.label)}<small>${esc(q.desc)}</small></button>`).join('')}<p class="note" role="status">${esc(sparqlMsg)}</p>`;
      body.querySelectorAll('[data-q]').forEach(b => { b.onclick = () => runQuery(+b.dataset.q); });
    }
  }

  // ---------- the strip in the Sun panel, and the thermal panel's note ----------
  function renderStrip() {
    const el = $('wxStrip'); if (!el || !el.offsetParent) return;
    const w = W.now();
    el.innerHTML = w ? `<span>${icon('cloud')}</span> ${esc(t('Weather'))}: ${nf(ui.units === 'imperial' ? w.T * 9 / 5 + 32 : w.T, 1)} ${ui.units === 'imperial' ? '°F' : '°C'} · ${esc(t('cloud'))} ${f0(w.cloud * 100)} % · ${nf(w.wind, 1)} m/s ${esc(compass(w.windDir))}${(w.precip || 0) > 0.05 ? ' · ' + nf(w.precip, 1) + ' mm/h' : ''}${W.simulated() ? ' · ' + esc(t('simulated')) : ''} · <a href="#" data-open>${esc(t('open'))}</a>` : `${esc(t('Weather'))}: ${esc(t('off'))} · <a href="#" data-open>${esc(t('open'))}</a>`;
    const a = el.querySelector('[data-open]'); if (a) a.onclick = e => { e.preventDefault(); app.shell.openSide('weather'); };
  }
  function renderThermalNote() {
    const typ = $('thTyp'); if (!typ) return;
    let n = $('thWx'); if (!n) { n = document.createElement('div'); n.id = 'thWx'; n.className = 'note'; typ.after(n); }
    const on = W.active() && app.thermal && app.thermal.inputs.useWeather !== false;
    n.textContent = on ? t('Outdoor temperature and sun come from the weather: {source}{sim}. The clearness and min/max settings below are not used; set the weather to Off to use them.', { source: srcName(W.source()), sim: W.simulated() ? ', ' + t('simulated') : '' }) : '';
    n.style.display = on ? '' : 'none';
    for (const id of ['thClear', 'thTmin', 'thTmax']) { const e = $(id); if (e) e.disabled = !!on; }
  }

  // ---------- events ----------
  let raf = 0;
  const refresh = (force) => { if (raf) { raf.force = raf.force || force; return; } raf = { force }; requestAnimationFrame(() => { const f = raf.force; raf = 0; if (sideOpen()) renderSide(f); if (tabOpen()) renderTab(f); renderStrip(); renderThermalNote(); }); };
  app.on('weather', () => refresh(true)); app.on('time', () => refresh(false)); app.on('theme', () => refresh(true)); app.on('shellresize', () => refresh(false));
  app.on('panel', () => refresh(false)); app.on('tab', () => refresh(false)); app.on('thermal', () => renderThermalNote()); app.on('units', () => refresh(true));
  if (app.shell) { app.shell.onSide('weather', () => refresh(true)); app.shell.onTab('weather', () => refresh(true)); }
  // the strip: a line in the Sun panel under the moon
  const moon = $('moonRead'); if (moon && !$('wxStrip')) { const d = document.createElement('div'); d.id = 'wxStrip'; d.className = 'note'; moon.after(d); }
  if (app.shell) app.shell.onSide('sun', () => refresh(false));
  refresh(true);
  // the readings card of the weather: opened from the tiles of the Now section (a click on the button) and from the context menu on empty ground or sky
  sec.addEventListener('click', e => { if (e.target.closest('[data-readings]') && app.readings) app.readings.open('weather'); });
  const weatherSeries = () => {
    const SV = app.statevars; if (!SV || !W.active()) return []; const out = [];
    for (const vid of ['weather-air-temperature', 'weather-global-irradiance', 'weather-wind-speed', 'weather-relative-humidity', 'weather-cloud-cover', 'weather-precipitation-rate', 'weather-snow-depth']) {
      let v; try { v = SV.variable(vid); } catch { continue; }
      out.push({ kind: 'gauge', key: 'v|' + vid + '|' + SITE_THING, vid, tid: SITE_THING, v, temp: v.unit === 'DEG_C', label: SV.names.variable(vid), primary: false, room: null, get: () => SV.getValue(vid, SITE_THING) });
    }
    out.push({ kind: 'chip', key: 'wx|day', label: t('Today'), get: () => { const h = W.irradianceDay(dateNow(), { stepMinutes: 60 }); if (!h.length) return { text: '—', tone: 'off' }; const T = h.map(x => x.T); return { text: t('{min} to {max}', { min: fmt.temp(Math.min(...T)), max: fmt.temp(Math.max(...T)) }) + ' · ' + t('sun {n} kWh/m²', { n: nf(h.reduce((a, x) => a + x.ghi, 0) / 1000, 1) }), tone: 'on' }; } });
    out.push({ kind: 'chip', key: 'wx|src', label: t('Source'), get: () => ({ text: srcName(W.source()) + (W.simulated() ? ' + ' + t('what-if') : ''), tone: 'on' }) });
    return out;
  };
  const provide = () => app.readings.register({ id: 'weather', type: 'site', name: () => t('Weather'), series: weatherSeries });
  if (app.readings && app.readings.register) provide(); else app.on('readings-ready', provide);
  app.weatherUi = { render: () => { renderSide(true); renderTab(true); }, view: v => { view = v; renderTab(true); }, strip: () => $('wxStrip') && $('wxStrip').textContent, queries: () => QUERIES().map(q => q.label), runQuery };
}
