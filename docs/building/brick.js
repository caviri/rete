// Brick 1.5.0 on the page (services data 2026-12-09, section `brick`; https://brickschema.org). Brick sits NEXT TO the page's own sys: vocabulary: a thing keeps its
// sys: type and has a Brick class in addition where it IS that kind of thing by Brick's own definition (245 of the 581 things); sockets, pipes, sanitary fixtures and
// structure have none, and `brick.unmapped` says why for each type. Places carry RealEstateCore classes (rec:). The points are SIMULATED or designed: nothing was measured.
//   - the card of a thing in the inspector: its class (label, Brick's definition quoted in English, the parent classes, the class IRI), its points with the value of the state
//     variable each stands for, live; a thing without a class says so in one line, with the reason of its type; a room has its RealEstateCore class and its points.
//   - app.brick: the data as the page uses it (summary, classes by group, the things of a class, points with values), selecting the things of a class (the result highlight),
//     the colouring of the services things by the root of their class, and the WebMCP tool get_brick.
//   - brick-ui.js draws the Brick section of the Services panel from this.
import { app } from './app.js';
import { t, L, fmtNum } from './i18n.js';

// the colour roots of the services things: the first rule that matches the class or one of its parents wins (a thermostat is HVAC and ICT: the data lists HVAC first)
const ROOTS = [
  { id: 'electrical', label: 'Electrical equipment', color: '#d9a400', any: ['Electrical_Equipment'] },
  { id: 'hvac', label: 'HVAC equipment', color: '#d9532b', any: ['HVAC_Equipment'] },
  { id: 'lighting', label: 'Lighting equipment', color: '#f2e86d', any: ['Lighting_Equipment', 'Lighting'] },
  { id: 'valve', label: 'Valves', color: '#1f4e9c', any: ['Valve'] },
  { id: 'meter', label: 'Meters', color: '#8e44ad', any: ['Meter'] },
  { id: 'safety', label: 'Safety equipment', color: '#e91e63', any: ['Fire_Safety_Equipment', 'Safety_Equipment'] },
  { id: 'ict', label: 'ICT equipment', color: '#17a589', any: ['ICT_Equipment'] },
  { id: 'water', label: 'Water equipment', color: '#7fc8f8', any: ['Tank', 'Water_Heater'] },
  { id: 'pv', label: 'Photovoltaics', color: '#2ecc71', any: ['PV_Panel', 'Photovoltaic_Inverter'] },
  { id: 'other', label: 'Other equipment', color: '#c9b79c', any: [] },
];
// priority: the specific families first, the broad ones after
const ORDER = ['meter', 'valve', 'safety', 'pv', 'lighting', 'water', 'electrical', 'hvac', 'ict'];
// the generic Brick classes: given where Brick has no more specific class and the generic definition is true of the thing (the data's technicalNote says so)
const GENERIC = ['Equipment', 'Electrical_Equipment', 'ICT_Equipment'];
const NONE = { id: 'none', label: 'No Brick class', color: '#8a8f98' };

