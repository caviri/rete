// The Brick section of the Services panel (a section of its own, no rail entry, like Gases and Acoustics): what Brick 1.5.0 types in the house and what it does not, the classes used
// with their counts (a click selects the things of the class in 3D, the way a query's answer is lit), the colouring of the things by the root of their class with its legend, the
// result of Brick's own shape check as the data states it, and the link to https://brickschema.org. Everything comes from app.brick (brick.js). It draws only while open.
import { app } from './app.js';
import { t, L, dl, fmtNum } from './i18n.js';
import { esc } from './shared.js';

export function initBrickUi(api) {
  const host = document.getElementById('scenSec') || document.getElementById('svcView');
  if (!api || !host || document.getElementById('brickSec')) return null;
  const B = api.data;
  const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'brickSec';
  sec.innerHTML = `<summary>${esc(t('Brick'))}</summary><div class="sec-b" id="brickBody"></div>`;
  host.insertAdjacentElement(host.id === 'scenSec' ? 'beforebegin' : 'afterend', sec);
  const body = sec.querySelector('#brickBody');
  const q = text => `<span lang="en" data-quoted="Brick ${esc(B.version)}">${esc(text)}</span>`;
  const row = (a, b) => `<div class="row"><span>${esc(a)}</span><span>${b}</span></div>`;
  const GROUPS = [
    ['equipment', t('Things'), t('Select the {n} things of this class in 3D'), 'things'],
    ['points', t('Points'), t('Select the things that own the {n} points of this class'), 'points'],
    ['systems', t('Systems and collections'), t('Select the classed things of the {n} systems and collections of this class'), 'systems'],
  ];
  const typeName = type => dl('nodeTypes', type, type);

  function classGroup([g, title, tip]) {
    const list = api.classList(g); if (!list.length) return '';
    const items = list.map(c => `<div class="row" style="margin:1px 0"><button type="button" class="lnk" data-brick-class="${esc(c.name)}" data-group="${g}" title="${esc(tip.replace('{n}', c.count))}">${q(c.label)}</button>${c.generic ? `<span class="note" data-generic title="${esc(t('A generic Brick class: Brick has no more specific class for this kind of thing.'))}">${esc(t('generic class'))}</span>` : ''}<b data-n>${fmtNum(c.count)}</b></div>`).join('');
    return `<details class="dgrp" data-brick-group="${g}" style="margin:4px 0"><summary><span class="dn">${esc(title)}</span><span class="badge">${list.length}</span></summary><div class="dgb" style="max-height:260px;overflow:auto">${items}</div></details>`;
  }
  function withoutClass() {
    const list = api.typesWithoutClass(); if (!list.length) return '';
    const n = list.reduce((a, u) => a + u.count, 0);
    const items = list.map(u => `<div style="margin:3px 0"><div class="row" style="margin:0"><button type="button" class="lnk" data-brick-type="${esc(u.type)}">${esc(typeName(u.type))}</button><b>${fmtNum(u.count)}</b></div><div class="note" style="margin:0 0 2px 8px">${esc(L(u.reason))}</div></div>`).join('');
    return `<details class="dgrp" data-brick-group="none" style="margin:4px 0"><summary><span class="dn">${esc(t('Without a Brick class'))}</span><span class="badge">${fmtNum(n)}</span></summary><div class="dgb" style="max-height:260px;overflow:auto"><div class="note">${esc(t('Brick has no class for these kinds of thing. They keep their sys: type. Click a type to select them.'))}</div>${items}</div></details>`;
  }
  function validation() {
    const V = B.validation; if (!V) return '';
    const all = V.violations.reduce((a, v) => a + v.count, 0), feeds = V.violations.filter(v => /feeds/.test(v.shape)).reduce((a, v) => a + v.count, 0);
    const detail = V.violations.map(v => `<div style="margin:4px 0"><div class="row" style="margin:0"><span>${esc(/feeds/.test(v.shape) ? t('on brick:feeds') : t('in Brick\'s own file'))}</span><b>${fmtNum(v.count)}</b></div><div class="note" style="margin:0 0 2px 8px"><code>${esc(v.shape)}</code></div><div class="note" lang="en" data-quoted="validation record" style="margin:0 0 2px 8px">${esc(v.why)}</div></div>`).join('');
    return `<h4 style="margin:12px 0 4px">${esc(t('Brick\'s own shapes'))}</h4>
      <p class="note" data-brick-validation>${esc(t('Brick\'s own shapes ({tool}, Brick {v}) report {n} results on this graph. {m} of them are on brick:feeds edges: Brick\'s shape for the source does not accept the thing it feeds, often because that thing has no Brick class. {k} are in Brick\'s own file. They were not fixed: the supply edges stay, also where Brick\'s shapes do not accept the pair.', { tool: V.tool, v: V.brickVersion, n: fmtNum(all), m: fmtNum(feeds), k: fmtNum(all - feeds) }))}</p>
      <details class="dgrp"><summary><span class="dn">${esc(t('Results by shape'))}</span></summary><div class="dgb"><div class="note">${esc(t('The record of the check, in English as the tool printed it.'))}</div>${detail}</div></details>`;
  }
  function draw() {
    const c = api.counts(), total = c.nodesWithClass + c.nodesWithoutClass, on = api.colouring(), legend = api.colourLegend();
    const lg = legend.map(r => `<div class="row" data-brick-legend="${esc(r.id)}"><span><i style="display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;background:${esc(r.color)}"></i>${esc(r.label)}</span><b>${fmtNum(r.count)}</b></div>`).join('');
    body.innerHTML = `<p class="note" data-brick-note>${esc(L(B.note))}</p>
      ${B.technicalNote ? `<details class="dgrp" data-brick-technical style="margin:4px 0"><summary><span class="dn">${esc(t('Technical notes'))}</span></summary><div class="dgb"><p class="note" data-brick-technical-text>${esc(L(B.technicalNote))}</p></div></details>` : ''}
      ${row(t('Things with a Brick class'), `<b data-c="withClass">${fmtNum(c.nodesWithClass)}</b> ${esc(t('of {n}', { n: fmtNum(total) }))}`)}
      ${row(t('Things without one'), `<b data-c="without">${fmtNum(c.nodesWithoutClass)}</b> · ${esc(t('{n} types', { n: fmtNum(c.unmappedTypes) }))}`)}
      ${row(t('Classes used'), `<b data-c="classes">${fmtNum(c.classesUsed)}</b>`)}
      ${row(t('Points (simulated)'), `<b data-c="points">${fmtNum(c.points)}</b> · ${esc(t('{n} left out', { n: fmtNum(c.pointsSkipped) }))}`)}
      ${row(t('Systems typed'), `<b data-c="systems">${fmtNum(c.systemsMapped)}</b> ${esc(t('of {n}', { n: fmtNum((app.systems.systems || []).length) }))}`)}
      ${row(t('Places (RealEstateCore)'), `<b data-c="places">${fmtNum(c.places)}</b>`)}
      <p class="note">${esc(t('Points are simulated or designed, never measured. A point is given only where its owner has a Brick or RealEstateCore class.'))}</p>
      <label class="opt"><input type="checkbox" id="brickColour"${on ? ' checked' : ''}>${esc(t('Colour the things by Brick class'))}</label>
      <div id="brickLegend">${on ? lg : ''}</div>
      ${on ? `<p class="note">${esc(t('The things are inside the walls: turn on X-ray to see them.'))}</p>` : ''}
      ${GROUPS.map(classGroup).join('')}
      ${withoutClass()}
      ${validation()}
      <p class="note"><a href="${esc(B.source)}" target="_blank" rel="noopener noreferrer">brickschema.org</a> · ${esc(t('Brick {v}', { v: B.version }))}</p>`;
    const cb = body.querySelector('#brickColour'); if (cb) cb.onchange = () => { try { api.setColour(cb.checked); } catch (e) { app.log && app.log('warn', 'brick', e.message); } };
    body.querySelectorAll('[data-brick-class]').forEach(b => { b.onclick = () => { try { api.selectClass(b.dataset.brickClass, b.dataset.group); } catch (e) { app.notify && app.notify(String(e.message || e)); } }; });
    body.querySelectorAll('[data-brick-type]').forEach(b => { b.onclick = () => { try { api.selectUnmapped(b.dataset.brickType); } catch (e) { app.notify && app.notify(String(e.message || e)); } }; });
  }
  sec.addEventListener('toggle', () => { if (sec.open) draw(); });
  app.on('brickcolour', () => { if (sec.open) draw(); });
  const ui = { section: sec, draw, open: () => { if (app.shell && app.shell.openSide) app.shell.openSide('services'); requestAnimationFrame(() => { sec.open = true; sec.scrollIntoView({ block: 'start' }); }); } };
  app.brickUi = ui;
  return ui;
}
