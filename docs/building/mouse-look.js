// Mouse look under pointer lock, shared by first person (walk.js) and fly mode (fly.js): which part of a pointermove the view turns by.
//
// The browser's movement is not always the hand's. Chromium on Windows keeps the hidden cursor in the window by putting it back in the
// middle when it comes near an edge; now and then one sample is measured from the wrong point and carries hundreds or thousands of pixels,
// and the first sample after the lock is taken often carries the way from where the cursor was. Applied as they come, the view turns by a
// right angle or more in one frame. So:
//  - the caller turns only while the lock is its own, and the first event after the lock is taken is dropped (reset(1) on pointerlockchange);
//  - the samples of an event (getCoalescedEvents(): what a 1000 Hz mouse sends between two frames) are judged one by one when they add up to
//    the event's own movement; otherwise the event is one sample;
//  - a sample is suspect when it is longer than both an allowance for the time it covers (9 px per ms, at least 48 px: 150 px in a 60 Hz
//    frame, 19 degrees) and four times the longest good sample of the last tenth of a second. A suspect is held back and the next sample
//    decides: long too and the same way, both are used (a fast flick: one sample late, nothing lost); short, the same way, and the suspect at
//    most 2.5 times its allowance, both are used (a short flick); anything else drops it (a lone spike, or a spike and its correction);
//  - after a long frame the browser hands over what the hand did meanwhile as the coalesced samples of one event, each judged as above, so it
//    is kept. A lone big event after a long frame cannot be told from a spike: it is judged the same way (dropped, the view lags behind the
//    hand, it never jumps). An earlier version used it whole and let a spike through whenever a slow frame came first.
// Nothing is scaled by the frame time or the device pixel ratio: a delta is an angle whatever the frame rate.
// The trackpad scroll and pinch (classifyWheel, wheelIntent, wheelLook, pinchBy) are below the mouse filter.
// ?lookdebug=1 logs every dropped sample to the console; stats() counts (app.walk.lookStats(), app.fly.lookStats()).
// ?rawmouse=1 asks for raw movement, requestPointerLock({ unadjustedMovement: true }) (Chromium; NotSupportedError falls back to the plain
// lock). Off by default: raw counts leave out the pointer speed and acceleration the system is set to, so the feel would change with the
// mouse's DPI and the user's settings. A number scales the raw counts (?rawmouse=0.5).

const Q = (() => { try { return new URLSearchParams(location.search); } catch { return new URLSearchParams(''); } })();
const DEBUG = Q.get('lookdebug') === '1';
const RAW = (() => { const v = parseFloat(Q.get('rawmouse')); return v > 0 ? v : 0; })();
const MIN_PX = 48, PX_PER_MS = 9, GROW = 4, SHORT_FLICK = 2.5, ENV_MS = 100, HOLD_MS = 120, ALIKE = 0.5;
let rawOn = false;   // the lock in force was granted with unadjustedMovement

// the event the look listens to: pointermove (coalesced samples, mouse only), mousemove where there are no pointer events
export const lookEventName = () => (typeof PointerEvent !== 'undefined' && 'onpointermove' in document ? 'pointermove' : 'mousemove');

// requestPointerLock for mouse look: with ?rawmouse the raw lock first, the plain one when the platform does not have it. Returns what the
// browser returns (a promise in Chromium, undefined in older browsers).
export function requestLock(el) {
  if (!el || !el.requestPointerLock) return Promise.reject(new Error('This browser has no pointer lock.'));
  const plain = () => { rawOn = false; return el.requestPointerLock(); };
  if (!RAW) return plain();
  let p;
  try { p = el.requestPointerLock({ unadjustedMovement: true }); } catch { return plain(); }
  if (!p || typeof p.then !== 'function') { rawOn = false; return p; }   // no promise: a browser that ignores the option
  return p.then(() => { rawOn = true; }, err => { if (err && err.name === 'NotSupportedError') return plain(); throw err; });
}

