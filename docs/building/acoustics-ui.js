// The Acoustics section of the Services panel (a section of its own, no rail entry, like the swimming pool): the reverberation time and the level in dB(A) of every room,
// what makes noise now, what the open doors do, and a tint of the room floors by level. Everything is SIMULATED (acoustics.js: Sabine and the room equation with typical values,
// not a measurement). It reads app.acoustics only; the old block in the Thermal panel stays. It draws only while open and redraws on the model's own event 'acoustics'.
import * as THREE from 'three';
import { app } from './app.js';
import { t, dl, fmtNum } from './i18n.js';
import { esc } from './shared.js';

// the display scale of the tint, not a limit: 30 dB(A) pale blue, 50 amber, 70 red and above
const SCALE = [[30, '#7fb2ff'], [40, '#9ad0b0'], [50, '#f2d04a'], [60, '#f2a33a'], [70, '#d9534f']];
const lerp = (a, b, k) => a + (b - a) * k;
export function dbColour(db) {
  const c = SCALE.map(([v, h]) => [v, new THREE.Color(h)]);
  if (db <= c[0][0]) return c[0][1].clone(); if (db >= c[c.length - 1][0]) return c[c.length - 1][1].clone();
  for (let i = 1; i < c.length; i++) if (db <= c[i][0]) { const k = (db - c[i - 1][0]) / (c[i][0] - c[i - 1][0]); return new THREE.Color(lerp(c[i - 1][1].r, c[i][1].r, k), lerp(c[i - 1][1].g, c[i][1].g, k), lerp(c[i - 1][1].b, c[i][1].b, k)); }
  return c[0][1].clone();
}

