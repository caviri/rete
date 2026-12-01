// The "Land" section of the Display panel and the card of a plant. The section is drawn by display-panel.js (app.land.ui.html(), app.land.ui.sync(box)); its switches are
// listened to here (delegation on the panel body: the panel redraws its HTML, the body stays). Everything is one change on app.land (set, setYears): the events do the rest.
// Content: contour lines, kinds of land, soil units (with their legend), the root space, the years slider (0..60), the foliage by temperature (a line per species), the conflicts
// of the roots and crowns with the buried runs, the foundation, the pool and the lines (a click selects the thing), and the honesty line (designed, typical values, not a survey).
import { app } from './app.js';
import { t, locale } from './i18n.js';
import { $, esc } from './shared.js';

const KINDS = ['root-zone-run', 'root-zone-run-at-maturity', 'foundation-near', 'pool-shell-near', 'crown-overhangs-roof', 'crown-near-overhead-line', 'root-protection-area-run'];
const dateText = d => { if (!d) return ''; const dt = new Date(Date.UTC(2025, 0, d.doy)); return dt.toLocaleDateString(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }); };

export function initLandUi() {
  const L = app.land; if (!L || L.ui) return null;
  let card = null, openConf = false;
  const sunDate = () => { try { return app.sun.get().date; } catch { return ''; } };
  const yearsText = n => (n === 0 ? t('today') : t('+{n} years', { n }) + ' · ' + (new Date().getFullYear() + n));

  // ------------------------------------------------------------ the phenology lines: "Lime: full leaf · budburst was 12 Apr"
  function phenoLines() {
    const seen = new Set(), out = [];
    for (const p of L.trees()) {
      if (seen.has(p.species)) continue; seen.add(p.species);
      const f = L.phenology(p.species); if (!f) continue; const b = f.dates && f.dates.budburst;
      const was = b && f.dayIndex + 1 >= b.doy;
      let tail = '';
      if (f.evergreen) tail = t('evergreen');
      else if (b) tail = (was ? t('budburst was {d}', { d: dateText(b) }) : t('budburst expected {d}', { d: dateText(b) }));
      out.push({ species: p.species, name: L.speciesName(p.species), stage: L.stageLabel(f.stage), colour: f.colour, tail, source: f.source });
    }
    return out;
  }
  const sourceText = () => { const f = L.phenology(L.trees()[0].species); if (!f) return ''; return f.source === 'calendar' ? t('No weather source is active: the typical calendar of the data is used.') : t('Foliage from the temperature of the weather source: {s}', { s: f.source === 'y2025' ? '2025' : t('typical year') }); };

  function conflictRows() {
    const s = L.get(); return L.conflicts().filter(c => c.active).sort((a, b) => (a.risk === b.risk ? 0 : a.risk === 'medium' ? -1 : 1)).map(c => {
      const p = L.plant(c.tree), kind = L.data.i18n.conflictKinds[c.kind] ? L.pick(L.data.i18n.conflictKinds[c.kind]) : c.kind;
      return `<button class="row land-conf" type="button" data-land-conf="${esc(c.id)}" title="${esc(kind)}"><span>${esc(L.speciesName(p.species))} → ${esc(c.other)}</span><span class="m">${esc(c.risk === 'medium' ? t('medium') : t('low'))}${c.atMatureOnly ? ' · ' + esc(t('at maturity')) : ''}</span></button>`;
    }).join('') || `<p class="note">${esc(t('No conflicts at this age.'))}</p>`;
  }
  function legendHtml() { return L.soils().filter(s => s.areaInPlotM2 > 0).map(s => `<div class="row"><span><span class="swatch" style="background:${esc(s.colour)}"></span> ${esc(s.label.replace(/ \(.*$/, ''))}</span><span class="m">${Math.round(s.areaInPlotM2)} m²</span></div>`).join(''); }

  function html() {
    const S = L.get(), ck = (k, label, on) => `<label class="opt"><input type="checkbox" data-land="${k}"${on ? ' checked' : ''}><span>${esc(label)}</span></label>`;
    const ph = phenoLines().map(q => `<div class="row land-ph"><span><span class="swatch" style="background:${esc(q.colour)}"></span> ${esc(q.name)}: ${esc(q.stage)}</span><span class="m">${esc(q.tail)}</span></div>`).join('');
    return `<div id="landSec">
      ${ck('contours', t('Relief: contour lines'), S.contours)}${ck('covers', t('Kinds of land'), S.covers)}${ck('soil', t('Soil units'), S.soil)}<div class="land-legend"${S.soil ? '' : ' hidden'}>${legendHtml()}</div>${ck('roots', t('Root space'), S.roots)}
      <div class="grp">${esc(t('Years from now'))}</div>
      <div class="row"><input type="range" min="0" max="60" step="1" value="${S.years}" data-land="years" aria-label="${esc(t('Years from now'))}" style="flex:1"><span class="m" data-land-years>${esc(yearsText(S.years))}</span></div>
      <div class="grp">${esc(t('Foliage by temperature'))}</div>${ph}<p class="note" data-land-src>${esc(sourceText())}</p>
      <div class="grp">${esc(t('Conflicts of roots and crowns'))}</div><div data-land-conflicts>${conflictRows()}</div>
      <p class="note">${esc(t('Designed and typical values, not a survey: the soils, the growth curves, the rooting rules and the foliage parameters are typical, not measured.'))}</p></div>`;
  }
  function sync(box) {
    const root = box && box.querySelector('#landSec'); if (!root) return;
    const S = L.get();
    for (const k of ['contours', 'covers', 'soil', 'roots']) { const i = root.querySelector(`input[data-land="${k}"]`); if (i && i.checked !== S[k]) i.checked = S[k]; }
    const r = root.querySelector('input[data-land="years"]'); if (r && +r.value !== S.years) r.value = S.years;
    const y = root.querySelector('[data-land-years]'); if (y) y.textContent = yearsText(S.years);
    const lg = root.querySelector('.land-legend'); if (lg) lg.hidden = !S.soil;
    const cf = root.querySelector('[data-land-conflicts]'); if (cf) cf.innerHTML = conflictRows();
    const phs = root.querySelectorAll('.land-ph'); if (phs.length) { const lines = phenoLines(); phs.forEach((el, i) => { const q = lines[i]; if (q) el.innerHTML = `<span><span class="swatch" style="background:${esc(q.colour)}"></span> ${esc(q.name)}: ${esc(q.stage)}</span><span class="m">${esc(q.tail)}</span>`; }); }
    const src = root.querySelector('[data-land-src]'); if (src) src.textContent = sourceText();
  }

  // ------------------------------------------------------------ the card of a plant
  function cardData(id) {
    const s = L.plant(id); if (!s) return null; const raw = L.plantRaw(id), f = L.phenology(s.species), r = s.root, m = raw.mat, sp = L.data.species[s.species] || {};
    return { id, kind: s.kind, names: { en: sp.names && sp.names.en, es: sp.names && sp.names.es, de: sp.names && sp.names.de }, scientific: sp.scientific, heightM: s.heightM, dbhCm: s.dbhCm, ageYears: s.ageYears, crownWidthM: s.crownRadiusM * 2, matureHeightM: m ? m.heightM : null, soil: L.soilAt(s.x, s.y) && L.soilAt(s.x, s.y).label, soilId: s.soil, cover: s.cover,
      root: { plateRadiusM: r.plateRadiusM, protectionRadiusM: r.rpaRadiusM, bodyRadiusM: r.bodyRadiusM, depthM: r.depthM, availableM3: r.availableM3, neededM3: r.neededM3, sufficiency: r.sufficiency },
      stage: f && f.stage, leaf: f && f.leaf, conflicts: L.conflicts().filter(c => c.tree === id && c.active).map(c => ({ id: c.id, kind: c.kind, other: c.other, risk: c.risk })) };
  }
  function showCard(id) {
    const d = cardData(id); if (!d) return;
    if (!card) { card = document.createElement('div'); card.id = 'landCard'; card.setAttribute('role', 'dialog'); card.style.cssText = 'position:fixed;z-index:31;right:72px;top:64px;width:292px;max-height:70vh;overflow:auto;padding:10px 12px;border-radius:10px;background:var(--panel, rgba(22,26,32,.97));color:var(--text, #e8ecef);border:1px solid var(--line, rgba(255,255,255,.14));font:12.5px/1.45 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35)'; document.body.appendChild(card); card.addEventListener('click', e => { if (e.target.closest('[data-card-close]')) hideCard(); const c = e.target.closest('[data-land-conf]'); if (c) gotoConflict(c.dataset.landConf); }); }
    const n = x => x.toFixed(1), suf = d.root.sufficiency, col = suf < 1 ? '#e5484d' : suf < 2 ? '#f0a020' : '#46a758';
    const row = (k, v) => `<div style="display:flex;justify-content:space-between;gap:10px"><span style="opacity:.7">${esc(k)}</span><span>${v}</span></div>`;
    card.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:start"><div><b style="font-size:14px">${esc(L.pick(L.data.species[L.plantRaw(id).species].names))}</b><br><i style="opacity:.8">${esc(d.scientific || '')}</i><br><span style="opacity:.75">${esc(d.names.en || '')} · ${esc(d.names.es || '')} · ${esc(d.names.de || '')}</span></div><button type="button" data-card-close class="btn sm" aria-label="${esc(t('Close'))}">×</button></div>
      <div style="margin:6px 0">${row(t('Height'), n(d.heightM) + ' m' + (d.matureHeightM ? ' <span style="opacity:.6">(' + esc(t('mature')) + ' ' + n(d.matureHeightM) + ')</span>' : ''))}${row(t('Trunk diameter (DBH)'), n(d.dbhCm) + ' cm')}${row(t('Age'), Math.round(d.ageYears) + ' ' + esc(t('years')))}${row(t('Crown width'), n(d.crownWidthM) + ' m')}${row(t('Soil unit'), esc((d.soil || d.soilId || '').replace(/ \(.*$/, '')))}${row(t('Foliage'), esc(d.stage ? L.stageLabel(d.stage) : ''))}</div>
      <div style="margin:6px 0"><b>${esc(t('Root space'))}</b>${row(t('Root plate'), n(d.root.plateRadiusM) + ' m')}${row(t('Protection area'), n(d.root.protectionRadiusM) + ' m')}${row(t('Rooting body'), n(d.root.bodyRadiusM) + ' × ' + n(d.root.depthM) + ' m')}${row(t('Available / needed'), n(d.root.availableM3) + ' / ' + n(d.root.neededM3) + ' m³')}${row(t('Sufficiency ratio'), `<b style="color:${col}">${suf.toFixed(2)}</b>`)}</div>
      ${d.conflicts.length ? `<div><b>${esc(t('Conflicts'))}</b>${d.conflicts.map(c => `<button class="row land-conf" type="button" data-land-conf="${esc(c.id)}" style="width:100%"><span>${esc(c.other)}</span><span class="m">${esc(c.risk === 'medium' ? t('medium') : t('low'))}</span></button>`).join('')}</div>` : ''}
      <p style="opacity:.6;margin:6px 0 0">${esc(t('Designed and typical values, not a survey.'))}</p>`;
    card.hidden = false; app.emit('land', { what: 'card', id });
    return d;
  }
  function hideCard() { if (card) card.hidden = true; if (L.selected()) L.selectPlant(null); }
  function gotoConflict(cid) {
    const c = L.highlight(cid); if (!c) return null;
    try { if (app.select) app.select(c.other); } catch { /* not a thing of the 3D model (a roof, a building): the glow line shows it */ }
    app.requestRender(); return c;
  }

  // ------------------------------------------------------------ events
  const box = () => $('displayBody');
  document.addEventListener('change', e => {
    const i = e.target.closest && e.target.closest('input[data-land]'); if (!i || !box() || !box().contains(i)) return;
    if (i.dataset.land === 'years') return;   // the input event below
    const k = i.dataset.land, o = { [k]: i.checked }; if (k === 'soil' && i.checked) o.covers = true; L.set(o);
  });
  document.addEventListener('input', e => { const i = e.target.closest && e.target.closest('input[data-land="years"]'); if (i && box() && box().contains(i)) L.setYears(+i.value); });
  document.addEventListener('click', e => { const c = e.target.closest && e.target.closest('#landSec [data-land-conf]'); if (c) gotoConflict(c.dataset.landConf); });
  app.on('land', e => { if (!e) return; if (e.what === 'select') { const id = L.selected(); if (id) showCard(id); else if (card) card.hidden = true; } else if (e.what === 'years' && card && !card.hidden && L.selected()) showCard(L.selected()); });
  L.ui = { html, sync, card: cardData, showCard, hideCard, gotoConflict, phenoLines };
  app.emit('land', { what: 'ui' });
  return L.ui;
}