// ---------- the trackpad: wheel events that are a hand on a pad, not a wheel ----------
// A two-finger scroll arrives as a stream of wheel events, a pinch as wheel events with ctrlKey. First person and flight read the scroll as
// looking around (deltaX turns, deltaY tilts) and the pinch as a zoom; a mouse wheel keeps its old job (instruments, flight speed).
// classifyWheel(e, mem) tells the two apart per event; `mem` is the caller's memory object ({}), kept between events. A wheel event reads as a
// trackpad when deltaMode is 0 (pixels) and one of:
//  - deltaX is not 0 (a wheel has no sideways axis);
//  - deltaY is not a whole number, or 0 < |deltaY| < 40 (pads send small, fine steps; a wheel notch is 100 or 120 px);
//  - it comes less than 25 ms after the one before, unless it is a whole wheel step (a multiple of 100 or 120 px): a pad sends a run, a wheel
//    sends one notch and then a gap.
// deltaMode 1 or 2 (lines, pages) is always a wheel. A gesture stays what it started as: an event within 300 ms of the last one keeps its kind,
// except that a gesture that started as a wheel turns into a trackpad on the first sure sign of one (deltaX, fractions, small steps). Whole steps
// of a wheel that follow a pad gesture within 300 ms are read as the pad's; wait a third of a second after the pad to use the wheel.
export const WHEEL_GAP_MS = 25, WHEEL_SMALL = 40, WHEEL_KEEP_MS = 300;
const wheelStep = v => { const a = Math.abs(v); return a >= 100 && Number.isInteger(a) && (a % 100 === 0 || a % 120 === 0); };
export function classifyWheel(e, mem = {}) {
  const t = e.timeStamp != null ? e.timeStamp : performance.now();
  const dx = +e.deltaX || 0, dy = +e.deltaY || 0, ady = Math.abs(dy);
  if (!dx && !dy) return mem.kind || 'wheel';   // nothing moved: not a sign of either
  const gap = mem.at != null ? t - mem.at : Infinity, fresh = mem.kind && gap >= 0 && gap < WHEEL_KEEP_MS;
  let kind, sure = false;
  if (e.deltaMode) kind = 'wheel';
  else if (dx !== 0 || !Number.isInteger(dy) || (ady > 0 && ady < WHEEL_SMALL)) { kind = 'trackpad'; sure = true; }
  else if (gap >= 0 && gap < WHEEL_GAP_MS && !wheelStep(dy)) { kind = 'trackpad'; sure = true; }
  else kind = 'wheel';
  if (fresh && !e.deltaMode) { if (mem.kind === 'trackpad') kind = 'trackpad'; else if (!sure) kind = 'wheel'; }
  mem.kind = kind; mem.at = t;
  return kind;
}
let padMode = 'auto';   // 'auto' (classifyWheel), 'on' (every wheel looks), 'off' (the wheel is always a wheel)
export const trackpadMode = () => padMode;
export function setTrackpadMode(m) { padMode = m === 'on' || m === 'off' ? m : 'auto'; return padMode; }
// what a wheel event means now: 'pinch' (zoom), 'look' (turn the view) or 'wheel' (the old job). Worked out once per event, so every listener agrees.
const padMem = {}, intents = new WeakMap();
export function wheelIntent(e) {
  let w = intents.get(e); if (w) return w;
  const auto = classifyWheel(e, padMem);
  w = e.ctrlKey ? (auto === 'trackpad' ? 'pinch' : 'wheel') : padMode === 'on' ? 'look' : padMode === 'off' ? 'wheel' : auto === 'trackpad' ? 'look' : 'wheel';
  intents.set(e, w); return w;
}
// radians per pixel of scroll: 0.0016 turns 800 px (a full comfortable two-finger swipe, with its inertia) by 73 degrees
export const WHEEL_LOOK_K = 0.0016;
// [yaw, pitch] change for a wheel event, before the zoom factor: scrolling right looks right, scrolling down looks down (as a mouse moved right / down)
export function wheelLook(e) {
  const u = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  return [-(+e.deltaX || 0) * u * WHEEL_LOOK_K, -(+e.deltaY || 0) * u * WHEEL_LOOK_K];
}
// the pinch: view.k is 0 (the mode's own field of view) to 1 (the narrowest); a pinch out (negative deltaY) raises it. 0.012 per px: a full
// pinch is some 80 px of deltaY in a handful of events.
export const view = { k: 0 };
export const PINCH_K = 0.012, FOV_NARROW = 28;
export function pinchBy(deltaY) { view.k = Math.min(1, Math.max(0, view.k - (+deltaY || 0) * PINCH_K)); return view.k; }
export const pinchFov = base => base + (FOV_NARROW - base) * view.k;

