// A flagpole in the garden, on the street side of the plot: page scenery, not data. A white pole 6 m high with a finial and a halyard on a concrete base, and a square 1.2 m
// flag with the rete logo (docs/img/logo.svg, drawn onto the flag's canvas; the back shows it the right way round too). The flag waves with the wind of the weather source: a
// vertex-shader ripple (travelling wave, its amplitude growing from the hoist to the fly), it streams downwind (opposite to where the wind comes from; true north is
// `northAzimuthDeg` from model +Y), hangs limp (the fly end drops) when the wind is zero or no weather is active, and flaps hard in a storm. It moves only while the scenery
// `animate` flag is on (the idle rule: a 20 fps ticker that exists only then); otherwise it keeps a static pose. The pole and the flag cast shadows.
// app.flag = { spot, direction(), state(), texture(), group }
import * as THREE from 'three';
import { app } from './app.js';

export const FLAG_SPOT = [-4.0, 0.5];   // model metres: to the right of the front door when facing it (the door is at y 5 on the west wall), 4 m out from the wall, clear of the front path, the stone path, the poles and the buried routes
const GZ = -0.03, POLE_H = 6.0, FW = 1.2, FH = 1.2;   // a square flag
// the land data's garden section (2026-12-04) names the spot of the flagpole: the array is changed in place, before anything reads it (scenery.js layout, facade.js path, initFlag)
export function flagSpotFromData() {
  const g = app.land && app.land.garden ? app.land.garden() : null, i = g && g.byId.flag;
  if (i && isFinite(i.x) && isFinite(i.y)) { FLAG_SPOT[0] = i.x; FLAG_SPOT[1] = i.y; }
  return FLAG_SPOT;
}
const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const U = { uT: { value: 0 }, uAmp: { value: 0.05 }, uL: { value: 0 }, uFW: { value: FW } };

