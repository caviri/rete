// The 3D behaviour of the swimming pool (what the drawings of fixtures-pool.js do): the opening in the ground where the pool is (the sunken terrace with its kerb only without the land layer), the water surface (a shader: depth tint, ripple from the
// wind, sun glint, sky reflection, rain rings, ice, the glow of the underwater lights), the cover sliding over the water, the lights, the multiport handle, the gauge needle, the heat pump fan, the door of
// the plant house, the stream of the fill spout, the screen of the control box. Everything that moves runs in a 20 fps ticker that exists only while the page animates (the scenery `animate` flag, no
// reduced motion, a visible tab): otherwise the pool is a still picture and idle renders nothing.
// The lawn lies 0.27 m above the IFC terrain the data is drawn on (fixtures.js GZ): the paving, the plant house and the heat pump are drawn at the data's heights, in a sunken terrace with a kerb.
// app.pool.view = { hole(), waterZ(), cover(), lights(), ripple(), ... }
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import { poolCompound } from './pool.js';
import { poseDyn } from './fixtures-things.js';
import { MP_ANGLE, gaugeAngle } from './fixtures-pool.js';

const cl = (v, a, b) => Math.min(b, Math.max(a, v)), rad = d => d * Math.PI / 180;
const LAWN = -0.03, TERRAIN = -0.3;