export function initAcousticsUi(api) {
  const host = document.getElementById('scenSec') || document.getElementById('svcView');
  if (!api || !host || document.getElementById('acousticsSec')) return null;
  const AC = app.systems.acoustics, rooms = (app.systems.rooms || []).filter(r => AC.rooms.some(a => a.guid === r.guid));
  const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'acousticsSec';
  sec.innerHTML = `<summary>${esc(t('Acoustics'))}</summary><div class="sec-b" id="acousticsBody"></div>`;
  host.insertAdjacentElement(host.id === 'scenSec' ? 'beforebegin' : 'afterend', sec);
  const body = sec.querySelector('#acousticsBody');
  const word = w => (w === 'dry' ? t('dry sound') : w === 'echoing' ? t('echoing') : t('normal sound'));
  const doorName = sep => { try { return app.svc.names.thing(sep.element); } catch { return sep.label; } };
  const doors = () => AC.separations.filter(s => s.kind === 'door');
  const openDoors = () => doors().filter(s => { try { return app.getState(s.element) === 'open'; } catch { return false; } });
  const sepById = new Map(AC.separations.map(s => [s.id, s]));

  // ---------- the tint of the floors ----------
  const view = new THREE.Group(); view.name = 'acousticsView'; view.visible = false; app.house.add(view);
  const tint = { on: false, planes: new Map(), xrayWas: null };
  for (const r of rooms) {
    const sh = new THREE.Shape(r.polygon.map(p => new THREE.Vector2(p[0], p[1])));
    const m = new THREE.Mesh(new THREE.ShapeGeometry(sh), new THREE.MeshBasicMaterial({ color: 0x888888, transparent: true, opacity: 0.7, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, toneMapped: false }));
    m.position.z = r.z0 + 0.035; m.renderOrder = 3; m.userData.room = r.guid; view.add(m); tint.planes.set(r.guid, m);
  }
  function paint(list) {
    for (const x of list) { const m = tint.planes.get(x.id); if (!m) continue; if (x.levelDbA == null) { m.material.color.set('#9aa3b2'); m.material.opacity = 0.18; } else { m.material.color.copy(dbColour(x.levelDbA)); m.material.opacity = 0.7; } }
    app.requestRender();
  }
  function setTint(on) {
    on = !!on; if (on === tint.on) return tint.on;
    tint.on = on; view.visible = on;
    if (on) { if (app.svc && !app.svc.isXray()) { tint.xrayWas = false; app.svc.setXray(true); } paint(api.rooms()); }
    else { if (tint.xrayWas === false && app.svc && app.svc.isXray()) app.svc.setXray(false); tint.xrayWas = null; }
    app.requestRender(); app.emit('acousticsview', { tint: on }); const cb = body.querySelector('#acouTint'); if (cb) cb.checked = on; return on;
  }

  // ---------- the section ----------
  function draw() {
    const rs = api.rooms(), ss = api.sources(), on = ss.filter(s => s.on), nameOfSrc = id => (ss.find(x => x.id === id) || {}).name || id, od = openDoors();
    const viaDoor = x => x.via && x.via.some(v => { const s = sepById.get(v); return s && s.kind === 'door' && od.includes(s); });
    const rows = rs.map(r => {
      const own = r.sources.map(x => nameOfSrc(x.source) + ' ' + fmtNum(Math.round(x.levelDbA)) + ' dB(A)' + (viaDoor(x) ? ' (' + t('through an open door') + ')' : '')).join(', ');
      const doorLine = r.openDoorAbsorptionM2 > 0 ? `<div class="note" style="margin:0 0 4px 8px">${esc(t('Open doors add {a} m² of absorption: reverberation {now} s instead of {design} s with them closed.', { a: fmtNum(+r.openDoorAbsorptionM2.toFixed(1)), now: fmtNum(+r.t500.toFixed(2)), design: fmtNum(+r.designT500.toFixed(2)) }))}</div>` : '';
      return `<div class="row" data-g="${esc(r.id)}" style="cursor:pointer"><span>${esc(r.name)}</span><span><b data-t500>${fmtNum(+r.t500.toFixed(2))} s</b> ${esc(word(r.word))} · ${r.levelDbA == null ? esc(t('no level')) : `<b data-db>${fmtNum(+r.levelDbA.toFixed(0))} dB(A)</b>`}</span></div>${own ? `<div class="note" style="margin:0 0 4px 8px">${esc(own)}</div>` : ''}${doorLine}`;
    }).join('');
    const nowText = on.length ? t('Making noise now: {list}', { list: on.map(s => s.name + ' (' + dl('stateValues', s.mode, s.mode) + (s.outdoors ? ', ' + t('outdoors') + ', ' + fmtNum(s.levelAtHouseDba) + ' dB(A) ' + t('at the house') : '') + ')').join(', ') }) : t('Nothing is making noise now.');
    const doorText = od.length ? t('Open doors between rooms: {list}', { list: od.map(doorName).join(', ') }) : t('Every interior door is closed.');
    const manual = ss.filter(s => !s.hasPageState).map(s => { const modes = Object.keys(s.lwDbaByMode).filter(k => typeof s.lwDbaByMode[k] === 'number'); return `<div class="row"><span>${esc(s.name)}</span><select data-src="${esc(s.id)}" aria-label="${esc(s.name)}"><option value="off">${esc(dl('stateValues', 'off', 'off'))}</option>${modes.map(m => `<option value="${esc(m)}"${s.mode === m ? ' selected' : ''}>${esc(dl('stateValues', m, m))}</option>`).join('')}</select></div>`; }).join('');
    const legend = SCALE.map(([v, c]) => `<span style="display:inline-flex;align-items:center;gap:4px;margin-right:8px"><i style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${c}"></i>${v}${v === SCALE[SCALE.length - 1][0] ? '+' : ''}</span>`).join('');
    body.innerHTML = `<p class="note">${esc(t('Simulated: Sabine reverberation time and the room equation with typical absorption values and sound power levels, not a measurement. Flanking paths and the direct field are ignored.'))}</p>
      <label class="opt"><input type="checkbox" id="acouTint"${tint.on ? ' checked' : ''}>${esc(t('Tint the rooms by level in dB(A)'))}</label>
      ${tint.on ? `<div class="note" id="acouLegend">${legend} dB(A) · ${esc(t('grey: no level'))}</div>` : ''}
      ${rows}<p class="note" id="acouNow">${esc(nowText)}</p><p class="note">${esc(doorText)}</p>${manual}
      <p class="note">${esc(t('Reverberation at 500 Hz: dry below {a} s, normal up to {b} s, echoing above.', { a: fmtNum(api.words.dryBelowS), b: fmtNum(api.words.echoingAboveS) }))}</p>`;
    body.querySelectorAll('[data-g]').forEach(el => { el.onclick = () => select(el.dataset.g); });
    body.querySelectorAll('select[data-src]').forEach(el => { el.onchange = () => { try { api.setMode(el.dataset.src, el.value); } catch (er) { app.log && app.log('warn', 'acoustics', er.message); } }; });
    const cb = body.querySelector('#acouTint'); if (cb) cb.onchange = () => { setTint(cb.checked); draw(); };
  }
  function select(g) { try { app.select(g); if (app.focus && app.mode === 'orbit') { const m = app.meshByGuid && app.meshByGuid.get(g); if (m) app.focus(m); } } catch { /* none */ } }
  let tm = 0;
  const later = () => { clearTimeout(tm); tm = setTimeout(() => { if (tint.on) paint(api.rooms()); if (!sec.open) return; if (body.contains(document.activeElement) && /SELECT/.test(document.activeElement.tagName)) return; draw(); }, 120); };
  sec.addEventListener('toggle', () => { if (sec.open) draw(); });
  app.on('acoustics', later);
  app.registerReset('simulation', () => { const was = tint.on; if (was) setTint(false); return was ? 'acoustics view' : false; }, 'acoustics view', () => ({ tint: tint.on }));
  const ui = { section: sec, draw, setTint, tint: () => tint.on, colourAt: g => { const m = tint.planes.get(g); return m ? '#' + m.material.color.getHexString() : null; }, open: () => { if (app.shell && app.shell.openSide) app.shell.openSide('services'); requestAnimationFrame(() => { sec.open = true; sec.scrollIntoView({ block: 'start' }); }); } };
  app.acousticsUi = ui;
  return ui;
}