export function createLook(name = 'look') {
  const S = { skip: 0, held: null, env: 0, envT: 0, lastT: 0, tickAt: 0, gap: 1000 / 60 };
  const st = { events: 0, samples: 0, used: 0, dropped: 0, held: 0, confirmed: 0, skipped: 0, coalesced: 0, last: null };
  const envAt = t => (S.env ? S.env * Math.exp(-Math.max(0, t - S.envT) / ENV_MS) : 0);
  const cos = (a, b) => (a.dx * b.dx + a.dy * b.dy) / (a.m * b.m || 1);
  const drop = (s, why) => {
    st.dropped++; st.last = { why, dx: s.dx, dy: s.dy, allowance: Math.round(s.allow || 0) };
    if (DEBUG) console.info(`[look ${name}] dropped ${s.dx}, ${s.dy} px: ${why} (allowance ${Math.round(s.allow || 0)} px)`);
  };
  // the first event after the lock is taken (skip = 1) and everything held back are forgotten
  function reset(skip = 0) { S.skip = skip; S.held = null; S.env = 0; S.envT = 0; S.lastT = 0; S.tickAt = 0; }
  // an event the caller does not turn by (a glide or the stair holds the camera): it counts as the first after the lock, and nothing of it is kept
  function idle() { if (S.skip > 0) { S.skip--; st.skipped++; } S.held = null; S.env = 0; S.lastT = 0; }
  // once per frame (the mode's ticker): the frame interval, and a suspect that no sample followed goes
  function frame(now) {
    if (S.tickAt && now > S.tickAt) S.gap = now - S.tickAt;
    S.tickAt = now;
    if (S.held && performance.now() - S.held.t > HOLD_MS) { drop(S.held, 'alone'); S.held = null; }
  }
  function judge(s, out) {
    s.m = Math.hypot(s.dx, s.dy);
    const dt = S.lastT ? s.t - S.lastT : S.gap; S.lastT = s.t;
    if (!s.m) return;
    const span = Math.min(50, Math.max(1, Math.min(dt > 0 ? dt : 1, S.gap)));   // the time the sample covers: never more than a frame
    s.allow = Math.max(MIN_PX, PX_PER_MS * span, GROW * envAt(s.t));
    if (S.held && s.t - S.held.t > HOLD_MS) { drop(S.held, 'alone'); S.held = null; }
    const h = S.held;
    if (s.m <= s.allow) {
      if (h) {
        if (cos(h, s) > ALIKE && h.m <= SHORT_FLICK * h.allow) { st.confirmed++; out(h); }
        else drop(h, cos(h, s) > ALIKE ? 'far longer than the next sample' : 'against the movement');
        S.held = null;
      }
      out(s); return;
    }
    if (h) {
      if (cos(h, s) > ALIKE && s.m <= 3 * h.m && h.m <= 3 * s.m) { st.confirmed++; S.held = null; out(h); out(s); return; }
      drop(h, cos(h, s) > ALIKE ? 'not like the next sample' : 'against the next sample');
    }
    st.held++; S.held = s;
  }
  // a pointermove (or mousemove) while the lock is the caller's: [dx, dy] in pixels to turn by, or null
  function feed(e) {
    st.events++;
    const ex = +e.movementX || 0, ey = +e.movementY || 0, et = e.timeStamp || performance.now();
    let list = null;
    if (typeof e.getCoalescedEvents === 'function') {
      try {
        const c = e.getCoalescedEvents();
        if (c && c.length > 1) {
          let sx = 0, sy = 0; for (const q of c) { sx += +q.movementX || 0; sy += +q.movementY || 0; }
          if (Math.abs(sx - ex) <= 1 + Math.abs(ex) * 0.02 && Math.abs(sy - ey) <= 1 + Math.abs(ey) * 0.02) list = c;
        }
      } catch { /* no coalesced samples */ }
    }
    if (list) st.coalesced++;
    const samples = list ? list.map(q => ({ dx: +q.movementX || 0, dy: +q.movementY || 0, t: q.timeStamp || et })) : [{ dx: ex, dy: ey, t: et }];
    if (S.skip > 0) {
      S.skip--; st.skipped++; S.lastT = samples[samples.length - 1].t;
      if (DEBUG && (ex || ey)) console.info(`[look ${name}] dropped ${ex}, ${ey} px: the first event after the lock`);
      return null;
    }
    let ox = 0, oy = 0;
    const out = s => { ox += s.dx; oy += s.dy; st.used++; S.env = Math.max(s.m || Math.hypot(s.dx, s.dy), envAt(s.t)); S.envT = s.t; };
    for (const s of samples) { st.samples++; judge(s, out); }
    if (!ox && !oy) return null;
    const k = rawOn ? RAW : 1;
    return [ox * k, oy * k];
  }
  const stats = () => ({ ...st, raw: rawOn, rawScale: RAW || null, debug: DEBUG, holding: !!S.held });
  return { feed, reset, idle, frame, stats };
}
