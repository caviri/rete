// The weather in the 3D scene. It reads app.weather (weather.js) and sets what the scene and the scenery expose for it:
//   light      scene.js setWeatherLight: the sun follows the direct beam (DNI against the clear-sky DNI), the sky and ambient follow the diffuse share,
//              a grey sky, a fainter sun disc, fog distance (mist). Night is not touched. A floor of 5 % of the sun keeps the house readable.
//   clouds     scenery.js setWeather: the cover of the sky dome, its drift (with the wind) and its grey
//   wind       the sway and lean of trees and grass (scenery.js), gusts as slow noise while the animation runs
//   rain/snow  wet ground and snow cover (shaders of the scenery: ground, trees, fence tops...), and the particles below
// Particles (one draw call each, created when first needed, taken out of the scene when not needed): rain streaks (LineSegments), snow flakes
// (Points) and splash rings on the ground (Points); all positions come from the vertex shader (no CPU work per particle), slanted by the wind, density
// by the precipitation rate, and not drawn inside the house volume (so the field follows the camera into the rooms and shows through the windows).
// The idle rule: particles, gusts and lightning exist only while the scenery's animate flag is on, the quality is not low and reduced motion is not set;
// everything ticks through app.addTicker (the capped rate of the quality level). Changing the hour applies the look once and asks for one render.
import * as THREE from 'three';
import { app } from './app.js';
import { SNOW } from './batch.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = cl((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const reduced = () => { try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };
const COUNTS = { low: { rain: 0, snow: 0, splash: 0 }, medium: { rain: 1600, snow: 1300, splash: 160 }, high: { rain: 3400, snow: 2600, splash: 320 } };
const BOX = new THREE.Vector3(36, 36, 20);

