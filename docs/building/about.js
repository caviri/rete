// The About dialog. Short, plain text. Numbers, titles and licences are read from the dataset card in the .rete (through
// the engine), the shortcuts from the command table, the tool list from the registered WebMCP tools.
// The text is in the page's language; for the get_about tool (aboutAsData) it is rendered in English (`en` below).
import { app } from './app.js';
import { esc, $, ui, nf } from './shared.js';
import { icon } from './icons.js';
import { shortcutTable, THEN } from './commands.js';
import { getEngine } from './queries.js';
import { t, locale, lang } from './i18n.js';

const SECTIONS = [['page', 'This page'], ['house', 'The house'], ['datasets', 'The three data sets'], ['data', 'Data files'], ['model', 'Model notes'], ['shortcuts', 'Shortcuts'], ['webmcp', 'WebMCP'], ['links', 'Links']];
const HOUSE_JSON = 'https://data.graphplaza.com/cad/fzk-viewer.json';
const HOUSE_RETE = 'https://data.graphplaza.com/cad/fzk-haus-2016-12-21.rete';
const fill = (s, v) => (v ? String(s).replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m)) : s);
const fmtBytes = (n, T = t) => (n == null ? T('size unknown') : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : nf(n / 1048576, 1) + ' MB');

async function fileSize(url) {
  try { const e = performance.getEntriesByType('resource').find(r => r.name.split('?')[0] === url); if (e && (e.encodedBodySize || e.decodedBodySize)) return e.decodedBodySize || e.encodedBodySize; } catch { /* none */ }
  try { const r = await fetch(url, { method: 'HEAD' }); const n = +r.headers.get('content-length'); if (n) return n; } catch { /* offline */ }
  return null;
}
const li = a => `<ul>${a.map(x => `<li>${x}</li>`).join('')}</ul>`;

// the data as English text (it is also what the get_about tool returns); render() translates it for the dialog
export async function aboutData() {
  const card = (app.graphInfo && app.graphInfo.card) || null; const info = app.graphInfo || null;
  const files = [
    { role: 'House geometry and index', url: HOUSE_JSON, name: 'fzk-viewer.json' },
    ...(app.systems ? [{ role: 'Services, structure and thermal inputs (JSON index)', url: app.SYSTEMS_JSON, name: String(app.SYSTEMS_JSON).split('/').pop() }] : []),
    ...(app.systems && app.systems.materials && app.SYSTEMS_QUANTITIES ? [{ role: 'Bill of quantities lines of the materials (fetched when the Materials sheet opens)', url: app.SYSTEMS_QUANTITIES, name: String(app.SYSTEMS_QUANTITIES).split('/').pop() }] : []),
    { role: app.systems ? 'The graph the queries run on: house, services, structure, state variables' : 'The graph the queries run on: the house', url: info ? info.url : (app.systems ? app.SYSTEMS_RETE : HOUSE_RETE), name: String(info ? info.url : (app.systems ? app.SYSTEMS_RETE : HOUSE_RETE)).split('/').pop() },
  ];
  for (const f of files) f.size = f.url === (info && info.url) && info.bytes ? info.bytes : await fileSize(f.url);
  return { card, triples: info ? info.triples : null, files, graph: info ? (info.combined ? 'house and services' : 'house only') : 'not loaded yet' };
}
const cardLine = (c, k) => (c && c[k] != null && c[k] !== '' ? String(c[k]) : null);

