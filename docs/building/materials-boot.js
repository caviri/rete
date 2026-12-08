// The part of the Materials section that is there from the start: small, no data fetched. The section itself (materials-ui.js, swatches.js) and the lines of the
// bill of quantities are loaded when the panel opens, an element with a material is selected, a command or a tool asks for them.
//   app.loadMaterials()        -> the module (loads it once; resolves to app.materialsUi)
//   app.materialSwatch(id)     the sample of an element's main material as a canvas, or null the first time (it loads the module for the next call); the graph view's
//                              thumbnails look for it. A material id gives that material's sample.
// Terminal: materials [filter] · material <name> · buildup <name|element> · quantities [material|category] · purchase [trade]
import { app } from './app.js';
import { onSide, onTab } from './dashboard.js';
import { t } from './i18n.js';

let P = null;
const pos = a => (Array.isArray(a) ? a : (a && a._ ? a._ : []));   // the words after the command name
export function loadMaterials() {
  if (!(app.systems && app.systems.materials)) return Promise.reject(new Error('This page has no materials section: the services file is older than 2026-11-30.'));
  return P || (P = Promise.all([import('./materials-ui.js'), import('./swatches.js')]).then(([U, S]) => { U.initMaterialsUi(); app._swatches = S; return app.materialsUi; }).catch(e => { P = null; throw e; }));
}
const ready = () => !!(app.materialsUi && app.materialsUi.ready && app._swatches);

export function initMaterialsBoot() {
  app.loadMaterials = loadMaterials;
  app.materialSwatch = id => {
    if (!app.systems || !app.systems.materials) return null;
    if (!ready()) { loadMaterials().catch(() => {}); return null; }
    try {
      const mats = app.systems.materials.catalogue; let m = mats.find(x => x.id === id) || app.materialsUi.mainMaterial(id);
      return m ? app._swatches.swatchCanvas(m, 48) : null;
    } catch { return null; }
  };
  app.materialsUi = app.materialsUi || { ready: false, sectionFor: () => null, open: async id => { const u = await loadMaterials(); return u.open(id); }, openSheet: async (v, id) => { const u = await loadMaterials(); return u.openSheet(v, id); } };
  onTab('materials', () => { loadMaterials().then(u => u.drawTab()).catch(e => { const b = document.getElementById('tp-materials'); if (b) b.innerHTML = `<div class="empty" style="padding:var(--sp-4)">${t('The materials need the services file of 2026-11-30 or later (it has the materials section).')}</div>`; console.warn('[building] materials tab', e.message || e); }); });
  onSide('materials', () => { loadMaterials().then(u => u.draw()).catch(e => { const b = document.getElementById('mtBody'); if (b) b.innerHTML = `<div class="pad"><p class="note">${t('The materials need the services file of 2026-11-30 or later (it has the materials section).')}</p></div>`; console.warn('[building] materials', e.message || e); }); });
  registerTerminal();
}

