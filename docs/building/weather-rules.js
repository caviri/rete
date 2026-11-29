// Rules that read the weather and the house together. Small listeners (the systems file's rule mechanism is a fixed set of kinds, not extensible at run
// time): each one writes to the log and tells the status bar when its condition starts to hold, not on every change.
//   rain       precipitation at the house while an exterior window or door is open or tilted: a warning that names the room
//   snow       snow on the ground: a note on the roof structure (the depth as a load on the plan against the design snow load of the data)
//   storm      wind of 14 m/s (Beaufort 7) or more: a notification
// The evaluation runs on the weather, the clock and the openings changing; it uses app.weather.now() (so it follows the source and the what-if).
import { app } from './app.js';
import { t, L } from './i18n.js';
import { roomName } from './classes.js';
import { nf } from './shared.js';

const RAIN_MM_H = 0.1, STORM_MS = 14, SNOW_KN_PER_M = 2.0;   // settled snow: about 2 kN per m3 (200 kg/m3)
const bft = v => [0.3, 1.6, 3.4, 5.5, 8, 10.8, 13.9, 17.2, 20.8, 24.5, 28.5, 32.7].filter(x => v >= x).length;

export function initWeatherRules() {
  const W = app.weather; if (!W || app.weatherRules) return app.weatherRules;
  const active = new Set();   // the conditions that hold now (a key each); a message is sent when a key is new
  const say = (key, level, msg) => { if (active.has(key)) return; active.add(key); try { app.log && app.log(level, 'weather', msg); } catch { /* log not ready */ } try { app.notify && app.notify(msg, { ms: 9000 }); } catch { /* no status bar */ } };
  const roomLabel = guid => { const r = app.systems && app.systems.rooms && app.systems.rooms.find(x => x.guid === guid); return roomName(guid, r ? r.label : String(guid)); };
  function openExterior() {
    const out = []; const ops = (app.systems && app.systems.openings) || [];
    for (const o of ops) { if (!o.exterior) continue; let s = null; try { s = app.getState(o.guid); } catch { /* no state */ } if (s === 'open' || s === 'tilted') out.push(o); }
    return out;
  }
  function evaluate() {
    const now = new Set(); let w = null, g = null;
    if (W.active()) { try { w = W.now(); g = W.ground(); } catch { w = null; } }
    if (w) {
      const P = w.precip || 0;
      if (P >= RAIN_MM_H) for (const o of openExterior()) { const key = 'rain:' + o.guid; now.add(key); say(key, 'warn', t('It is raining ({rate} mm/h) and {name} is open in {room}', { rate: nf(P, 1), name: L(o, o.label), room: roomLabel((o.rooms || [])[0]) })); }
      if (g && g.snowCm > 0.5) {
        const roof = ((app.systems && app.systems.structure && app.systems.structure.elements) || []).find(e => e.role === 'roof-covering'), design = roof && roof.props && roof.props.snowLoadKNm2OnPlan;
        const kn = g.snowCm / 100 * SNOW_KN_PER_M; now.add('snow');
        say('snow', 'info', design != null
          ? t('{cm} cm of snow lie on the roof: about {kn} kN/m² on the plan, the roof is designed for {design} kN/m²', { cm: nf(g.snowCm, 0), kn: nf(kn, 2), design: nf(design, 2) })
          : t('{cm} cm of snow lie on the roof', { cm: nf(g.snowCm, 0) }));
      }
      if (w.wind >= STORM_MS) { now.add('storm'); say('storm', 'warn', t('Storm wind at the house: {ms} m/s (Beaufort {b})', { ms: nf(w.wind, 1), b: bft(w.wind) })); }
    }
    for (const k of [...active]) if (!now.has(k)) active.delete(k);   // the condition ended: it can be announced again
  }
  let pend = false; const later = () => { if (pend) return; pend = true; queueMicrotask(() => { pend = false; try { evaluate(); } catch (e) { console.warn('[building] weather rules', e); } }); };
  for (const ev of ['weather', 'time', 'state']) app.on(ev, e => { if (ev === 'weather' && e && e.what === 'fx') return; later(); });
  app.weatherRules = { evaluate, active: () => [...active] };
  later();
  return app.weatherRules;
}