async function render(key, box, en = false) {
  const T = (s, v) => (en ? fill(s, v) : t(s, v));
  if (key === 'page') {
    box.innerHTML = `<h3>${T('This page')}</h3><p>${T('A 3D viewer for one house with a knowledge graph behind it. Everything you click in the 3D view is a thing in the graph, and the graph answers SPARQL queries that run in your browser, on a <code>.rete</code> file.')}</p>
      <p>${T('The menus and panels around the 3D view change what is drawn, move the sun, switch devices on and off, run what-if scenarios and a day of thermal simulation. The SPARQL tab runs your own queries; the rows come back as a table and light up in 3D. The Validate tab checks the graph against SHACL shapes, with examples from the data. The graph tab shows the same things as a clustered network. Every action is also a tool for a browser agent, see WebMCP.')}</p>
      <p>${T('Everything is computed in the page. Nothing is sent to a server except the data files, which are fetched once.')}</p>`;
  } else if (key === 'house') {
    box.innerHTML = `<h3>${T('The house')}</h3><p>${T('<b>FZK-Haus</b> is a small two-storey single-family house, an IFC4 sample from the Karlsruhe Institute of Technology (KIT), distributed with the IBPSA Project 1 test files.')}</p>
      <p><b>${T('Real, from the IFC:')}</b></p>${li([T('walls, slabs, doors, windows, the stair, the roof and the seven rooms, with their geometry'), T('material names, wall and slab thicknesses, the U-values of windows and doors'), T('the site: latitude, longitude, elevation and the direction of true north (the house is turned 50 degrees)')])}
      <p><b>${T('A designed example, not from the IFC:')}</b></p>${li([T('all building services: electrical, lighting, network, water, drainage, heating, ventilation, cooling and safety, with their cables, pipes and ducts'), T('the structure additions: foundations, ring beams, lintels, bracing, collar ties and the load paths'), T('the thermal assumptions: layer build-ups, g-values, set points, internal gains, typical outdoor temperatures'), T('the time zone, the hinge side of doors, timber strength class C24')])}
      <p>${T('Cables are drawn thicker than they are, so they can be seen.')}</p>`;
  } else if (key === 'datasets') {
    const W = app.weather, srcs = W ? W.sources() : [], pickL = l => (l && typeof l === 'object' ? l[lang] || l.en : l);
    const a = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;
    box.innerHTML = `<h3>${T('The three data sets')}</h3><p>${T('The page reads three data sets. Each has its own source, its own licence and its own limits.')}</p>
      <h4>${T('The house')}</h4><p>${T('FZK-Haus, an IFC4 sample of the Karlsruhe Institute of Technology (KIT), distributed with the IBPSA Project 1 test files. The walls, slabs, doors, windows, roof and rooms with their geometry are real.')} ${a('https://github.com/ibpsa/project1-wp-2-2-bim', 'ibpsa/project1-wp-2-2-bim')}</p>
      <h4>${T('The building services')}</h4><p>${T('A designed, synthetic layer on that house: electrical, lighting, network, water, drainage, heating, ventilation, safety, the solar array with inverter and battery, and the connections to the street. None of it is in the IFC, and none of it is a real installation. The energy and thermal models on it are simple and use typical figures. Licence: CC0 1.0.')}</p>
      ${app.systems && app.systems.materials ? `<p>${T('It also holds the material list of the house: {n} materials, {b} build-ups with layers, a bill of quantities and a purchase list. The property values are typical textbook values and the build-ups are designed (the IFC names few materials and no insulation); the quantities are computed from the geometry of the model with stated yields and waste. This is not product data and not a quote, and there are no prices.', { n: app.systems.materials.catalogue.length, b: app.systems.materials.buildUps.length })}</p>` : ''}
      <h4>${T('The weather')}</h4>${W ? `<p>${T('Hourly weather for the grid cell of the house, from two sources. The licence of both is CC BY 4.0, and they ask for this attribution:')}</p>
      ${srcs.map(x => `<p><b>${esc(pickL(x.label))}</b> (${esc(x.licence || '')})<br>${esc(x.attribution || '')}${x.url ? '<br>' + a(x.url, x.url.replace('https://', '').slice(0, 60)) : ''}</p>`).join('')}
      <p>${T('Reanalysis is a grid of 10 to 25 km, not a station at the house. The typical year is twelve real months of different years joined: not a real year and not a forecast.')}</p>` : `<p>${T('The weather file was not available to this page.')}</p>`}`;
  } else if (key === 'data') {
    box.innerHTML = `<h3>${T('Data files')}</h3><p class="muted">${T('Reading the card from the graph…')}</p>`;
    let d; try { if (!app.graphInfo) await getEngine(); d = await aboutData(); } catch (e) { box.innerHTML = `<h3>${T('Data files')}</h3><p>${T('The graph could not be read: {error}', { error: esc(e.message || e) })}</p>`; return; }
    const c = d.card;
    box.innerHTML = `<h3>${T('Data files')}</h3>
      <table><tr><th>${T('File')}</th><th>${T('What it holds')}</th><th>${T('Size')}</th></tr>${d.files.map(f => `<tr><td><code>${esc(f.name)}</code></td><td>${esc(T(f.role))}</td><td>${esc(fmtBytes(f.size, T))}</td></tr>`).join('')}</table>
      <h3>${T('The graph')}</h3><table>
        <tr><td>${T('Title')}</td><td>${esc(cardLine(c, 'title') || '—')}</td></tr><tr><td>${T('Version')}</td><td>${esc(cardLine(c, 'version') || '—')}</td></tr>
        <tr><td>${T('Triples')}</td><td>${d.triples != null ? Number(d.triples).toLocaleString(en ? 'en' : locale) : '—'}</td></tr><tr><td>${T('Licence')}</td><td>${esc(cardLine(c, 'license') || cardLine(c, 'licence') || '—')}</td></tr>
        <tr><td>${T('Source')}</td><td>${esc(cardLine(c, 'source') || '—')}</td></tr><tr><td>${T('In use')}</td><td>${esc(T(d.graph))}</td></tr></table>
      ${cardLine(c, 'description') ? `<p class="muted">${esc(cardLine(c, 'description'))}</p>` : ''}
      <p class="note">${T('The values above are read from the dataset card inside the file, through the engine.')}</p>`;
  } else if (key === 'model') {
    box.innerHTML = `<h3>${T('Model notes')}</h3><p>${T('<b>Thermal day.</b> One temperature per room (seven nodes), 10 minute steps, the day repeated until it closes. Clear-sky sun scaled by a clearness slider, shading by ray casting, outdoor temperature a cosine between a typical minimum and maximum for the month, typed in by hand for Karlsruhe. Insulation and g-values are assumed. It is for comparing orientations and what-ifs, not a certified calculation. It has no weather data, no people, no moisture.')}</p>
      <p>${T('<b>Supply scenarios.</b> A thing is live when it is enabled and everything that feeds it is live. Switch a breaker off and everything downstream goes dark; the same question is a SPARQL property path (<code>brick:feeds+</code>) and the page compares both answers.')}</p>
      <p>${T('<b>Structural scenarios.</b> An element is supported if at least one complete <code>bearsOn</code> path leads from it to the ground through intact elements. This is a path rule, not a structural analysis: no loads are checked, no deflection, no connections. The graph query returns everything that bears on the removed element (an approximation); the exact set comes from the data and is a subset of it.')}</p>
      <p>${T('<b>State variables</b> describe what a kind of thing can be (a range, a unit, named levels such as comfortable or hot). The values in the data are initial values, not results.')}</p>
      ${app.systems && app.systems.brick ? `<p>${T('<b>Brick.</b> The services data carries Brick {v} (brickschema.org) next to its own terms. {n} of the {m} things have a Brick class: a specific one where Brick has one, a generic one (Equipment, Electrical equipment, ICT equipment) where it has not; pipes, fittings, structure and furniture have none, and the inspector says why. Places use RealEstateCore classes. The points are simulated: each stands for a state variable of the models of the page, never for a measurement. The definitions of Brick are quoted in English. The shape check of Brick itself reports {k} results on this graph; the Brick section of the Services panel lists them.', { v: app.systems.brick.version, n: app.systems.brick.counts.nodesWithClass, m: app.systems.brick.counts.nodesWithClass + app.systems.brick.counts.nodesWithoutClass, k: app.systems.brick.validation.violations.reduce((x, y) => x + y.count, 0) })}</p>` : ''}`;
  } else if (key === 'shortcuts') {
    const tb = shortcutTable(!en), sep = en ? ' then ' : THEN; const groups = {}; tb.forEach(x => { (groups[x.group] = groups[x.group] || []).push(x); });
    box.innerHTML = `<h3>${T('Keyboard shortcuts')}</h3><p class="note">${T('Single keys do not work while you type in a field or walk. A pair such as {a} then {b} means two presses, one after the other. The table is the one the shortcuts are bound from.', { a: '<kbd>G</kbd>', b: '<kbd>C</kbd>' })}</p>${Object.keys(groups).map(g => `<h3 style="font-size:var(--fs-md);margin-top:14px">${esc(g)}</h3><table>${groups[g].map(x => `<tr><td>${esc(x.title)}</td><td>${esc(x.keys).split(sep).map(k => k.split('+').map(p => `<kbd>${p}</kbd>`).join('+')).join(sep)}</td></tr>`).join('')}</table>`).join('')}`;
  } else if (key === 'webmcp') {
    const w = window.reteWebMCP || { supported: false, tools: [] }; const list = window.reteBuildingTools ? window.reteBuildingTools.list() : [];
    box.innerHTML = `<h3>WebMCP</h3><p>${T('WebMCP lets a web page offer tools to an AI agent that runs in the browser. This page offers <b>{n}</b> tools: reading the state, selecting and changing things, running SPARQL, running simulations, and driving this interface. An agent works on the same objects as you do, and its calls are in the Logs tab (source <i>agent</i>).', { n: list.length })}</p>
      <p>${T('This browser:')} <b>${w.supported ? T('WebMCP is available, the tools are registered') : T('WebMCP is not available, the tools can still be called from the page as <code>window.reteBuildingTools</code>')}</b>.</p>
      <table>${list.map(x => `<tr><td><code>${esc(x.name)}</code></td><td>${en ? '' : esc(String(x.description || '').split(/(?<=\.)\s/)[0].slice(0, 200))}${x.readOnly ? ` <span class="muted">${T('(read only)')}</span>` : ''}</td></tr>`).join('')}</table>`;
  } else if (key === 'links') {
    const play = 'playground.html#url=' + encodeURIComponent(app.systems && app.SYSTEMS_RETE ? app.SYSTEMS_RETE : HOUSE_RETE);
    const a = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`;
    box.innerHTML = `<h3>${T('Links')}</h3>${li([T('{link}: how the house and the services were made', { link: a('building-guide.html', T('The guide')) }), T('{link}: run any query on the same file', { link: a(play, T('The playground, opened on this graph')) }), a('https://github.com/caviri/rete', T('The rete project')), a('https://github.com/ibpsa/project1-wp-2-2-bim', T('The IFC sample (IBPSA Project 1)')), a('https://www.kit.edu', 'KIT')])}`;
  }
}

export function aboutContent() {   // the content as data, for the get_about tool
  const w = window.reteWebMCP || {}; const t = window.reteBuildingTools ? window.reteBuildingTools.list() : [];
  return { sections: SECTIONS.map(s => s[0]) };
}
export async function aboutAsData() {
  const d = await (async () => { try { if (!app.graphInfo) await getEngine(); return await aboutData(); } catch (e) { return { error: String(e.message || e) }; } })();
  const out = {};
  for (const [k, title] of SECTIONS) { const box = document.createElement('div'); if (k === 'data') { out[k] = d; continue; } await render(k, box, true); out[k] = { title, text: box.textContent.replace(/\s+/g, ' ').trim() }; }
  // the card carries the whole profile and the starter queries: an agent gets its short fields (a tool result stays small)
  const card = d.card ? Object.fromEntries(Object.entries(d.card).filter(([, v]) => v == null || typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 700)).concat(Object.entries(d.card).filter(([, v]) => typeof v === 'string' && v.length > 700).map(([k, v]) => [k, v.slice(0, 700) + '…']))) : null;
  out.data = { title: 'Data files', ...d, card };
  return out;
}
let dlg = null;
export async function openAbout(section = 'page') {
  if (dlg) dlg.remove();
  const d = document.createElement('div'); d.className = 'dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-labelledby', 'aboutT'); dlg = d;
  d.innerHTML = `<div class="dlg-card"><div class="dlg-head"><h2 id="aboutT">${t('About FZK-Haus 3D Explorer')}</h2><button class="ibtn" type="button" data-x aria-label="${t('Close')}">${icon('close')}</button></div>
    <div class="dlg-body"><nav class="dlg-nav" aria-label="${t('About sections')}">${SECTIONS.map(([k, title]) => `<a role="button" tabindex="0" data-s="${k}">${t(title)}</a>`).join('')}</nav><div class="dlg-main" id="aboutMain" tabindex="-1"></div></div></div>`;
  document.body.append(d);
  const back = document.activeElement;
  const show = async k => { d.querySelectorAll('[data-s]').forEach(a => a.setAttribute('aria-current', String(a.dataset.s === k))); const m = $('aboutMain'); m.scrollTop = 0; await render(k, m); };
  const close = () => { d.remove(); dlg = null; if (back && back.focus) back.focus({ preventScroll: true }); };
  d.addEventListener('click', e => { if (e.target === d || e.target.closest('[data-x]')) close(); const a = e.target.closest('[data-s]'); if (a) show(a.dataset.s); });
  d.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } else if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-s]')) { e.preventDefault(); show(e.target.dataset.s); } else if (e.key === 'Tab') { const f = [...d.querySelectorAll('button,[data-s],a[href]')]; if (!f.length) return; const i = f.indexOf(document.activeElement); if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); } } });
  await show(section); d.querySelector('[data-x]').focus();
}
export { ui };