function registerTerminal() {
  const reg = () => {
    if (!app.terminal || !app.terminal.register) return false;
    const U = async () => { await loadMaterials(); return app.materialsUi; };
    const num = (v, d = 2) => (v == null ? '' : Math.round(v * 10 ** d) / 10 ** d);
    app.terminal.register({ name: 'materials', summary: t('List the materials of the house'), usage: 'materials [filter]', group: 'materials',
      async run(args, io) { const u = await U(); const q = pos(args).join(' ').trim(); const rows = u.api.listMaterials({ query: q }); if (!rows.length) { io.error(t('No material matches "{q}".', { q })); return; } io.table(['id', t('Material'), t('Category'), 'IFC', 'ρ kg/m³', 'λ', t('Mass kg')], rows.map(r => ({ id: r.id.replace(/^mat-/, ''), label: r.label, category: r.category, ifc: r.fromIfc ? '✓' : '', rho: r.densityKgM3 ?? '', lambda: r.lambdaWmK ?? '', mass: num(r.massKgInHouse, 0) })), { keys: ['id', 'label', 'category', 'ifc', 'rho', 'lambda', 'mass'], onRow: r => u.open('mat-' + r.id) }); } });
    app.terminal.register({ name: 'material', summary: t('One material with its properties'), usage: 'material <name>', group: 'materials',
      async run(args, io) { const u = await U(); const key = pos(args).join(' ').trim(); if (!key) { io.error(t('Which material?'), 'material concrete'); return; } let m; try { m = u.api.getMaterial(key); } catch (e) { io.error(e.message); return; }
        io.kv([[t('Material'), m.labels.en], ['id', m.id], [t('Category'), m.category], [t('Source'), m.fromIfc ? t('from the IFC') : t('designed')], ...Object.entries(m.props).map(([k, p]) => [k, (typeof p.value === 'object' ? JSON.stringify(p.value) : p.value) + (p.unit && p.unit !== '1' ? ' ' + p.unit : '') + '  [' + p.source + ']']), [t('Mass in the house'), num(m.totals.massKg, 0) + ' kg'], [t('Elements'), m.elementCount]]); u.open(m.id); } });
    app.terminal.register({ name: 'buildup', summary: t('A build-up: layers, U-value, temperatures'), usage: 'buildup <name|element id>', group: 'materials',
      async run(args, io) { const u = await U(); const key = pos(args).join(' ').trim(); if (!key) { io.table(['id', t('Build-up'), t('Number of layers'), 'U', t('Elements')], u.api.listBuildUps().map(b => ({ id: b.id, label: b.label, layers: b.layers, u: b.uComputed ?? '', n: b.elements })), { keys: ['id', 'label', 'layers', 'u', 'n'], onRow: r => u.openSheet('buildups', r.id) }); return; }
        let b; try { b = u.api.getBuildUp(key); } catch (e) { io.error(e.message); return; }
        io.kv([[t('Build-up'), b.labels.en], ['U computed', b.uValue.computed ?? '—'], ['U declared', b.uValue.declared ?? '—'], [t('Thickness'), num(b.totalThicknessM * 1000, 0) + ' mm']].concat(b.steady ? [[t('Surface outside'), b.steady.surfaceOutsideC + ' °C'], [t('Surface inside'), b.steady.surfaceInsideC + ' °C']] : []));
        io.table(['#', t('Layer'), 'mm', t('Function')], b.layers.map(l => ({ n: l.order, m: l.label, mm: num(l.thicknessM * 1000, 1), f: l.function })), { keys: ['n', 'm', 'mm', 'f'] }); u.openSheet('buildups', b.id); } });
    app.terminal.register({ name: 'quantities', summary: t('The bill of quantities, by material or category'), usage: 'quantities [material|category]', group: 'materials',
      async run(args, io) { const u = await U(); const key = pos(args).join(' ').trim(); let o = {}; if (key) { if (u.api.categories().some(c => c.id === key)) o.category = key; else o.material = key; }
        let r; try { r = await u.api.getQuantities({ ...o, limit: 60 }); } catch (e) { io.error(e.message); return; }
        io.kv([[t('Lines'), r.lines], ['m³', r.totals.volumeM3], ['m²', r.totals.areaM2], ['m', r.totals.lengthM], [t('Mass kg'), r.totals.massKg]]);
        io.table([t('Material'), t('Category'), 'm³', 'm²', 'm', t('count'), 'kg'], r.byMaterial.map(x => ({ m: x.material.replace(/^mat-/, ''), c: x.category, v: x.volumeM3 ?? '', a: x.areaM2 ?? '', l: x.lengthM ?? '', n: x.count ?? '', k: x.massKg ?? '' })), { keys: ['m', 'c', 'v', 'a', 'l', 'n', 'k'] }); } });
    app.terminal.register({ name: 'purchase', summary: t('The purchase list, quantities only'), usage: 'purchase [trade]', group: 'materials',
      async run(args, io) { const u = await U(); const key = pos(args).join(' ').trim(); const r = u.api.getPurchaseList(r0(key, u)); if (!r.lines) { io.error(t('No line matches.'), r.trades.join(', ')); return; }
        io.text(t('{n} lines. No prices: quantities only.', { n: r.lines })); io.table([t('Item'), t('Net'), t('Waste %'), t('To order'), t('Unit')], r.items.map(x => ({ i: x.label, n: x.net, w: x.wastePct, o: x.order, u: x.unit })), { keys: ['i', 'n', 'w', 'o', 'u'] }); } });
  };
  const r0 = (key, u) => (!key ? {} : u.api.getPurchaseList({}).trades.includes(key) ? { trade: key } : { query: key });
  if (!reg()) app.on('terminal-ready', reg);
}