export function initBrick(svc, data) {
  const B = data && data.brick; if (!B || !B.classes) return null;
  const NS = B.namespace, REC = B.recNamespace, classes = B.classes, recClasses = B.recClasses || {};
  const sv = () => app.statevars;
  const nodes = data.nodes || [], nodeById = svc.nodeById;
  const roomsData = [...(data.rooms || []), ...((data.basement && data.basement.rooms) || [])];
  const roomRec = new Map(roomsData.filter(r => r.rec).map(r => [r.guid || r.id, r.rec]));
  const pointsOf = new Map(); for (const p of B.points || []) (pointsOf.get(p.of) || pointsOf.set(p.of, []).get(p.of)).push(p);
  const pointById = new Map((B.points || []).map(p => [p.id, p]));
  const unmapped = new Map((B.unmapped || []).map(u => [u.type, u]));
  const classed = nodes.filter(n => n.brick);
  const sysList = data.systems || [];
  const IRI = name => NS + name, RECIRI = name => REC + name;
  const nameOf = id => { try { if (roomRec.has(id) && sv() && sv().names) return sv().names.thing(id); return svc.names.thing(id); } catch { return String(id); } };

  // ---- the classes by group: what a class is used for (a class can be used for more than one)
  //   equipment: the things typed with it; points: the points typed with it; systems: the systems and collections typed with it
  const members = ids => ids.filter(i => nodeById.has(i));
  const sysMembers = s => classed.filter(n => n.system === s.id).map(n => n.id);
  const groups = { equipment: new Map(), points: new Map(), systems: new Map() };
  const add = (g, name, thing) => { const m = groups[g]; (m.get(name) || m.set(name, []).get(name)).push(thing); };
  for (const n of classed) add('equipment', n.brick, n.id);
  for (const p of B.points || []) add('points', p.class, p.id);
  for (const s of sysList) if (s.brick) add('systems', s.brick, s.id);
  for (const c of B.collections || []) add('systems', c.class, c.id);

  const info = name => {
    const c = classes[name]; if (!c) return null;
    return { name, label: c.label, definition: c.definition, parents: c.parents.slice(), count: c.count, iri: IRI(name), generic: GENERIC.includes(name) };
  };
  const rootOf = name => {
    const c = classes[name], all = c ? [name, ...c.parents] : [name];
    for (const id of ORDER) { const r = ROOTS.find(x => x.id === id); if (r.any.some(a => all.includes(a))) return r; }
    return ROOTS.find(r => r.id === 'other');
  };
  const rootName = r => t(r.label);
  const colourOf = nodeData => (nodeData && nodeData.brick ? rootOf(nodeData.brick) : NONE);

  // ---- the points and their values (the value is the state variable's value now, read from the page's own model: nothing is stored here)
  const varDef = id => { try { return sv().variable(id); } catch { return null; } };
  const valueNow = p => { try { const v = sv().getValue(p.variable, p.of); return v === undefined ? null : v; } catch { return null; } };
  const unitCode = p => (p.unit ? p.unit.slice(p.unit.lastIndexOf('/') + 1) : null);
  function valueText(p) {
    const v = valueNow(p), d = varDef(p.variable); if (v == null) return t('not available');
    if (typeof v === 'number') { const u = d ? sv().names.unit(p.variable) : ''; return fmtNum(Math.round(v * 100) / 100) + (u ? ' ' + u : ''); }
    return sv().names.state(v);
  }
  const variableName = p => { try { return sv().names.variable(p.variable); } catch { return p.variable; } };
  const pointInfo = p => ({
    id: p.id, variable: p.variable, variableLabel: variableName(p), class: p.class, classLabel: (classes[p.class] || {}).label || p.class, unit: unitCode(p), unitIri: p.unit || null,
    device: p.device || null, simulated: p.simulated !== false, virtual: !!p.virtual, value: valueNow(p), valueText: valueText(p),
  });
  const pointsFor = id => (pointsOf.get(id) || []).map(pointInfo);

  // ---- a thing: its class, or why it has none
  function ofThing(id) {
    if (roomRec.has(id)) { const rc = roomRec.get(id), c = recClasses[rc] || {}; return { id, kind: 'place', rec: rc, recLabel: c.label || rc, recDefinition: c.definition || null, recParents: c.parents || [], recIri: RECIRI(rc), points: pointsFor(id) }; }
    const n = nodeById.get(id); if (!n || !n.type) return null;
    const out = { id, kind: 'thing', type: n.type, class: n.brick || null, points: pointsFor(id) };
    if (n.brick) Object.assign(out, info(n.brick), { class: n.brick, root: rootOf(n.brick).id });
    else { const u = unmapped.get(id) || unmapped.get(n.type); out.reason = u ? { en: u.reason.en, es: u.reason.es, de: u.reason.de } : null; }
    return out;
  }

  // ---- the summary and the lists
  const counts = () => ({ ...B.counts, places: (B.places || []).length, unmappedTypes: (B.unmapped || []).length });
  const classList = group => [...groups[group].entries()].map(([name, list]) => { const c = classes[name]; return { name, label: c.label, count: list.length, root: rootOf(name).id, definition: c.definition, generic: GENERIC.includes(name) }; })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  // the ids a class stands for in a group: things, the owners of its points, or the classed members of its systems and collections
  function thingsOf(name, group = 'equipment') {
    const list = groups[group] && groups[group].get(name); if (!list) return [];
    if (group === 'equipment') return list.slice();
    if (group === 'points') return [...new Set(list.map(id => pointById.get(id).of))];
    const out = new Set();
    for (const id of list) { const s = sysList.find(x => x.id === id); if (s) sysMembers(s).forEach(i => out.add(i)); const c = (B.collections || []).find(x => x.id === id); if (c) members(c.includes || []).forEach(i => out.add(i)); }
    return [...out];
  }
  const typesWithoutClass = () => (B.unmapped || []).map(u => ({ type: u.type, count: u.count, reason: u.reason })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
  const thingsOfType = type => nodes.filter(n => !n.brick && (n.type === type || n.id === type)).map(n => n.id);
  const colourLegend = () => {
    const by = new Map(); for (const n of nodes) { const r = colourOf(n); by.set(r.id, (by.get(r.id) || 0) + 1); }
    return [...ROOTS, NONE].map(r => ({ id: r.id, label: rootName(r), color: r.color, count: by.get(r.id) || 0 })).filter(r => r.count);
  };

  // ---- selecting the things of a class (the page's result highlight: the same lit things as a query's answer)
  function show(label, ids, classLabelOf) {
    const rows = [], picks = [], idxs = [];
    for (const id of ids) {
      const isPick = !!svc.thingFor(id), nd = app.nodeByGuid && app.nodeByGuid.get(id);
      const row = { thing: nameOf(id), class: classLabelOf ? classLabelOf(id) : '' };
      if (isPick) { picks.push(id); row.__p = id; } else if (nd && nd.i != null) { idxs.push(nd.i); row.__i = nd.i; } else continue;
      rows.push(row);
    }
    app.showResult({ label, cols: [{ k: 'thing', h: t('Thing') }, { k: 'class', h: t('Brick class') }], rows, idxs, picks, source: 'brick' }, { open: false });
    return { ids: [...picks, ...idxs.map(i => (app.graph.nodes[i] || {}).n)], picks, count: rows.length };
  }
  function selectClass(name, group = 'equipment') {
    if (!classes[name]) throw new Error('No Brick class "' + name + '" is used in this house. Use get_brick for the list.');
    const ids = thingsOf(name, group), c = classes[name];
    return show(t('Brick class {name}', { name: c.label }), ids, id => (nodeById.get(id) && nodeById.get(id).brick ? (classes[nodeById.get(id).brick] || {}).label : roomRec.has(id) ? (recClasses[roomRec.get(id)] || {}).label : ''));
  }
  function selectUnmapped(type) {
    const ids = thingsOfType(type); if (!ids.length) throw new Error('No thing of type "' + type + '" lacks a Brick class.');
    return show(t('No Brick class: {type}', { type }), ids, () => '');
  }

  // ---- colouring the services things by the root of their class (no new draw call: the colour is written into the batches the things already live in)
  let colourOn = false; const prev = new Map();
  const hexOf = c => parseInt(c.slice(1), 16);
  function setColour(on) {
    on = !!on; if (on === colourOn) return colourOn;
    colourOn = on;
    for (const th of svc.nodes) {
      if (on) { if (!prev.has(th.id)) prev.set(th.id, th.modeHex == null ? null : th.modeHex); th.modeHex = hexOf(colourOf(th.d).color); th.glow = false; }
      else th.modeHex = prev.has(th.id) ? prev.get(th.id) : null;
      svc.refresh(th);
    }
    if (!on) prev.clear();
    app.requestRender(); app.emit('brickcolour', { on });
    return colourOn;
  }
  if (app.registerReset) app.registerReset('view', () => { if (!colourOn) return false; setColour(false); return true; }, 'Brick colours', () => colourOn);

  // ---- the card of a thing in the inspector
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const row = (dl, k, v) => { const dt = el('dt', null, k), dd = el('dd', 't'); if (v instanceof Node) dd.append(v); else dd.textContent = v; dl.append(dt, dd); return dd; };
  // Brick's own words (a label, a definition, a class name) are English, quoted from Brick: marked, so the translation audits and the reader know
  const quoted = (tag, text) => { const e = el(tag, null, text); e.lang = 'en'; e.dataset.quoted = 'Brick ' + B.version; return e; };
  const quotedNote = () => el('div', 'note', t('Quoted from Brick {v}, in English.', { v: B.version }));
  // an IRI is code, like the inspector's own IRIs (the translation audits skip <code>)
  const link = (href, text) => { const a = el('a'); a.append(el('code', null, text)); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; };
  const classLabel = name => (classes[name] || {}).label || name;

  function pointBlock(p) {
    const d = pointInfo(p), b = el('div', 'brick-pt'); b.dataset.brickPoint = p.id; b.style.cssText = 'margin:4px 0 6px;padding:4px 0;border-top:1px solid var(--line)';
    const head = el('div', 'kv'); head.append(el('b', null, d.variableLabel), document.createTextNode(' '));
    const now = el('b', null, d.valueText); now.dataset.brickNow = p.id; head.append(document.createTextNode(t('now') + ' '), now); b.append(head);
    const meta = el('div', 'note'); meta.style.margin = '0';
    meta.append(quoted('span', d.classLabel), document.createTextNode(' · ' + (d.unit ? d.unit : t('no unit')) + ' · ' + t('simulated') + ' · '));
    if (d.device && svc.has(d.device)) { const bt = el('button', 'lnk', nameOf(d.device)); bt.type = 'button'; bt.onclick = () => { try { app.select(d.device); } catch (e) { app.notify && app.notify(String(e.message || e)); } }; meta.append(document.createTextNode(t('seen by') + ' '), bt); }
    else meta.append(document.createTextNode(d.virtual ? t('no device of the house observes it (virtual)') : t('no observing device')));
    b.append(meta); return b;
  }
  function card(thing) {
    if (!thing || typeof thing.id !== 'string') return null;
    let tid = null;
    if (thing.kind === 'room' || (thing.kind === 'pickable' && roomRec.has(thing.id))) { if (roomRec.has(thing.id)) tid = thing.id; }
    else if (thing.kind === 'pickable') { const th = svc.thingFor(thing.id); if (th && th.kind === 'node') tid = thing.id; }
    if (!tid) return null;
    const x = ofThing(tid); if (!x) return null;
    const box = el('details', 'sec'); box.dataset.brick = '1'; box.open = true;
    const sum = el('summary', null, t('Brick')); if (x.points.length) { sum.append(document.createTextNode(' '), el('span', 'badge', String(x.points.length))); } box.append(sum);
    const body = el('div', 'sec-b'); box.append(body);
    if (x.kind === 'place') {
      const dl_ = el('dl', 'props'); body.append(dl_);
      row(dl_, t('RealEstateCore class'), quoted('span', x.recLabel)).dataset.brickRec = x.rec;
      row(dl_, t('Class IRI'), link(x.recIri, x.recIri));
      if (x.recDefinition) { const q = quoted('blockquote', x.recDefinition); q.style.cssText = 'margin:4px 0;padding:2px 8px;border-left:2px solid var(--line2)'; body.append(q, el('div', 'note', t('Quoted from the RealEstateCore ontology, in English.'))); }
      body.append(el('p', 'note', t('Brick has deprecated its own Location classes: places use RealEstateCore classes.')));
    } else if (x.class) {
      const dl_ = el('dl', 'props'); body.append(dl_);
      row(dl_, t('Brick class'), quoted('span', x.label)).dataset.brickClass = x.class;
      if (x.parents.length) row(dl_, t('Parent classes'), quoted('span', x.parents.join(', '))).dataset.brickParents = '1';
      row(dl_, t('Class IRI'), link(x.iri, x.iri));
      if (x.definition) { const q = quoted('blockquote', x.definition); q.dataset.brickDefinition = '1'; q.style.cssText = 'margin:4px 0;padding:2px 8px;border-left:2px solid var(--line2)'; body.append(q, quotedNote()); }
      if (x.generic) { const g = el('p', 'note', t('A generic Brick class: Brick has no more specific class for this kind of thing.')); g.dataset.brickGeneric = '1'; body.append(g); }
      const same = (groups.equipment.get(x.class) || []).length;
      if (same > 1) { const bt = el('button', 'btn sm', t('Select all {n} with this class', { n: same })); bt.type = 'button'; bt.dataset.brickSelect = x.class; bt.style.margin = '4px 0'; bt.onclick = () => { try { selectClass(x.class); } catch (e) { app.notify && app.notify(String(e.message || e)); } }; body.append(bt); }
    } else {
      const reason = x.reason ? L(x.reason) : '';
      const p = el('p', 'note', t('No Brick class: {reason}', { reason: reason || t('Brick has no class for this kind of thing.') })); p.dataset.brickNone = '1'; body.append(p);
    }
    if (x.points.length) {
      body.append(el('h4', 'pgh', t('Points')));
      body.append(el('div', 'note', t('Brick points of this thing. Every value is simulated or designed, never measured.')));
      for (const p of pointsOf.get(tid)) body.append(pointBlock(p));
    }
    return box;
  }
  if (app.registerInfo) app.registerInfo(card);
  // the values follow the models: the cells of a card on the screen are written again when a value, a state or the supply changes
  let q = false;
  const refreshNow = () => {
    if (q) return; q = true;
    queueMicrotask(() => { q = false; for (const c of document.querySelectorAll('[data-brick-now]')) { const p = pointById.get(c.dataset.brickNow); if (p) { const s = valueText(p); if (c.textContent !== s) c.textContent = s; } } });
  };
  for (const ev of ['value', 'values', 'state', 'svclive', 'time', 'reservoir', 'air', 'gas', 'weather']) app.on(ev, refreshNow);

  // ---- the WebMCP tool
  const labelOfId = id => nameOf(id);
  function describe(a = {}) {
    if (a.class) {
      const c = info(a.class); if (!c) throw new Error('No Brick class "' + a.class + '" is used in this house. Call get_brick without arguments for the list.');
      const g = { equipment: thingsOf(a.class, 'equipment'), points: [...(groups.points.get(a.class) || [])], systems: thingsOf(a.class, 'systems') };
      return { class: c.name, label: c.label, definition: c.definition, quotedFrom: 'Brick ' + B.version + ' (English)', parents: c.parents, iri: c.iri, countInData: c.count, root: rootOf(a.class).id,
        things: g.equipment.map(id => ({ id, label: labelOfId(id) })), points: g.points, systemsOrCollections: groups.systems.get(a.class) || [], membersOfSystems: g.systems };
    }
    if (a.id) {
      const x = ofThing(String(a.id)); if (!x) throw new Error('No thing "' + a.id + '" in the services data. Use list_devices or list_rooms for ids.');
      const out = { id: x.id, name: nameOf(x.id), kind: x.kind, simulated: true, points: x.points };
      if (x.kind === 'place') Object.assign(out, { recClass: x.rec, recLabel: x.recLabel, recDefinition: x.recDefinition, recIri: x.recIri });
      else if (x.class) Object.assign(out, { class: x.class, generic: x.generic, genericNote: x.generic ? 'A generic Brick class: Brick has no more specific class for this kind of thing.' : undefined, label: x.label, definition: x.definition, quotedFrom: 'Brick ' + B.version + ' (English)', parents: x.parents, iri: x.iri, root: x.root });
      else Object.assign(out, { class: null, type: x.type, noClassBecause: x.reason ? x.reason.en : 'Brick has no class for this kind of thing.' });
      return out;
    }
    return {
      brickVersion: B.version, source: B.source, namespace: NS, recNamespace: REC, simulated: true, note: B.note.en, counts: counts(),
      classes: { equipment: classList('equipment').map(c => ({ class: c.name, label: c.label, things: c.count })), points: classList('points').map(c => ({ class: c.name, label: c.label, points: c.count })),
        systems: classList('systems').map(c => ({ class: c.name, label: c.label, systemsAndCollections: c.count })) },
      withoutClass: typesWithoutClass().map(u => ({ type: u.type, things: u.count })),
      places: (B.places || []).map(p => ({ kind: p.kind, id: p.id, rec: p.rec })),
      validation: { tool: B.validation.tool, brickVersion: B.validation.brickVersion, conforms: B.validation.conforms, violations: B.validation.violations.map(v => ({ shape: v.shape, count: v.count })) },
    };
  }
  const webmcpTools = () => [{
    name: 'get_brick', annotations: { readOnlyHint: true },
    description: 'The Brick 1.5.0 layer (https://brickschema.org) of the services data 2026-12-09, next to the sys: vocabulary. Without arguments: the summary (counts, what has no class and why in general, the places typed with RealEstateCore), the classes used with their counts (things, points, systems), the types without a class and the result of Brick\'s own shape check. With id (a device id or a room guid): its Brick class (or why it has none), Brick\'s definition (quoted, English), the parent classes, and its points with the value of the state variable each stands for now. With class (for example Circuit_Breaker): the things of that class. Every point is simulated or designed, never measured. Class labels and definitions are quoted from Brick in English.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'A device id (cb-1) or a room guid.' }, class: { type: 'string', description: 'A Brick class used in the house, for example Isolation_Valve.' } }, additionalProperties: false },
    execute: async a => JSON.parse(JSON.stringify(describe(a || {}))),
  }];

  const api = {
    data: B, version: B.version, counts, groups: () => ({ equipment: classList('equipment'), points: classList('points'), systems: classList('systems') }), classList, info, ofThing, pointsFor, thingsOf, typesWithoutClass, thingsOfType,
    selectClass, selectUnmapped, setColour, colouring: () => colourOn, colourLegend, rootOf: name => rootOf(name).id, roots: () => [...ROOTS, NONE].map(r => ({ id: r.id, color: r.color })), colourOfThing: id => colourOf(nodeById.get(id)).id,
    describe, webmcpTools, valueText, classLabel, card, refreshNow, iri: IRI, rootName, nameOf,
  };
  app.brick = api;
  return api;
}
