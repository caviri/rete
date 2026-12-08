// The homemade CO2 monitor kit (2026-12-04 data, system `kit`; drawings in fixtures-kit.js): what it does on the page.
//   - the LED that the living room's CO2 asks for is lit: green below 800 ppm, amber 800 to 1200, red above (the data's `kit.thresholds`), only while the kit has power.
//     It is read from the state variable `room-co2` of the kit's room (app.statevars) and from the supply graph (`app.svc.thingFor(led).live`), and written when one of
//     them changes: no ticker, no work per frame.
//   - the card of the kit and of its board in the inspector: what it is, that it is a designed, homemade example and not part of the house's controls, the thresholds,
//     the wiring as a table, the pins, and the firmware in a scrollable block with a copy button.
//   - app.kit: the same as data (the WebMCP tool get_kit reads it).
import { app } from './app.js';
import { t, L, dl } from './i18n.js';


export function initKit(svc, data) {
  const K = data && data.kit; if (!K || !svc.thingFor(K.id)) return null;
  const sv = () => app.statevars;
  const nodeById = svc.nodeById, thr = K.thresholds || [], room = K.room;
  const wireName = { red: t('red wire'), black: t('black wire'), green: t('green wire'), blue: t('blue wire'), orange: t('orange wire'), yellow: t('yellow wire'), white: t('white wire') };
  const ledName = { green: t('Green LED'), amber: t('Amber LED'), red: t('Red LED') };
  const live = id => { const x = svc.thingFor(id); return !!(x && x.live); };

  // the threshold the value falls in (the data's bounds and their inclusive flags), or null
  const levelFor = ppm => {
    if (typeof ppm !== 'number' || !Number.isFinite(ppm)) return null;
    for (const h of thr) {
      const lo = h.lowerInclusive ? ppm >= h.lowerPpm : ppm > h.lowerPpm, hi = h.upperInclusive ? ppm <= h.upperPpm : ppm < h.upperPpm;
      if (lo && hi) return h.id;
    }
    return null;
  };
  const co2 = () => { try { const v = sv() && sv().getValue('room-co2', room); return typeof v === 'number' ? v : null; } catch { return null; } };
  const hasPower = () => live('kit-board');
  const state = () => {
    const ppm = co2(), level = levelFor(ppm), power = hasPower();
    const leds = thr.map(h => { const th = svc.thingFor(h.led), m = th && th.dyn && th.dyn.led; return { id: h.id, led: h.led, pin: h.pinName, live: !!(th && th.live), lit: !!(th && th.live && level === h.id), glow: m ? m.userData.glow || 0 : 0 }; });
    return { co2Ppm: ppm, level, power, lit: (leds.find(x => x.lit) || {}).id || null, leds };
  };

  // ---- the lamps ----
  let sig = '';
  function update() {
    const level = levelFor(co2()), power = hasPower(), s = thr.map(h => (live(h.led) ? 1 : 0)).join('') + '|' + level + '|' + power;
    if (s === sig) { cardNow(); return false; }
    sig = s; let ch = false;
    for (const h of thr) {
      const th = svc.thingFor(h.led), m = th && th.dyn && th.dyn.led; if (!m) continue;
      const v = th.live && level === h.id ? 1.8 : 0;
      if (m.userData.glow !== v) { m.userData.glow = v; svc.refresh(th); ch = true; }
    }
    cardNow(); if (ch) app.requestRender(); return ch;
  }
  for (const ev of ['value', 'values', 'svclive']) app.on(ev, update);

  // ---- the data as the page keeps it ----
  const pinName = id => { const n = nodeById.get(id), part = n && n.props && nodeById.get(n.props.part); return n ? (part ? dl('nodeTypes', part.type, part.type) + ' ' : '') + (n.props.pinName || id) : id; };
  const pins = () => (K.pins || []).map(p => ({ id: p.id, part: p.part, pinName: p.pinName, role: p.role, position: p.p, label: L(p) }));
  const wires = () => (K.wires || []).map(w => ({ id: w.id, colour: w.colour, colourHex: w.colourHex, from: { pin: w.from, part: (nodeById.get(w.from).props || {}).part, pinName: (nodeById.get(w.from).props || {}).pinName }, to: { pin: w.to, part: (nodeById.get(w.to).props || {}).part, pinName: (nodeById.get(w.to).props || {}).pinName }, net: w.net, lengthM: w.lengthM, label: L(w) }));
  const parts = () => (K.parts || []).map(p => ({ id: p.id, type: p.type, label: L(p), box: p.box, mountedOn: p.mountedOn || null }));
  const fw = K.firmware || {};
  const describe = (o = {}) => {
    const s = state();
    return {
      id: K.id, designedExample: true, homemade: true, partOfHouseControl: false, system: K.system, room,
      note: 'A designed, homemade example: an Arduino Uno-class board reads an NDIR CO2 sensor and lights one of three LEDs. Nothing in the house reads it or is controlled by it; only its power comes from the socket ' + ((K.supply && K.supply.socket) || '') + '.',
      hasPower: s.power, co2Ppm: s.co2Ppm, level: s.level, ledLit: s.lit, leds: s.leds.map(x => ({ id: x.id, led: x.led, pin: x.pin, hasPower: x.live, lit: x.lit })),
      thresholds: thr.map(h => ({ id: h.id, led: h.led, pin: h.pinName, lowerPpm: h.lowerPpm, upperPpm: h.upperPpm, lowerInclusive: h.lowerInclusive, upperInclusive: h.upperInclusive, rule: h.rule })),
      parts: parts(), pins: pins(), wires: wires(),
      firmware: o.firmware === false ? { language: fw.language, licence: fw.licence, characters: fw.sourceCharacters } : { language: fw.language, licence: fw.licence, runsOn: fw.runsOn, pins: fw.pins, sourceCode: fw.sourceCode },
    };
  };
  const api = { levelFor, state, describe, thresholds: () => thr.slice(), pins, wires, parts, firmware: () => fw.sourceCode || '', update };
  app.kit = api;

  // ---- the card ----
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const range = h => (h.lowerPpm <= 0 ? t('below {to} ppm', { to: h.upperPpm }) : h.upperPpm >= 5000 ? t('above {from} ppm', { from: h.lowerPpm }) : t('{from} to {to} ppm', { from: h.lowerPpm, to: h.upperPpm }));
  let live$ = null;   // the line of the card that shows the lamp now, kept up to date while the card is on the screen
  function nowText() {
    const s = state();
    if (!s.power) return t('No power: the three LEDs are dark.');
    if (s.co2Ppm == null) return t('Power is on. The CO2 of the living room is not known.');
    return t('Living room CO2: {ppm} ppm. Lit now: {led}.', { ppm: Math.round(s.co2Ppm), led: s.lit ? ledName[(thr.find(h => h.id === s.lit) || {}).id] || s.lit : t('no LED') });
  }
  function cardNow() { if (live$ && live$.isConnected) live$.textContent = nowText(); }
  function copy(text) {
    const ok = () => app.notify(t('Firmware copied to the clipboard'));
    const legacy = () => { const ta = el('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0'; document.body.appendChild(ta); ta.select(); let done = false; try { done = document.execCommand('copy'); } catch { /* none */ } ta.remove(); if (done) ok(); else app.notify(t('Could not copy to the clipboard')); };
    try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(ok, legacy); return; } } catch { /* fall through */ }
    legacy();
  }
  function card() {
    const box = el('div', 'kit-card'); box.dataset.kit = '1';
    box.appendChild(el('p', 'note', t('A designed, homemade example: an Arduino Uno-class board reads an NDIR CO2 sensor and lights one of three LEDs.')));
    box.appendChild(el('p', 'note', t('It is not part of the controls of the house. Nothing in the house reads it or is controlled by it. Only its power comes from a socket in the living room.')));
    live$ = el('div', 'kv'); live$.dataset.kitNow = '1'; live$.textContent = nowText(); box.appendChild(live$);
    const th = el('div', 'kv'); const b = el('b', null, t('Thresholds:')); th.appendChild(b);
    const ul = el('ul'); ul.style.margin = '2px 0 4px 18px'; ul.style.padding = '0';
    for (const h of thr) { const li = el('li', null, (ledName[h.id] || h.id) + ': ' + range(h) + ' (' + t('pin {pin}', { pin: h.pinName }) + ')'); ul.appendChild(li); }
    th.appendChild(ul); box.appendChild(th);
    const wt = el('div', 'kv'); wt.appendChild(el('b', null, t('Wiring:'))); box.appendChild(wt);
    const tb = el('table', 'tbl'); tb.dataset.kitWiring = '1';
    const hd = el('tr'); for (const h of [t('Wire colour'), t('From pin'), t('To pin')]) hd.appendChild(el('th', null, h)); tb.appendChild(hd);
    for (const w of K.wires || []) {
      const tr = el('tr'), c = el('td'), sw = el('span'); sw.style.cssText = 'display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:middle;border:1px solid var(--line2);background:' + w.colourHex;
      c.appendChild(sw); c.appendChild(document.createTextNode(wireName[w.colour] || w.colour)); tr.appendChild(c); tr.appendChild(el('td', null, pinName(w.from))); tr.appendChild(el('td', null, pinName(w.to))); tb.appendChild(tr);
    }
    box.appendChild(tb);
    const dp = el('details'); dp.dataset.kitPins = '1'; dp.style.margin = '6px 0'; dp.appendChild(el('summary', null, t('Pins ({n})', { n: (K.pins || []).length })));
    const pl = el('div'); pl.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:4px';
    for (const p of K.pins || []) { const bt = el('button', 'btn sm', pinName(p.id)); bt.type = 'button'; bt.title = L(p); bt.onclick = () => { try { app.select(p.id); } catch (e) { app.notify(String(e.message || e)); } }; pl.appendChild(bt); }
    dp.appendChild(pl); box.appendChild(dp);
    const fh = el('div', 'kv'); fh.appendChild(el('b', null, t('Firmware:'))); fh.appendChild(document.createTextNode(' ' + (fw.language || '') + (fw.licence ? ', ' + fw.licence : ''))); box.appendChild(fh);
    const pre = el('pre', null, fw.sourceCode || ''); pre.dataset.kitFirmware = '1'; pre.tabIndex = 0;
    pre.style.cssText = 'max-height:16em;overflow:auto;margin:4px 0;padding:6px 8px;background:var(--s2);border:1px solid var(--line);border-radius:4px;font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre;color:var(--ink)';
    box.appendChild(pre);
    const cb = el('button', 'btn sm', t('Copy firmware')); cb.type = 'button'; cb.dataset.kitCopy = '1'; cb.onclick = () => copy(fw.sourceCode || ''); box.appendChild(cb);
    return box;
  }
  app.registerInfo(thing => (thing && thing.kind === 'pickable' && (thing.id === K.id || thing.id === 'kit-board') ? card() : null));
  update();
  return api;
}
