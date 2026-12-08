// Simple room acoustics (data 2026-12-04 `acoustics`). SIMULATED with textbook formulas and typical absorption values, not a measurement and not a sound simulation. No DOM except the block
// of the Thermal panel. Without `acoustics` in the data (the 2026-12-03 file) this module does nothing.
//
//   reverberation  Sabine, T = 0.161 V / A, A = sum(S_i alpha_i) + the furniture allowance of the data, at 500 Hz and at 1 kHz. The surfaces and alphas are the data's. The open boundaries between
//                  rooms are surfaces of the data with alpha 1 (open aperture): the design values contain them. A door that is OPEN adds its open area (air.connections openAreaM2) as absorption 1 to
//                  both rooms it joins; the leaf's own small absorption stays. With every interior door closed the result is the data's design value (checked to 0.02 s).
//                  Words (thresholds typical for living rooms): dry below 0.4 s, normal 0.4 to 0.8 s, echoing above 0.8 s (at 500 Hz).
//   level          a source is ON when its device is on in the page (TV on, hood fan running on a stage, ventilation unit on, heat pump on, pool pump on; the washing machine has no state in the data:
//                  it is a choice in the block or app.acoustics.setMode). Its sound POWER level LwA is the data's. In the source room only the reverberant field is used (the direct field is ignored):
//                      Lp = Lw + 10 log10(4 / A)                          A the mean of the 500 Hz and 1 kHz absorption areas
//                  Into a neighbouring room through each separating element e (the data's separations: walls and floors by their mass-law Rw, an interior door by its state: Rw 27 dB closed,
//                  5 dB open; an open boundary of air.connections is an opening, R = 0):
//                      L2 = L1 - R_e + 10 log10(S_e / A2)                 summed over the elements as energy, and over the sources
//                  One more step: a room next to a neighbour gets the neighbour's level through its own elements in the same way (not back into the source room). Nothing else: no flanking paths,
//                  no frequency dependence beyond the two bands, no direct field, no diffraction. Outdoor sources (heat pump unit, pool pump) are not carried into the rooms (the data has no facade
//                  Rw): sources() gives their level at the nearest corner of the house by the plain free-field law Lp = Lw - 8 - 20 log10 r (a hard ground, Q = 2).
// API: app.acoustics = { rooms(), between(roomA, roomB), sources(), setMode(id, mode|null), formulas(), words }, event 'acoustics'.
import { app } from './app.js';
import { t, dl, fmtNum } from './i18n.js';
import { esc } from './shared.js';

const lg = x => 10 * Math.log10(x), sumDb = a => (a.length ? lg(a.reduce((s, v) => s + Math.pow(10, v / 10), 0)) : null);
export const WORDS = { dryBelowS: 0.4, echoingAboveS: 0.8 };
export const wordOf = t500 => (t500 < WORDS.dryBelowS ? 'dry' : t500 > WORDS.echoingAboveS ? 'echoing' : 'normal');