export function initWeatherFx() {
  if (app.weatherFx) return app.weatherFx;
  const W = app.weather;
  let time = 0, tickOff = null, cur = {}, key = '', pend = false, flash = 0, flashAt = 0, nextFlash = 0, gustClock = 0, lastGust = 1;
  const parts = { rain: null, snow: null, splash: null };   // {obj, uniforms, n}
  const shared = { uTime: { value: 0 }, uC: { value: new THREE.Vector3() }, uBox: { value: BOX }, uHmin: { value: new THREE.Vector3() }, uHmax: { value: new THREE.Vector3() }, uPx: { value: 400 } };

  // ---- the house volume the particles keep out of ----
  const house = () => {
    const b = app.houseBox; if (!b) return;
    shared.uHmin.value.set(b.min.x - 0.35, b.min.y - 0.35, -1); shared.uHmax.value.set(b.max.x + 0.35, b.max.y + 0.35, b.max.z + 0.1);
  };
  const GLSL_IN = 'bool inHouse(vec3 w){ return w.x > uHmin.x && w.x < uHmax.x && w.y > uHmin.y && w.y < uHmax.y && w.z < uHmax.z; }';
  const wrap = 'vec3 wrapAt(vec3 q){ vec3 w; w.xy = uC.xy + mod(q.xy - uC.xy + uBox.xy * .5, uBox.xy) - uBox.xy * .5; w.z = mod(q.z, uBox.z); return w; }';
  const COMMON = 'uniform float uTime; uniform vec3 uC, uBox, uHmin, uHmax;\n' + GLSL_IN + '\n' + wrap + '\n';
  const mat = (vs, fs, extra) => new THREE.ShaderMaterial({ transparent: true, depthWrite: false, fog: false, toneMapped: false, uniforms: { ...shared, ...extra }, vertexShader: COMMON + vs, fragmentShader: fs });

  function rand(n, stride) { const a = new Float32Array(n * stride); for (let i = 0; i < a.length; i++) a[i] = Math.random(); return a; }
  function makeRain(n) {
    const g = new THREE.BufferGeometry(), s = rand(n, 3), pos = new Float32Array(n * 2 * 4), w = new Float32Array(n * 2 * 3), end = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) for (let k = 0; k < 2; k++) { const j = i * 2 + k; w[j * 3] = s[i * 3]; w[j * 3 + 1] = s[i * 3 + 1]; w[j * 3 + 2] = s[i * 3 + 2]; end[j] = k; }
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 2 * 3), 3)); g.setAttribute('aSeed', new THREE.BufferAttribute(w, 3)); g.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
    const u = { uV: { value: new THREE.Vector3(0, 0, -9) }, uLen: { value: 0.6 }, uAlpha: { value: 0.3 }, uCol: { value: new THREE.Color(0.78, 0.84, 0.94) } };
    const m = mat(`attribute vec3 aSeed; attribute float aEnd; uniform vec3 uV; uniform float uLen; varying float vA;
      void main(){ vec3 w = wrapAt(aSeed * uBox + uV * uTime); w -= normalize(uV) * (aEnd * uLen); vA = 1. - aEnd * .85;
        gl_Position = inHouse(w) ? vec4(2., 2., 2., 1.) : projectionMatrix * viewMatrix * vec4(w, 1.); }`,
      'uniform vec3 uCol; uniform float uAlpha; varying float vA; void main(){ gl_FragColor = vec4(uCol, uAlpha * vA); }', u);
    const o = new THREE.LineSegments(g, m); o.frustumCulled = false; o.renderOrder = 20; o.name = 'weatherRain'; o.userData.max = n; o.userData.weatherLayer = 'rain'; return { obj: o, u, n };
  }
  function makeSnow(n) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); g.setAttribute('aSeed', new THREE.BufferAttribute(rand(n, 3), 3));
    const u = { uV: { value: new THREE.Vector3(0, 0, -1.3) }, uSize: { value: 0.06 } };
    const m = mat(`attribute vec3 aSeed; uniform vec3 uV; uniform float uPx, uSize;
      void main(){ vec3 q = aSeed * uBox + uV * uTime; q.x += sin(uTime * .7 + aSeed.x * 40.) * .7; q.y += cos(uTime * .6 + aSeed.y * 37.) * .7;
        vec3 w = wrapAt(q); vec4 mv = viewMatrix * vec4(w, 1.);
        gl_Position = inHouse(w) ? vec4(2., 2., 2., 1.) : projectionMatrix * mv; gl_PointSize = clamp(uSize * uPx / max(-mv.z, .5), 1.5, 14.); }`,
      'void main(){ float d = length(gl_PointCoord - .5); if (d > .5) discard; gl_FragColor = vec4(.96, .97, 1., .9 * smoothstep(.5, .15, d)); }', u);
    const o = new THREE.Points(g, m); o.frustumCulled = false; o.renderOrder = 21; o.name = 'weatherSnow'; o.userData.max = n; o.userData.weatherLayer = 'snow'; return { obj: o, u, n };
  }
  function makeSplash(n) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); g.setAttribute('aSeed', new THREE.BufferAttribute(rand(n, 3), 3));
    const u = { uGround: { value: 0.02 } };
    const m = mat(`attribute vec3 aSeed; uniform float uPx, uGround; varying float vP;
      void main(){ float ph = fract(aSeed.z + uTime * 1.9); vP = ph; vec3 w = wrapAt(vec3(aSeed.xy * uBox.xy, 0.)); w.z = uGround; vec4 mv = viewMatrix * vec4(w, 1.);
        gl_Position = inHouse(w) || length(w.xy - uC.xy) > 14. ? vec4(2., 2., 2., 1.) : projectionMatrix * mv; gl_PointSize = clamp((.06 + ph * .34) * uPx / max(-mv.z, .5), 2., 48.); }`,
      'varying float vP; void main(){ float d = length(gl_PointCoord - .5) * 2.; float r = smoothstep(.2, 0., abs(d - .8)); gl_FragColor = vec4(.85, .9, .97, r * (1. - vP) * .55); }', u);
    const o = new THREE.Points(g, m); o.frustumCulled = false; o.renderOrder = 19; o.name = 'weatherSplash'; o.userData.max = n; o.userData.weatherLayer = 'splash'; return { obj: o, u, n };
  }
  const MAKE = { rain: makeRain, snow: makeSnow, splash: makeSplash };
  function show(name, count) {   // count 0: out of the scene
    let p = parts[name];
    if (!count) { if (p && p.obj.parent) { app.scene.remove(p.obj); } if (p) p.count = 0; return 0; }
    const cap = COUNTS[app.getQuality()][name];
    if (!p || p.n !== cap) { if (p) { app.scene.remove(p.obj); p.obj.geometry.dispose(); p.obj.material.dispose(); } p = parts[name] = MAKE[name](cap); }
    p.count = Math.max(1, Math.min(cap, Math.round(count)));
    p.obj.geometry.setDrawRange(0, name === 'rain' ? p.count * 2 : p.count);
    if (!p.obj.parent) app.scene.add(p.obj);
    return p.count;
  }

  // ---- the model of what is falling ----
  const northDeg = () => (app.sun && app.sun.site ? app.sun.site.northAzimuthDeg : 0) || 0;
  const toward = from => { const th = ((from + 180 + northDeg()) * Math.PI) / 180; return [Math.sin(th), Math.cos(th)]; };   // the model's x, y of the way the wind blows
  const animOk = () => { const s = app.scenery && app.scenery.get && app.scenery.get(); return !!(s && s.on && s.animate) && COUNTS[app.getQuality()].rain > 0 && !reduced() && !document.hidden; };
  const sizePx = () => { const r = app.renderer, h = r.domElement.height || 600; return h / (2 * Math.tan((app.camera.fov * Math.PI) / 360)); };

  function look() {
    pend = false;
    const f = W.fx(), on = W.active(), w = on ? W.now() : null, g = on ? W.ground() : { snowCm: 0, wet: 0 };
    const o = { light: null, scen: null, rain: 0, snow: 0, splash: 0, v: null };
    if (w) {
      const c = w.cloud, kb = w.kb != null ? cl(w.kb, 0, 1) : 1 - 0.9 * Math.pow(c, 1.5), kt = w.kt != null ? cl(w.kt, 0, 1) : 1 - 0.75 * Math.pow(c, 3.4);
      const storm = w.thunder ? 1 : 0, P = w.precip || 0;
      const [tx, ty] = toward(w.windDir);
      o.light = { sun: lerp(0.06, 1, kb) * (1 - 0.3 * storm), sky: (1 + 1.7 * (1 - kb)) * (0.7 + 0.3 * kt) * (1 - 0.25 * storm), grey: cl(Math.pow(c, 1.3) * 0.8 + (P > 0.05 ? 0.1 : 0) + (w.fog ? 0.2 : 0) + 0.1 * storm, 0, 0.9), sunVis: 1 - 0.95 * smooth(0.3, 0.9, c), fogK: w.fog ? 0.15 : 1, wet: 0 };
      o.scen = { cover: Math.min(1.05, c * 1.05), grey: o.light.grey, sunVis: o.light.sunVis, cloudMul: 1, cloudDir: [-tx * 1.05, -ty * 1.05], windMul: 1, lean: [0, 0], wet: 0, snow: 0 };
      if (f.wind) { o.scen.windMul = cl(0.25 + w.wind / 5, 0.25, 3); o.scen.lean = [tx * cl(w.wind / 18, 0, 1), ty * cl(w.wind / 18, 0, 1)]; o.scen.cloudMul = cl(0.3 + w.wind / 6, 0.3, 3); }
      if (f.rain) { o.light.wet = g.snowCm > 0.5 ? 0 : g.wet; o.scen.wet = o.light.wet; o.scen.snow = W.snowCoverOf ? W.snowCoverOf(g.snowCm) : smooth(0.3, 6, g.snowCm) * 0.95; }   // weather.js snowCoverOf: the rule the energy what-if uses too
      if (!f.clouds) { o.scen.cover = null; o.scen.grey = 0; o.scen.sunVis = 1; o.scen.cloudDir = [1, 0.31]; o.scen.cloudMul = 1; }
      if (!f.light) o.light = null;
      if (f.rain && P > 0.05) {
        const t = w.precipType, dens = cl(0.12 + P / 8, 0.12, 1);
        o.type = t; o.dens = dens; o.wind = [tx, ty, w.wind];
      }
      o.thunder = !!w.thunder;
    }
    const nk = JSON.stringify(o, (k, v) => (typeof v === 'number' ? Math.round(v * 200) / 200 : v)) + app.getQuality() + animOk();
    if (nk === key) return; key = nk; cur = o;
    SNOW.cover.value = o.scen && o.scen.snow ? o.scen.snow : 0;   // the roof tiles and the PV glass (batch.js) get the same cover as the ground
    if (app.setWeatherLight) app.setWeatherLight(o.light ? { ...o.light, flash } : null);
    if (app.scenery && app.scenery.setWeather) app.scenery.setWeather(o.scen);
    particles();
    app.requestRender();
  }
  function particles() {
    const o = cur, ok = animOk() && o.type;
    const cap = COUNTS[app.getQuality()];
    let rain = 0, snow = 0, splash = 0, V = null;
    if (ok) {
      const [tx, ty, ws] = o.wind, drift = Math.min(ws * 0.55, 7);
      if (o.type === 'rain' || o.type === 'hail') { rain = cap.rain * o.dens; splash = o.type === 'rain' && o.dens > 0.25 ? cap.splash * o.dens : 0; V = [tx * drift, ty * drift, o.type === 'hail' ? -14 : -9]; }
      else if (o.type === 'sleet') { rain = cap.rain * o.dens * 0.45; snow = cap.snow * o.dens * 0.45; V = [tx * drift, ty * drift, -5.5]; }
      else if (o.type === 'snow') { snow = cap.snow * o.dens; V = [tx * drift * 0.5, ty * drift * 0.5, -1.3]; }
    }
    show('rain', rain); show('snow', snow); show('splash', splash);
    if (parts.rain && rain) { parts.rain.u.uV.value.set(V[0], V[1], V[2]); parts.rain.u.uLen.value = o.type === 'hail' ? 0.25 : 0.45 + 0.04 * Math.abs(V[2]); parts.rain.u.uAlpha.value = o.type === 'hail' ? 0.55 : 0.18 + 0.2 * o.dens; }
    if (parts.snow && snow) { const sv = o.type === 'sleet' ? [V[0] * 0.5, V[1] * 0.5, -2.2] : V; parts.snow.u.uV.value.set(sv[0], sv[1], sv[2]); }
    house();
    syncTicker();
  }
  const active = () => (parts.rain && parts.rain.count && parts.rain.obj.parent) || (parts.snow && parts.snow.count && parts.snow.obj.parent) || (cur.thunder && animOk() && !reduced()) || (cur.scen && cur.scen.windMul > 1.2 && animOk() && W.fx().wind);
  function syncTicker() {
    const want = !!active() && animOk();
    if (want && !tickOff) {
      const lv = app.qualityLevels()[app.getQuality()].fps; nextFlash = time + 3 + Math.random() * 6;
      tickOff = app.addTicker(tick, lv >= 60 ? {} : { fps: Math.max(lv, 12) });
    } else if (!want && tickOff) { tickOff(); tickOff = null; if (flash) { flash = 0; if (cur.light) app.setWeatherLight({ ...cur.light, flash: 0 }); } }
  }
  function tick(dt) {
    time += dt; shared.uTime.value = time;
    const m = app.mode === 'walk' || app.mode === 'fly' ? app.camera.position : app.controls.target;
    shared.uC.value.copy(m); shared.uPx.value = sizePx();
    // gusts: a slow noise on the wind multiplier of the scenery
    if (cur.scen && app.scenery && app.scenery.gust && W.fx().wind) { gustClock += dt; const g = 1 + 0.35 * (Math.sin(gustClock * 0.7) * 0.6 + Math.sin(gustClock * 1.9 + 1.3) * 0.4) * Math.min(1, cur.scen.windMul / 1.5); if (Math.abs(g - lastGust) > 0.01) { lastGust = g; app.scenery.gust(g); } }
    // lightning: a brief flash of the sky and ambient light, at most once every 4 s, never with reduced motion
    if (cur.thunder && !reduced()) {
      if (!flashAt && time >= nextFlash) { flashAt = time; nextFlash = time + 4 + Math.random() * 10; }
      if (flashAt) { const k = time - flashAt, f = k < 0.5 ? Math.max(0, Math.exp(-k * 9) * (k > 0.18 && k < 0.26 ? 0.4 : 1) + (k > 0.2 && k < 0.3 ? 0.5 : 0)) : 0; flash = cl(f, 0, 1); if (k >= 0.5) { flashAt = 0; flash = 0; } if (cur.light) app.setWeatherLight({ ...cur.light, flash }); }
    }
    return true;
  }

  const schedule = () => { if (pend) return; pend = true; queueMicrotask(look); };
  for (const ev of ['weather', 'time', 'quality', 'scenery', 'site', 'ready']) app.on(ev, schedule);
  addEventListener('resize', () => { shared.uPx.value = sizePx(); });
  document.addEventListener('visibilitychange', () => { key = ''; schedule(); });
  look();
  app.weatherFx = {
    apply: () => { key = ''; look(); },
    state: () => ({ light: app.setWeatherLight ? { ...(cur.light || {}), applied: !!cur.light } : null, scenery: cur.scen || null, type: cur.type || 'none', ticking: !!tickOff, flash,
      particles: { rain: parts.rain && parts.rain.obj.parent ? parts.rain.count : 0, snow: parts.snow && parts.snow.obj.parent ? parts.snow.count : 0, splash: parts.splash && parts.splash.obj.parent ? parts.splash.count : 0 },
      drawCalls: ['rain', 'snow', 'splash'].filter(k => parts[k] && parts[k].obj.parent && parts[k].count).length, reducedMotion: reduced(), quality: app.getQuality() }),
    flashNow: () => { flashAt = time; flash = 1; },
    // 0..1: how much of the roof and of the PV glass is under snow now (the shader's cover; the ground has the same number). For the energy model: modules under snow produce (1 - snowCover()) of what they would
    snowCover: () => SNOW.cover.value,
  };
  return app.weatherFx;
}