const WATER_VS = `varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
const WATER_FS = `
uniform float uTime, uAmp, uRain, uIce, uSnow, uDark, uAlpha;
uniform vec2 uDrift, uMid; uniform vec3 uSun, uSky, uDeep, uShallow, uSunCol;
uniform vec4 uLamp[2];
varying vec3 vW;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f); return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
void main() {
  vec2 p = vW.xy;
  float depth = mix(1.6, 1.2, clamp((p.x - 5.0) / 8.0, 0., 1.));
  // the ripple: two moving noise layers along the drift of the wind, calmer in the lee (upwind side of the basin)
  float lee = mix(0.45, 1.0, clamp(dot(p - uMid, uDrift) / 6.0 + 0.5, 0., 1.));
  vec2 q = p * 2.6 - uDrift * uTime * 0.9, q2 = p * 6.5 - uDrift * uTime * 1.6 + 7.;
  float e = 0.012;
  float h0 = vn(q) * 0.65 + vn(q2) * 0.35;
  vec2 g = vec2(vn(q + vec2(e, 0.)) * 0.65 + vn(q2 + vec2(e, 0.) * 2.5) * 0.35 - h0, vn(q + vec2(0., e)) * 0.65 + vn(q2 + vec2(0., e) * 2.5) * 0.35 - h0) / e;
  // rain rings: a grid of cells, each with a ring that grows and fades
  vec2 rg = vec2(0.);
  if (uRain > 0.01) { vec2 c = p * 3.0; vec2 id = floor(c), f = fract(c) - 0.5; float ph = hash(id) + uTime * (0.7 + 0.8 * hash(id + 3.)); float age = fract(ph); float on = step(hash(id + floor(ph) * 1.7), uRain);
    float r = age * 0.45, d = length(f - (vec2(hash(id + 9.), hash(id + 5.)) - 0.5) * 0.4); float ring = on * smoothstep(0.05, 0.0, abs(d - r)) * (1. - age); rg = normalize(f + 1e-4) * ring * 2.5; }
  vec3 n = normalize(vec3(-(g * uAmp * 0.55 + rg * 0.35), 1.0));
  vec3 V = normalize(cameraPosition - vW);
  float fr = pow(1.0 - clamp(dot(n, V), 0., 1.), 4.0) * 0.9 + 0.04;
  vec3 col = mix(uShallow, uDeep, smoothstep(1.15, 1.65, depth));
  col *= 0.55 + 0.45 * uSunCol.r;
  // the lamps: a soft glow of the water around each light, stronger near the wall they sit in
  float glow = 0.;
  for (int i = 0; i < 2; i++) { vec4 L = uLamp[i]; float d = length(p - L.xy); glow += L.w * exp(-d * d * 0.1); }
  col += vec3(0.3, 0.85, 1.0) * glow * (0.5 + 1.1 * uDark);
  vec3 refl = uSky; col = mix(col, refl, fr);
  // the sun on the ripples
  vec3 R = reflect(-uSun, n); float spec = pow(max(dot(R, V), 0.), 90.0) * 1.8 + pow(max(dot(R, V), 0.), 14.0) * 0.12;
  col += uSunCol * spec * step(0.0, uSun.z);
  float alpha = mix(0.62, 0.9, smoothstep(1.15, 1.65, depth)) + fr * 0.2 + spec * 0.3 + glow * 0.35;
  // ice and snow: a skin that whitens the surface
  float ice = uIce * (0.8 + 0.2 * vn(p * 9.));
  col = mix(col, vec3(0.78, 0.9, 0.96) * (0.5 + 0.5 * uSunCol.r), ice * 0.85); alpha = mix(alpha, 0.97, ice);
  col = mix(col, vec3(0.9, 0.92, 0.95) * (0.45 + 0.55 * uSunCol.r), uSnow); alpha = mix(alpha, 1.0, uSnow);
  gl_FragColor = vec4(col, clamp(alpha, 0., 1.) * uAlpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function initPoolView(model) {
  const { P, svc, data, p } = model; if (!P) return null;
  const th = id => svc.thingFor(id), dyn = (id, k) => (th(id) && th(id).dyn ? th(id).dyn[k] : null);
  const C = poolCompound(P), B = P.basin, X0 = B.innerRect[0][0], X1 = B.innerRect[1][0], Y0 = B.innerRect[0][1], Y1 = B.innerRect[2][1];
  const root = new THREE.Group(); root.name = 'poolView'; app.scene.add(root);
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate && !sc.still) && !red && !document.hidden; };
  const north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
  const clock = { t: 0 };
  { const sn = data.nodes.find(n => n.id === 'pool-surround'), S = P.footprint && P.footprint.surround; if (sn && S && app.walkSurfaces) app.walkSurfaces.add({ id: 'pool-paving', box: [S[0][0], S[0][1], S[2][0], S[2][1]], z: sn.p[2] + sn.size[2] / 2 }); }   // the paving is a surface the walker stands on (step-walk.js)

  // ---------------------------------------------------------------- the sunken terrace
  // a rectangle of the lawn is not drawn (a discard in the two ground materials); inside it the terrain is at the IFC level, a patch of lawn, a kerb of concrete round its edge
  const hole = new THREE.Vector4(C.x0, C.y0, C.x1, C.y1);
  if (app.land && app.land.h) hole.set(X0 - 0.3, Y0 - 0.3, X1 + 0.3, Y1 + 0.3);   // land layer: the ground is open over the basin only (the paving and the plant house are drawn at the terrain level of the data)
  const holeU = { value: hole };
  function patchGround(m) {
    if (!m || m.userData.poolHole) return; m.userData.poolHole = true;
    const prev = m.onBeforeCompile, key = m.customProgramCacheKey ? m.customProgramCacheKey() : '';
    m.onBeforeCompile = (s, r) => {
      if (prev) prev(s, r); s.uniforms.uPoolHole = holeU;
      s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vPoolW;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvPoolW = (modelMatrix * vec4(transformed, 1.)).xy;');
      s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vPoolW; uniform vec4 uPoolHole;').replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vPoolW.x > uPoolHole.x && vPoolW.x < uPoolHole.z && vPoolW.y > uPoolHole.y && vPoolW.y < uPoolHole.w) discard;');
    };
    m.customProgramCacheKey = () => key + '-pool'; m.needsUpdate = true;
  }
  const inHole = (x, y) => x > C.x0 && x < C.x1 && y > C.y0 && y < C.y1;
  function groundHole() {
    const sg = app.scene.getObjectByName('sceneryGround'), g = app.ground;
    if (g) { patchGround(g.material); if (!g.userData.poolRay) { g.userData.poolRay = true; const r0 = g.raycast.bind(g); g.raycast = (rc, hits) => { const n = hits.length; r0(rc, hits); for (let i = hits.length - 1; i >= n; i--) { const q = hits[i].point; if (inHole(q.x, q.y)) hits.splice(i, 1); } }; } }
    if (sg) patchGround(sg.material);
  }
  let snowNow = 0, sheetSnow = -1;
  const lawnMat = new THREE.MeshStandardMaterial({ color: '#4d7a30', roughness: 1, metalness: 0 });
  const kerbMat = new THREE.MeshStandardMaterial({ color: '#a9a9a2', roughness: 0.85, metalness: 0 });
  // with the land layer the terrain is at the IFC level here (a flat pad, -0.30): the ground is the same height all round the paving, so no sunken terrace, no patch of lawn and no kerb
  if (!(app.land && app.land.h)) {
    // the patch of lawn at the IFC terrain level: the rectangle minus the paved surround
    const S = B && P.footprint.surround, sx0 = S[0][0], sy0 = S[0][1], sx1 = S[1][0], sy1 = S[2][1];
    const shape = new THREE.Shape([new THREE.Vector2(C.x0, C.y0), new THREE.Vector2(C.x1, C.y0), new THREE.Vector2(C.x1, C.y1), new THREE.Vector2(C.x0, C.y1)]);
    shape.holes.push(new THREE.Path([new THREE.Vector2(sx0, sy0), new THREE.Vector2(sx0, sy1), new THREE.Vector2(sx1, sy1), new THREE.Vector2(sx1, sy0)]));
    const pg = new THREE.ShapeGeometry(shape); pg.translate(0, 0, TERRAIN - 0.004);
    const patch = new THREE.Mesh(pg, lawnMat); patch.name = 'poolLawn'; patch.receiveShadow = true; patch.raycast = () => {}; root.add(patch);
    const kg = [], kt = 0.14, h = LAWN - TERRAIN;
    const kb = (x0, y0, x1, y1) => kg.push(new THREE.BoxGeometry(x1 - x0, y1 - y0, h).translate((x0 + x1) / 2, (y0 + y1) / 2, TERRAIN + h / 2));
    kb(C.x0, C.y0, C.x1, C.y0 + kt); kb(C.x0, C.y1 - kt, C.x1, C.y1); kb(C.x0, C.y0 + kt, C.x0 + kt, C.y1 - kt); kb(C.x1 - kt, C.y0 + kt, C.x1, C.y1 - kt);
    kg.forEach(g => { g.deleteAttribute('uv'); });
    const kerb = new THREE.Mesh(kg.length ? mergeBoxes(kg) : null, kerbMat); kerb.name = 'poolKerb'; kerb.receiveShadow = true; kerb.raycast = () => {}; root.add(kerb);
  }
  function mergeBoxes(gs) {
    const pos = [], nor = []; for (const g0 of gs) { const g = g0.toNonIndexed(); pos.push(...g.attributes.position.array); nor.push(...g.attributes.normal.array); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3)); return g;
  }

  // ---------------------------------------------------------------- the water
  const U = {
    uTime: { value: 0 }, uAmp: { value: 0.2 }, uRain: { value: 0 }, uIce: { value: 0 }, uSnow: { value: 0 }, uDark: { value: 0 }, uAlpha: { value: 1 },
    uDrift: { value: new THREE.Vector2(...P.wind.driftVector) }, uMid: { value: new THREE.Vector2((X0 + X1) / 2, (Y0 + Y1) / 2) }, uSun: { value: new THREE.Vector3(0, 0, 1) },
    uSky: { value: new THREE.Color('#9fc6e6') }, uDeep: { value: new THREE.Color('#0f6f9c') }, uShallow: { value: new THREE.Color('#55c2da') }, uSunCol: { value: new THREE.Color('#ffffff') },
    uLamp: { value: [new THREE.Vector4(7, -5.4, 0, 0), new THREE.Vector4(11, -5.4, 0, 0)] },
  };
  const water = new THREE.Mesh(new THREE.PlaneGeometry(X1 - X0, Y1 - Y0), new THREE.ShaderMaterial({ uniforms: U, vertexShader: WATER_VS, fragmentShader: WATER_FS, transparent: true, depthWrite: false }));
  water.position.set((X0 + X1) / 2, (Y0 + Y1) / 2, B.waterZ); water.name = 'poolWater'; water.renderOrder = 5; water.raycast = () => {}; root.add(water);
  // the underwater lights: a soft point light each, only on when they are and it is dark (the light count of the scene never changes: no recompile)
  const lights = ['pool-light-1', 'pool-light-2'].map((id, i) => { const n = data.nodes.find(x => x.id === id), l = new THREE.PointLight(0xbfe9ff, 0, 7, 1.6); if (n) l.position.set(n.p[0], n.p[1] + 0.5, n.p[2] + 0.05); root.add(l); return { id, l, n }; });

  // ---------------------------------------------------------------- what follows the model
  const S0 = () => model.raw();
  const wx = () => { try { return app.weather && app.weather.active && app.weather.active() ? app.weather.now() : null; } catch { return null; } };
  let uCover = 0, coverOff = null, doorU = 0, doorOff = null, fanW = 0, fanOff = null;
  const coverTarget = () => { const s = S0(); return s ? (s.cover === 'closed' ? 1 : 0) : (app.getState('pool-cover') === 'closed' ? 1 : 0); };
  function poseCover() {
    const sh = dyn('pool-cover', 'sheet'); if (!sh) return; const s = S0(), lv = s ? s.level : 0;
    if (!sh.userData.base) sh.userData.base = sh.position.clone();
    sh.position.z = sh.userData.base.z + lv / 100; sh.scale.x = Math.max(0.001, uCover); sh.visible = true; poseDyn(sh);
  }
  function moveCover() {
    const to = coverTarget(); if (Math.abs(to - uCover) < 1e-3) { uCover = to; poseCover(); return; }
    if (!animOk()) { uCover = to; poseCover(); app.requestRender(); return; }
    if (coverOff) return;
    coverOff = app.addTicker(dt => { if (!animOk()) { uCover = coverTarget(); poseCover(); app.requestRender(); coverOff = null; return false; } const d = to - uCover, sp = Math.max(0, dt) / 3; uCover = Math.abs(d) <= sp ? coverTarget() : uCover + Math.sign(d) * sp; poseCover(); app.requestRender(); if (Math.abs(coverTarget() - uCover) < 1e-3) { coverOff = null; return false; } }, { fps: 20 });
  }
  function poseDoor() { const d = dyn('plant-house', 'door'); if (d) { d.rotation.z = -doorU * Math.PI * 0.5; poseDyn(d); } }
  function moveDoor() {
    const to = app.getState('plant-house') === 'open' ? 1 : 0; if (Math.abs(to - doorU) < 1e-3) return;
    if (!animOk()) { doorU = to; poseDoor(); app.requestRender(); return; }
    if (doorOff) return;
    doorOff = app.addTicker(dt => { if (!animOk()) { doorU = app.getState('plant-house') === 'open' ? 1 : 0; poseDoor(); app.requestRender(); doorOff = null; return false; } const target = app.getState('plant-house') === 'open' ? 1 : 0, d = target - doorU, sp = Math.max(0, dt) / 0.6; doorU = Math.abs(d) <= sp ? target : doorU + Math.sign(d) * sp; poseDoor(); app.requestRender(); if (doorU === target) { doorOff = null; return false; } }, { fps: 30 });
  }
  const darkness = () => { const g = app.sun && app.sun.get ? app.sun.get() : null; return g ? cl((8 - g.elevation) / 12, 0, 1) : 0; };
  const lightsOn = () => { const s = S0(), set = model.settings(); if (!s) return false; const month = +s.date.slice(5, 7), auto = p.lightsMonths.includes(month) && s.h >= p.lightsFrom && s.h < p.lightsTo; return (set.lights === 'on' || (set.lights !== 'off' && auto)) && (model.avail().lights); };
  function pose() {
    const s = S0(); if (!s) return;
    // the multiport handle, the gauge needle
    const hd = dyn('pool-multiport', 'handle'); if (hd) { const a = -rad(MP_ANGLE[s.valve] || 0); if (Math.abs(hd.rotation.z - a) > 1e-4) { hd.rotation.z = a; poseDyn(hd); } }
    const nd = dyn('pool-filter', 'needle'); if (nd) { const a = -gaugeAngle(s.fp); if (Math.abs(nd.rotation.x - a) > 1e-4) { nd.rotation.x = a; poseDyn(nd); } }
    // the stream of the spout while the auto-fill valve is open
    const st = dyn('pool-fill-spout', 'stream'); if (st) { if (!st.userData.base) st.userData.base = st.position.clone(); const top = -0.23, len = Math.max(0.01, top - (B.waterZ + s.level / 100)), v = s.fillOn ? len : 0.001; st.scale.z = v; st.position.z = top - v / 2 + (st.userData.base.z - (-0.23)); poseDyn(st); }
    // the lights
    const on = lightsOn(), dk = darkness();
    lights.forEach((o, i) => { const lamp = dyn(o.id, 'plamp'); if (lamp) { const g = on ? 2.2 : 0; if (lamp.userData.glow !== g) { lamp.userData.glow = g; if (th(o.id)) svc.refresh(th(o.id)); } } o.l.intensity = on && dk > 0.15 ? 9 * dk : 0; U.uLamp.value[i].z = 0; U.uLamp.value[i].w = on ? 1 : 0; });
    U.uDark.value = dk; moveCover(); poseCover();
    // the water
    water.position.z = B.waterZ + s.level / 100; water.visible = !(model.volume && model.volume() <= (model.p.emptyM3 || 0.05));   // an emptied pool (pool-drain.js) has no water surface
    updateLook(); screen();
  }
  function updateLook() {
    const w = wx(), s = S0(); if (!s) return;
    const V = w ? w.wind * p.windTo25 * p.sheltering : 0, closed = s.cover === 'closed' || uCover > 0.98;
    U.uAmp.value = cl(V / 4.5, 0.08, 1.4) * (closed ? 0.0 : 1);
    if (w) { const b = rad(w.windDir + north() + 180); U.uDrift.value.set(Math.sin(b), Math.cos(b)); }
    U.uRain.value = w && !closed ? cl((w.precip || 0) / 3, 0, 1) : 0;
    U.uIce.value = s.Tw <= 0.05 ? 1 : cl(1 - s.Tw / 1.5, 0, 1) * 0.0;
    let snow = 0; try { if (app.weather && app.weather.ground && wx()) { const g = app.weather.ground(); snow = g.snowCm > 0.5 ? cl(g.snowCm / 3, 0, 1) : 0; } } catch { /* no weather */ }
    U.uSnow.value = closed ? snow : 0;
    snowNow = snow;
    try { const sun = app.sun.get(); U.uSun.value.copy(sun.direction); const k = cl(sun.elevation / 40, 0, 1) * (1 - 0.7 * (w ? w.cloud : 0)); U.uSunCol.value.setScalar(0.35 + 0.65 * k); U.uSunCol.value.multiplyScalar(1); } catch { /* no sun */ }
    try { const hm = app.lighting && app.lighting.hemi && app.lighting.hemi(); if (hm) { U.uSky.value.copy(hm.color).multiplyScalar(1.1); } } catch { /* none */ }
    const g = app.ground && app.ground.material ? app.ground.material.color : null; if (g) lawnMat.color.copy(g).multiplyScalar(0.75).lerp(new THREE.Color('#2f6b24'), 0.25);
    lawnMat.color.lerp(new THREE.Color('#e8ebf0'), cl(snowNow, 0, 1) * 0.9);
    const sh = dyn('pool-cover', 'sheet'), sk = Math.round(cl(snowNow, 0, 1) * 10);
    if (sh && sh.userData.mats && sk !== sheetSnow) { sheetSnow = sk; sh.userData.mats.live.color.set('#2d6a8f').lerp(new THREE.Color('#eef1f5'), sk / 10 * 0.9); if (th('pool-cover')) svc.refresh(th('pool-cover')); }
    U.uAlpha.value = 1;
  }
  // the screen of the control box
  let lastScreen = 0;
  function screen() {
    const sc = dyn('pool-control', 'screen'), s = S0(); if (!sc || !s) return; const now = performance.now(); if (now - lastScreen < 400) return; lastScreen = now;
    const c = sc.userData.canvas, g = c.getContext('2d'), W = c.width, H = c.height, set = model.settings(), ctl = th('pool-control'), live = ctl && ctl.live;
    g.fillStyle = live ? '#0d1b24' : '#050709'; g.fillRect(0, 0, W, H);
    if (live) {
      g.textBaseline = 'top'; g.fillStyle = '#7fd4ff'; g.font = 'bold 20px monospace'; g.fillText(t('POOL') + '  ' + (set.pump === 'off' ? t('pump off') : s.bw ? t('backwash') : s.valve), 8, 6);
      g.fillStyle = '#ffd15a'; g.font = 'bold 30px monospace'; g.fillText(s.Tw.toFixed(1) + ' °C', 8, 32); g.font = '18px monospace';
      g.fillStyle = '#e7f6ff'; g.fillText('pH ' + s.ph.toFixed(2) + '   ' + Math.round(s.redox) + ' mV', 8, 72); g.fillText(t('level') + ' ' + (s.level >= 0 ? '+' : '') + s.level.toFixed(1) + ' cm   ' + s.fp.toFixed(2) + ' bar', 8, 94);
      g.fillStyle = '#9fb7c4'; g.font = '14px monospace'; g.fillText(t('simulated') + (s.hp ? '  ' + t('HP') : '') + (s.fillOn ? '  ' + t('FILL') : ''), 8, 118);
    }
    sc.userData.tex.needsUpdate = true; app.requestRender();
  }
  // the fan of the heat pump spins while it runs (only while animating)
  function fan() {
    const s = S0(), f = dyn('pool-heatpump', 'fan'); if (!f) return; const run = !!(s && s.hp && th('pool-heatpump').live);
    if (run && animOk() && !fanOff) fanOff = app.addTicker(dt => { const s2 = S0(); const on = !!(s2 && s2.hp && th('pool-heatpump').live) && animOk(); if (!on) { fanOff = null; return false; } f.rotation.x += Math.max(0, dt) * 14; poseDyn(f); app.requestRender(); }, { fps: 20 });
  }
  // the water ripples and the rain rings move with the clock while the page animates
  let rippleOff = null;
  function ripple() {
    if (animOk() && !rippleOff && U.uAmp.value > 0.001 || (animOk() && !rippleOff && U.uRain.value > 0)) rippleOff = app.addTicker(dt => { if (!animOk()) { rippleOff = null; return false; } clock.t += Math.max(0, Math.min(dt, 0.2)); U.uTime.value = clock.t; app.requestRender(); }, { fps: 20 });
  }
  const all = () => { groundHole(); pose(); fan(); ripple(); moveDoor(); app.requestRender(); };
  for (const ev of ['pool', 'time', 'weather', 'scenery', 'ready', 'state', 'svclive']) app.on(ev, () => { try { all(); } catch (e) { console.warn('[building] pool view', e); } });
  document.addEventListener('visibilitychange', () => { fan(); ripple(); });
  all();
  const api = { hole: () => ({ ...C }), inHole, waterZ: () => water.position.z, waterMesh: () => water, cover: () => ({ u: uCover, moving: !!coverOff, target: coverTarget() }), door: () => ({ u: doorU, moving: !!doorOff }),
    lights: () => lights.map(o => ({ id: o.id, intensity: o.l.intensity, glow: (dyn(o.id, 'plamp') || { userData: {} }).userData.glow || 0 })), ripple: () => ({ amp: U.uAmp.value, rain: U.uRain.value, ice: U.uIce.value, snow: U.uSnow.value, running: !!rippleOff, drift: [U.uDrift.value.x, U.uDrift.value.y] }),
    fan: () => ({ running: !!fanOff, angle: (dyn('pool-heatpump', 'fan') || { rotation: { x: 0 } }).rotation.x }), tickers: () => ({ cover: !!coverOff, door: !!doorOff, fan: !!fanOff, ripple: !!rippleOff }), uniforms: U, root, refresh: all };
  model.view = api;
  return api;
}