function patch(m, depth) {
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, U);
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nuniform float uT, uAmp, uL, uFW;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
      float fu = clamp(position.x / uFW, 0.0, 1.0);
      float lim = 1.0 - uL;                                              // 1 limp ... 0 streaming
      float wave = sin(fu * 9.0 - uT * (3.0 + 9.0 * uL)) * 0.7 + sin(fu * 17.0 - uT * (5.0 + 13.0 * uL) + position.y * 3.0) * 0.3;
      transformed.z += wave * uAmp * fu * (0.35 + uL);
      transformed.y -= lim * 0.7 * fu * fu * 1.1;                        // the fly end drops when the wind is weak
      transformed.x *= 1.0 - lim * 0.18 * fu;`);
  };
  m.customProgramCacheKey = () => 'rete-flag' + (depth ? '-d' : '');
  return m;
}

export function initFlag() {
  if (app.flag) return app.flag;
  flagSpotFromData();
  const [px, py] = FLAG_SPOT, group = new THREE.Group(); group.name = 'flag'; group.position.set(px, py, app.groundZ ? app.groundZ(px, py) : app.land && app.land.h ? app.land.h(px, py) : GZ);   // on the drawn ground (app.groundZ: the land's terrain with the page's pad round the house)
  // ---- pole, base, finial, halyard: one mesh with vertex colours ----
  const parts = [], col = (g, hex) => { const c = new THREE.Color(hex), n = g.attributes.position.count, a = new Float32Array(n * 3); for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; } g.setAttribute('color', new THREE.BufferAttribute(a, 3)); g.deleteAttribute('uv'); parts.push(g.index ? g.toNonIndexed() : g); };
  col(new THREE.CylinderGeometry(0.03, 0.055, POLE_H, 14).rotateX(Math.PI / 2).translate(0, 0, 0.18 + POLE_H / 2), '#f4f4f1');
  col(new THREE.CylinderGeometry(0.28, 0.32, 0.22, 20).rotateX(Math.PI / 2).translate(0, 0, 0.11), '#9a9a95');
  col(new THREE.CylinderGeometry(0.07, 0.07, 0.04, 14).rotateX(Math.PI / 2).translate(0, 0, 0.2), '#7c7c78');
  col(new THREE.SphereGeometry(0.055, 12, 8).translate(0, 0, 0.18 + POLE_H + 0.05), '#d4a83a');
  col(new THREE.CylinderGeometry(0.01, 0.01, 0.05, 8).rotateX(Math.PI / 2).translate(0, 0, 0.18 + POLE_H + 0.01), '#d4a83a');
  col(new THREE.CylinderGeometry(0.0035, 0.0035, POLE_H - 0.4, 5).rotateX(Math.PI / 2).translate(0.07, 0, 0.2 + (POLE_H - 0.4) / 2 + 0.1), '#2b2c30');   // the halyard
  col(new THREE.BoxGeometry(0.03, 0.05, 0.12).translate(0.09, 0, 1.35), '#2b2c30');                                                                     // the cleat
  import('three/addons/utils/BufferGeometryUtils.js').then(({ mergeGeometries }) => {
    const pole = new THREE.Mesh(mergeGeometries(parts), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.1 }));
    pole.castShadow = true; pole.receiveShadow = true; pole.name = 'flagPole'; group.add(pole); app.requestRender();
  });
  // ---- the flag ----
  // A square flag in the logo's blue with the mark in white: the colours of the logo the other way round, and no lettering.
  // The mark is the logo's graph (docs/img/logo.svg: four nodes, five links), drawn here from its own coordinates.
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 512;
  const g = cv.getContext('2d'); g.fillStyle = '#2a6df4'; g.fillRect(0, 0, 512, 512);
  { const k = 512 / 120 * 0.74, ox = 256 - 84 * k, oy = 256 - 108.5 * k, X = x => ox + x * k, Y = y => oy + y * k;   // the mark's box is 43..125 x 63..151 in the SVG; centred, three quarters of the flag
    g.strokeStyle = '#ffffff'; g.lineWidth = 3.4 * k; g.lineCap = 'round'; g.globalAlpha = 0.95;
    for (const [a, b, c, d] of [[84, 76, 56, 116], [84, 76, 112, 116], [56, 116, 112, 116], [56, 116, 84, 142], [112, 116, 84, 142]]) { g.beginPath(); g.moveTo(X(a), Y(b)); g.lineTo(X(c), Y(d)); g.stroke(); }
    g.globalAlpha = 1; g.fillStyle = '#ffffff';
    for (const [x, y, r] of [[84, 74, 11], [54, 117, 9], [114, 117, 9], [84, 143, 8]]) { g.beginPath(); g.arc(X(x), Y(y), r * k, 0, Math.PI * 2); g.fill(); } }
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4;
  const info = { logo: true };
  const geo = new THREE.PlaneGeometry(FW, FH, 30, 12); geo.translate(FW / 2, 0, 0);
  const geoBack = geo.clone().translate(0, 0, -0.003); { const uv = geoBack.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setX(i, 1 - uv.getX(i)); }   // the back: u mirrored, so the logo reads the right way round from behind
  const mk = (map, side) => patch(new THREE.MeshStandardMaterial({ map, side, roughness: 0.85, metalness: 0 }), false);
  const front = new THREE.Mesh(geo, mk(tex, THREE.FrontSide)), back = new THREE.Mesh(geoBack, mk(tex, THREE.BackSide));   // 3 mm behind the front: the two sides never share a plane
  const dm = patch(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }), true);
  for (const m of [front, back]) { m.castShadow = true; m.receiveShadow = true; m.customDepthMaterial = dm; }   // culled like any mesh (the ripple stays within 0.4 m of the plane)
  geo.computeBoundingSphere(); geo.boundingSphere.radius += 0.5; back.geometry.computeBoundingSphere(); back.geometry.boundingSphere.radius += 0.5;
  const flag = new THREE.Group(); flag.name = 'flagCloth'; flag.add(front, back);
  flag.rotation.x = Math.PI / 2; flag.position.set(0, 0, 0.18 + POLE_H - FH / 2 - 0.12);   // upright: the plane's y is up, its x the fly, its normal across the wind
  const hoist = new THREE.Group(); hoist.position.set(0.06, 0, 0); hoist.add(flag); group.add(hoist);
  app.scene.add(group);

  // ---- the wind ----
  const W = () => app.weather, north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate && !sc.still && sc.wind > 0) && !red && !document.hidden; };
  let heading = Math.atan2(-0.7, -0.7), wind = 0, off = null;   // heading: the model direction the flag streams towards (rad, from +x)
  const factor = Math.log(POLE_H / 0.03) / Math.log(10 / 0.03);   // the 10 m wind of the weather source at the flag's height
  function read() {
    const w = W(), on = w && w.active && w.active(); let now = null; if (on) { try { now = w.now(); } catch { now = null; } }
    const sc = app.scenery && app.scenery.get && app.scenery.get();
    // with no weather source the flag takes the breeze the trees sway in (the scenery's wind setting: 0.4 is a light breeze of about 3 m/s)
    wind = now ? now.wind * factor : (sc && sc.on && sc.wind > 0 ? sc.wind * 8 * factor : 0);
    if (now) { const th = (now.windDir + 180 + north()) * Math.PI / 180; heading = Math.atan2(Math.cos(th), Math.sin(th)); }   // the way the wind blows: model (sin th, cos th)
  }
  let shown = null;   // the heading drawn: it turns towards the wind's instead of jumping, and swings a little in the gusts
  function pose(dt) {
    if (shown == null || !dt) shown = heading;
    else { let d = heading - shown; d = Math.atan2(Math.sin(d), Math.cos(d)); shown += d * Math.min(1, dt * 1.6); }
    const t = U.uT.value, k = cl(wind / 10, 0, 1);
    const gust = dt ? 0.82 + 0.18 * Math.sin(t * 0.7) + 0.1 * Math.sin(t * 1.9 + 1.3) : 1;          // slow gusts, only while it animates
    const swing = dt ? (0.14 - 0.08 * k) * (Math.sin(t * 0.9) * 0.6 + Math.sin(t * 2.3 + 0.7) * 0.4) : 0;   // a light wind wanders more than a strong one
    hoist.rotation.z = shown + swing;
    const w = wind * gust;
    U.uL.value = cl(w / 7, 0, 1); U.uAmp.value = 0.03 + 0.22 * cl(w / 14, 0, 1);
  }
  function sync() {
    group.visible = !app.scenery || !app.scenery.on || app.scenery.on();
    read(); pose(); app.requestRender();
    if (animOk() && wind > 0.05 && !off) off = app.addTicker(dt => { U.uT.value += Math.max(0, dt); read(); pose(Math.max(0, dt)); if (!(animOk() && wind > 0.05)) { off = null; return false; } }, { fps: 20 });
  }
  for (const ev of ['weather', 'time', 'site', 'scenery', 'ready']) app.on(ev, sync);
  document.addEventListener('visibilitychange', sync);
  sync();
  app.flag = {
    spot: FLAG_SPOT.slice(), group,
    // the garden item (land data `garden`, id 'flag'): the pole with its pad as a box in the model frame, and how far the cloth reaches from the pole (it turns with the wind)
    item: () => ({ id: 'flag', kind: 'flag', x: FLAG_SPOT[0], y: FLAG_SPOT[1], z: group.position.z, box: [FLAG_SPOT[0] - 0.32, FLAG_SPOT[1] - 0.32, group.position.z, FLAG_SPOT[0] + 0.32, FLAG_SPOT[1] + 0.32, group.position.z + 0.18 + POLE_H + 0.11].map(v => +v.toFixed(3)),
      params: { poleHeightM: POLE_H, flagWidthM: FW, flagHeightM: FH, reachM: +(FW + 0.06).toFixed(3), design: "a blue square with a white four-node graph mark: the page's own flag, not a real one" } }),
    // the model bearing (degrees clockwise from +Y) the flag streams towards, and the same as a unit vector (x, y)
    direction: () => { const v = [Math.cos(hoist.rotation.z), Math.sin(hoist.rotation.z)]; return { vector: v, bearingDeg: (Math.atan2(v[0], v[1]) * 180 / Math.PI + 360) % 360 }; },
    state: () => ({ wind, limp: 1 - U.uL.value, amplitude: U.uAmp.value, time: U.uT.value, animating: !!off, logo: info.logo, error: !!info.error, visible: group.visible }),
    texture: () => cv,
  };
  return app.flag;
}