export function initAcoustics() {
  const data = app.systems, AC = data && data.acoustics;
  if (!AC || !AC.rooms || !AC.separations) return null;
  const SV = () => app.statevars, st = id => { try { return app.getState(id); } catch { return undefined; } };
  const live = id => { try { return app.svc ? app.svc.isLive(id) : true; } catch { return true; } };
  const rooms = AC.rooms.map((r, i) => ({ ...r, i })), byGuid = new Map(rooms.map(r => [r.guid, r]));
  const nameOf = r => { try { return SV().names.thing(r.guid); } catch { return r.label; } };
  const srcName = s => { try { return app.svc.names.thing(s.node); } catch { return s.node; } };
  const doorConn = new Map(((data.air && data.air.connections) || []).filter(c => c.element).map(c => [c.element, c]));
  const openBoundaries = ((data.air && data.air.connections) || []).filter(c => c.kind === 'open-boundary' && c.rooms.every(g => byGuid.has(g)));
  const manual = new Map();   // source id -> mode chosen in the block or by a tool (sources whose device has no state in the data)
  const roomOf = x => rooms.find(r => r.guid === x || r.label === x || nameOf(r) === x || (r.labels && Object.values(r.labels).includes(x)));

  // ---------- reverberation ----------
  const doorOpen = sep => sep.kind === 'door' && st(sep.element) === 'open';
  function absorption(r) {
    let a5 = r.surfaces.reduce((s, x) => s + x.areaM2 * x.alpha500, 0) + r.furniture.absorptionM2, a1 = r.surfaces.reduce((s, x) => s + x.areaM2 * x.alpha1000, 0) + r.furniture.absorptionM2, openDoors = 0;
    for (const sep of AC.separations) if (sep.kind === 'door' && sep.rooms.includes(r.guid) && doorOpen(sep)) { const c = doorConn.get(sep.element), area = c ? c.openAreaM2 : sep.areaM2; a5 += area; a1 += area; openDoors += area; }
    return { a500: a5, a1000: a1, openDoorM2: openDoors };
  }
  // ---------- elements between rooms ----------
  function elements() {
    const out = [];
    for (const sep of AC.separations) {
      const open = doorOpen(sep), R = sep.kind === 'door' ? (open ? sep.rwOpenDb : sep.rwClosedDb) : sep.rwDb;
      out.push({ id: sep.id, kind: sep.kind, label: sep.label, rooms: sep.rooms, areaM2: sep.areaM2, Rw: R, state: sep.kind === 'door' ? (open ? 'open' : 'closed') : null });
    }
    for (const c of openBoundaries) out.push({ id: c.id, kind: 'open-boundary', label: c.label, rooms: c.rooms, areaM2: c.openAreaM2, Rw: 0, state: 'open' });
    return out;
  }
  const composite = els => { const S = els.reduce((s, e) => s + e.areaM2, 0); return S > 0 ? -lg(els.reduce((s, e) => s + e.areaM2 * Math.pow(10, -e.Rw / 10), 0) / S) : null; };

  // ---------- sources ----------
  function modeOf(s) {
    if (manual.has(s.id)) return manual.get(s.id);
    const L = s.lwDbaByMode; let m = null;
    if (s.node === 'cooker-hood') { try { if (app.hood && app.hood.running()) m = app.hood.stage(); } catch { /* no hood */ } if (m === 'on') m = 'stage-2'; }
    else { const v = st(s.node); if (v !== undefined) m = v; }
    if (m == null || typeof L[m] !== 'number') return null;
    if (s.node !== 'cooker-hood' && !live(s.node)) return null;
    return m;
  }
  const stateless = s => s.node !== 'cooker-hood' && st(s.node) === undefined;
  function outdoorLevel(s) {   // free field, hard ground: Lp = Lw - 8 - 20 log10 r, r to the nearest corner of a room outline
    const lw = s.lwDbaByMode[modeOf(s)], p = s.position; let r = Infinity;
    for (const rm of data.rooms || []) for (const q of rm.polygon || []) r = Math.min(r, Math.hypot(q[0] - p[0], q[1] - p[1], (rm.z0 || 0) + 1 - p[2]));
    r = Math.max(1, r); return { r, level: lw - 8 - 20 * Math.log10(r) };
  }

  // ---------- the whole calculation ----------
  function compute() {
    const A = new Map(rooms.map(r => [r.guid, absorption(r)])), els = elements(), Am = g => (A.get(g).a500 + A.get(g).a1000) / 2;
    const adj = new Map(rooms.map(r => [r.guid, []]));
    for (const e of els) { const [a, b] = e.rooms; if (adj.has(a) && adj.has(b)) { adj.get(a).push({ to: b, e }); adj.get(b).push({ to: a, e }); } }
    const contrib = new Map(rooms.map(r => [r.guid, []])), srcs = AC.sources.map(s => ({ ...s, mode: modeOf(s) }));
    for (const s of srcs) {
      s.levels = {};
      if (s.mode == null || s.outdoors || !byGuid.has(s.room)) continue;
      const lw = s.lwDbaByMode[s.mode], L1 = lw + lg(4 / Am(s.room)); s.levels[s.room] = L1; contrib.get(s.room).push({ from: s.id, level: L1, via: null });
      const second = [];
      for (const { to: b, e } of adj.get(s.room)) {   // first step: the elements of that pair, as energy
        const Lb = sumDb(adj.get(s.room).filter(x => x.to === b).map(x => L1 - x.e.Rw + lg(x.e.areaM2 / Am(b)))); if (Lb == null || s.levels[b] != null) continue;
        s.levels[b] = Lb; contrib.get(b).push({ from: s.id, level: Lb, via: [e.id] }); second.push({ b, Lb });
      }
      for (const { b, Lb } of second) for (const x of adj.get(b)) {   // second step: through one more element, not back into the source room
        if (x.to === s.room) continue;
        const L = Lb - x.e.Rw + lg(x.e.areaM2 / Am(x.to)); contrib.get(x.to).push({ from: s.id, level: L, via: ['via ' + b, x.e.id] }); s.levels[x.to] = sumDb([s.levels[x.to], L].filter(v => v != null));
      }
    }
    return { A, els, contrib, srcs, Am };
  }
  let cache = null; const dirty = () => { cache = null; };
  const calc = () => (cache || (cache = compute()));

  const api = {
    rooms() {
      const c = calc();
      return rooms.map(r => {
        const a = c.A.get(r.guid), t5 = 0.161 * r.volumeM3 / a.a500, t1 = 0.161 * r.volumeM3 / a.a1000, list = c.contrib.get(r.guid), lvl = sumDb(list.map(x => x.level));
        return { id: r.guid, name: nameOf(r), volumeM3: r.volumeM3, t500: +t5.toFixed(3), t1000: +t1.toFixed(3), designT500: r.reverberationT500S, designT1000: r.reverberationT1000S, word: wordOf(t5), absorptionAreaM2: +a.a500.toFixed(3), absorptionArea1000M2: +a.a1000.toFixed(3), openDoorAbsorptionM2: +a.openDoorM2.toFixed(3),
          levelDbA: lvl == null ? null : +lvl.toFixed(1), sources: list.map(x => ({ source: x.from, levelDbA: +x.level.toFixed(1), via: x.via })) };
      });
    },
    between(ra, rb) {
      const a = roomOf(ra), b = roomOf(rb); if (!a || !b) throw new Error('No room "' + (!a ? ra : rb) + '". Use a room name or id from get_acoustics.');
      const c = calc(), els = c.els.filter(e => e.rooms.includes(a.guid) && e.rooms.includes(b.guid));
      const R = composite(els), S = els.reduce((s, e) => s + e.areaM2, 0), Ab = c.Am(b.guid), Aa = c.Am(a.guid);
      return { from: nameOf(a), to: nameOf(b), elements: els.map(e => ({ ...e, Rw: +e.Rw.toFixed(1) })), areaM2: +S.toFixed(3), RwEffective: R == null ? null : +R.toFixed(1),
        levelDifferenceDb: R == null ? null : +(R + lg(Ab / S)).toFixed(1), levelDifferenceBackDb: R == null ? null : +(R + lg(Aa / S)).toFixed(1), adjacent: els.length > 0, note: els.length ? 'D = Rw_eff + 10 log10(A_receiving / S), diffuse fields in both rooms' : 'these rooms share no separating element in the data' };
    },
    sources() {
      const c = calc();
      return c.srcs.map(s => { const o = { id: s.id, name: srcName(s), node: s.node, room: s.room, outdoors: !!s.outdoors, mode: s.mode, on: s.mode != null, lwDbaByMode: s.lwDbaByMode, valueSource: s.valueSource, hasPageState: !stateless(s) };
        if (s.outdoors && s.mode != null) { const d = outdoorLevel(s); o.distanceToHouseM = +d.r.toFixed(1); o.levelAtHouseDba = +d.level.toFixed(1); } else o.levelsDbA = Object.fromEntries(Object.entries(s.levels).map(([g, v]) => [nameOf(byGuid.get(g)), +v.toFixed(1)]));
        return o; });
    },
    setMode(id, mode) { const s = AC.sources.find(x => x.id === id || x.node === id); if (!s) throw new Error('No sound source "' + id + '" (' + AC.sources.map(x => x.id).join(', ') + ').'); if (mode == null || mode === 'off') manual.delete(s.id); else { if (typeof s.lwDbaByMode[mode] !== 'number') throw new Error('"' + mode + '" is not a mode of ' + s.id + ' (' + Object.keys(s.lwDbaByMode).filter(k => typeof s.lwDbaByMode[k] === 'number').join(', ') + ').'); manual.set(s.id, mode); } dirty(); emit('mode'); return modeOf(s); },
    formulas: () => FORMULAS, words: WORDS, wordOf, simulated: true, active: true, absorption: AC.absorption,
  };
  app.acoustics = api;
  function emit(what) { dirty(); app.emit('acoustics', { what }); scheduleUi(); }
  const nodes = new Set([...AC.sources.map(s => s.node), 'cooker-hood', 'hood-makeup-air-flap']), doors = new Set(AC.separations.filter(s => s.kind === 'door').map(s => s.element));
  app.on('state', e => { if (e && (nodes.has(e.id) || doors.has(e.id))) emit('state'); });
  app.on('hood', () => emit('hood')); app.on('svclive', () => emit('live'));
  app.registerReset('simulation', () => { const had = manual.size > 0; manual.clear(); dirty(); return had ? 'acoustics' : false; }, 'acoustics', () => ({ manual: [...manual] }));
  mountUi();
  return api;

  // ---------- the Acoustics block of the Thermal panel ----------
  function mountUi() {
    const body = document.getElementById('thermSec') && document.getElementById('thermSec').parentElement; if (!body || document.getElementById('acouSec')) return;
    const sec = document.createElement('details'); sec.className = 'sec'; sec.id = 'acouSec';
    sec.innerHTML = `<summary>${esc(t('Acoustics'))}</summary><div class="sec-b" id="acouBody"></div>`; body.appendChild(sec);
    const host = sec.querySelector('#acouBody');
    function draw() {
      const rs = api.rooms(), ss = api.sources(), nameOfSrc = id => (ss.find(x => x.id === id) || {}).name || id;
      const rows = rs.map(r => `<div class="row" data-g="${esc(r.id)}" style="cursor:pointer"><span>${esc(r.name)}</span><span><b>${fmtNum(+r.t500.toFixed(2))} s</b> ${esc(r.word === 'dry' ? t('dry sound') : r.word === 'echoing' ? t('echoing') : t('normal sound'))} · ${r.levelDbA == null ? esc(t('no level')) : '<b>' + fmtNum(+r.levelDbA.toFixed(0)) + ' dB(A)</b> ' + esc(r.sources.map(x => nameOfSrc(x.source)).filter((v, i, a) => a.indexOf(v) === i).join(', '))}</span></div>`).join('');
      const srcRows = ss.filter(s => !s.hasPageState).map(s => { const modes = Object.keys(s.lwDbaByMode).filter(k => typeof s.lwDbaByMode[k] === 'number'); return `<div class="row"><span>${esc(s.name)}</span><select data-src="${esc(s.id)}" aria-label="${esc(s.name)}"><option value="off">${esc(dl('stateValues', 'off', 'off'))}</option>${modes.map(m => `<option value="${esc(m)}"${s.mode === m ? ' selected' : ''}>${esc(dl('stateValues', m, m))}</option>`).join('')}</select></div>`; }).join('');
      host.innerHTML = `<p class="note">${esc(t('Simulated: Sabine reverberation time and the room equation with typical absorption values and sound power levels, not a measurement. Flanking paths and the direct field are ignored.'))}</p>${rows}${srcRows}<p class="note">${esc(t('Reverberation at 500 Hz: dry below {a} s, normal up to {b} s, echoing above.', { a: fmtNum(WORDS.dryBelowS), b: fmtNum(WORDS.echoingAboveS) }))}</p>`;
      host.querySelectorAll('[data-g]').forEach(el => { el.onclick = () => { try { app.select(el.dataset.g); } catch { /* none */ } }; });
      host.querySelectorAll('select[data-src]').forEach(el => { el.onchange = () => { try { api.setMode(el.dataset.src, el.value); } catch (er) { app.log && app.log('warn', 'acoustics', er.message); } }; });
    }
    sec.addEventListener('toggle', () => { if (sec.open) draw(); }); api.redraw = () => { if (sec.open && !(host.contains(document.activeElement) && /SELECT/.test(document.activeElement.tagName))) draw(); };
  }
  function scheduleUi() { if (scheduleUi.tm) return; scheduleUi.tm = setTimeout(() => { scheduleUi.tm = 0; if (api.redraw) api.redraw(); }, 200); }
}

const FORMULAS = {
  sabine: 'T = 0.161 V / A, A = sum(S alpha) + furniture, at 500 Hz and 1 kHz; an open interior door adds its open area as absorption 1',
  room: 'in the source room: Lp = Lw + 10 log10(4 / A) (the direct field is ignored), A the mean of the two bands',
  neighbour: 'L2 = L1 - R + 10 log10(S / A2) through each separating element, summed as energy; doors by state (27 dB closed, 5 dB open); an open boundary R = 0; one more step through the neighbour',
  composite: 'R_eff = -10 log10(sum(S_i 10^(-R_i / 10)) / sum(S_i)); level difference D = R_eff + 10 log10(A_receiving / S)',
  outdoor: 'a free-field point source on hard ground: Lp = Lw - 8 - 20 log10 r',
  words: 'reverberation at 500 Hz: dry below 0.4 s, normal 0.4 to 0.8 s, echoing above 0.8 s (typical for living rooms)',
  ignored: 'flanking transmission, frequency dependence beyond 500 Hz and 1 kHz, the direct field, outdoor sound into the rooms, structure-borne sound',
};
