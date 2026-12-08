// The world around the house: deliberately stylised and cheap, so the realistic house sits in a low-fi landscape.
//
//   sky dome   one shader: gradient that follows the sun, warm horizon at sunrise and sunset, a sun disc with glow,
//              a moon, stars, drifting clouds from layered noise. Ordered (Bayer 8x8) dither on the colours, anchored to
//              screen pixels so it does not crawl when the camera moves.
//   ground     a large disc: grass patches in a few dithered tones, a stone path to the front door, a paved strip
//              along the walls, fading into the horizon haze (the scene fog).
//   nature     trees (two kinds), bushes, rocks, grass tufts, flowers and a fence: InstancedMesh, one or two materials,
//              placed from a fixed seed; the house, the way to the front door and the view from the doors stay clear.
//   animation  trees and tufts sway in the vertex shader, clouds drift, birds circle far away, fireflies at night.
//              No CPU work per object. The animation asks for frames at a capped rate (see LEVELS in scene.js).
//
// Budget: 11 draw calls (dome, ground, 2 trees, bushes, rocks, tufts, flowers, fence, birds, fireflies).
// Not pickable, not solid (the walker stays inside the plot, see walk.js), not in the thermal ray casts unless
// "trees shade the house" is on. Hidden in x-ray and isolate views.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { initFlag, FLAG_SPOT, flagSpotFromData } from './flag.js';
import { initLandView } from './land-view.js';   // the terrain, the kinds of land and the root space (only started when the land file is there)
import { initLandTrees, patchTreeMaterial } from './land-trees.js';   // growth and the foliage that follows the temperature
import { CS_UNI, CS_GLSL, initCloudShadows } from './cloud-shadows.js';   // the passing cloud shadows: the shared field, its GLSL and its start

const U = {
  uTime: { value: 0 }, uWind: { value: 0.4 }, uDither: { value: 0.55 }, uCell: { value: 1 }, uCloud: { value: 0 }, uNight: { value: 0 }, uSnow: { value: 0 }, uLsFade: { value: 0 }, uLean: { value: new THREE.Vector2() },
  uPath: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] }, uHouse: { value: new THREE.Vector4(0, 0, 12, 10) }, uPR: { value: 1 },
  uTree: { value: Array.from({ length: 12 }, () => new THREE.Vector4()) },
};
let shadowBoxes = [];
// the weather's hold on the scenery (weather-fx.js through setWeather); the defaults are the page without weather
const wx = { cover: null, grey: 0, sunVis: 1, windMul: 1, cloudMul: 1, cloudDir: [1, 0.31], wet: 0 };
const state = { on: true, dither: 0.55, wind: 0.4, animate: true, treesShade: false };
let group, nature, dome, groundMesh, fireflies, birds, built = false;
let animOff = null, onScreen = true, reduced = false, T = 0, lastT = 0, cloudT = 0, level = 'high';
const inst = {};                       // name -> InstancedMesh
let nearCounts = { treeA: 0, treeB: 0 }, totals = { treeA: 0, treeB: 0, bush: 0, rock: 0, tuft: 0, flower: 0, fence: 0 };
let shadeProxy = null;

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const t = cl((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// ---------- GLSL shared by everything here ----------
const GLSL_COMMON = `
uniform float uTime, uWind, uDither, uCell, uCloud, uNight, uSnow;
float bayer8(){
  ivec2 q = ivec2(mod(floor(gl_FragCoord.xy / max(uCell, 1.)), 8.));
  int x = q.x ^ q.y, y = q.y;
  int v = ((y & 1) << 5) | ((x & 1) << 4) | ((y & 2) << 2) | ((x & 2) << 1) | ((y & 4) >> 1) | ((x & 4) >> 2);
  return (float(v) + 0.5) / 64.;
}
// a few levels per channel with an ordered dither; uDither 0 leaves the colour alone
vec3 ditherQ(vec3 c){
  if (uDither < 0.004) return c;
  float L = mix(96., 6., pow(uDither, 0.65));
  return clamp(floor(c * (L - 1.) + bayer8()) / (L - 1.), 0., 1.);
}
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
float fbm(vec2 p){ float a = .5, s = 0.; for (int i = 0; i < 3; i++) { s += a * vn(p); p = p * 2.03 + vec2(17., 3.); a *= .5; } return s; }
`;

// ---------- the sky ----------
function skyMaterial() {
  return new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false, toneMapped: false,
    uniforms: { ...U, ...CS_UNI, uTop: { value: new THREE.Color('#3b7ad4') }, uHor: { value: new THREE.Color('#b8d7f2') }, uSunDir: { value: new THREE.Vector3(0, 0, 1) },
      uSunCol: { value: new THREE.Color('#fff2d8') }, uDay: { value: 1 }, uCover: { value: 0.46 }, uGrey: { value: 0 }, uSunVis: { value: 1 }, uCloudDir: { value: new THREE.Vector2(1, 0.31) },
      uMoonDir: { value: new THREE.Vector3(0, 0, -1) }, uMoonLit: { value: new THREE.Vector3(1, 0, 0) }, uMoonI: { value: new THREE.Vector2(1, 0) } },
    vertexShader: 'varying vec3 vD; void main(){ vD = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.); gl_Position = p.xyww; }',
    fragmentShader: `#include <common>
      varying vec3 vD; uniform vec3 uTop, uHor, uSunDir, uSunCol, uMoonDir, uMoonLit; uniform vec2 uMoonI; uniform float uDay, uCover, uGrey, uSunVis; uniform vec2 uCloudDir;
      ${GLSL_COMMON}
      ${CS_GLSL}
      float h31(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
      void main(){
        vec3 d = normalize(vD); float h = d.z;
        vec3 c = mix(uHor, uTop, pow(clamp(h, 0., 1.), .5));
        if (h < 0.) c = mix(uHor, uHor * .6, smoothstep(0., .3, -h));
        // the warm band along the horizon on the side of the sun, strongest when the sun is low
        vec2 sxy = normalize(uSunDir.xy + 1e-4);
        float az = max(dot(normalize(d.xy + 1e-4), sxy), 0.);
        float low = smoothstep(.5, 0., abs(uSunDir.z));
        float band = exp(-abs(h) * 5.) * pow(az, 3.) * low;
        c += uSunCol * vec3(1., .5, .28) * band * .6;
        // sun disc and glow
        float s = dot(d, uSunDir), above = step(-.02, h);
        c += uSunCol * (smoothstep(.9988, .9992, s) * 2.4 + pow(max(s, 0.), 40.) * .55 + pow(max(s, 0.), 6.) * .12 * (.4 + .6 * uDay)) * above * uSunVis;
        // the moon, where the ephemeris puts it: a disc lit as the sun lights it (uMoonLit is the way to the sun along the sky,
        // uMoonI the cosine and sine of the phase angle), a pale earthshine on the dark side at night, seen by day too
        float night = 1. - uDay;
        {
          float md = dot(d, uMoonDir);
          if (md > .99) {
            vec3 off = d - uMoonDir * md; float R = .0425;
            vec2 q = vec2(dot(off, uMoonLit), dot(off, cross(uMoonDir, uMoonLit))) / R;
            float rr = length(q);
            if (rr < 1.15) {
              float cov = 1. - smoothstep(.93, 1.02, rr) ;
              vec3 n = vec3(q, sqrt(max(1. - rr * rr, 0.)));
              float lit = smoothstep(-.03, .06, dot(n, vec3(uMoonI.y, 0., uMoonI.x)));
              float maria = .78 + .22 * smoothstep(.35, .65, vn(q * 2.2 + 3.1));
              vec3 mc = vec3(.93, .94, .98) * maria;
              float a = cov * (lit * (.82 + .18 * night) + (1. - lit) * .1 * night) * step(-.03, h);
              vec3 mcol = mc * (lit + .12 * (1. - lit)) * mix(.95, 1.1, night);
              c = mix(c, mcol, a) + vec3(.6, .7, 1.) * pow(max(md, 0.), 900.) * .05 * night * step(0., h);
            }
          }
        }
        if (night > .02 && h > -.02) {
          vec3 q = d * 80.; vec3 id = floor(q); vec3 f = fract(q) - .5; float r = h31(id);
          float star = step(.982, r) * smoothstep(.26, .02, length(f)) * (.55 + .45 * sin(uTime * (1. + r * 4.) + r * 60.));
          c += vec3(.8, .85, 1.) * star * night * night * smoothstep(-.02, .22, h);
        }
        // clouds: layered noise on a plane overhead
        if (h > .0) {
          float cov, lit;
          if (uCSOn > .5) { vec2 cs = csSky(d, uSunDir); cov = cs.x * smoothstep(.0, .2, h); lit = cs.y; }   // the field that shades the ground (cloud-shadows.js)
          else {
          vec2 uv = d.xy / (h + .16) * .5 + uCloud * uCloudDir;
          float n = fbm(uv * 1.3), n2 = fbm(uv * 1.3 + sxy * .07);
          cov = smoothstep(1. - uCover - .16, 1. - uCover + .14, n) * smoothstep(.0, .2, h);
          lit = clamp(.55 + (n - n2) * 5., 0., 1.); }
          float lum = .06 + .94 * uDay;
          vec3 cc = mix(vec3(.58, .63, .74), vec3(1., .98, .94), lit) * lum + uSunCol * vec3(1., .55, .35) * band * .5 * lit;
          cc = mix(cc, vec3(.52, .55, .6) * (.55 + .45 * lit) * lum, uGrey);
          c = mix(c, cc, cov * (.88 + .1 * uGrey));
        }
        gl_FragColor = vec4(c, 1.);
        #include <colorspace_fragment>
        gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);
      }`,
  });
}

// ---------- lit scenery materials: sway, ground patches, dither ----------
function litMaterial({ sway = 0, ground = false, side = THREE.FrontSide, flat = true, colors = true }) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: colors, flatShading: flat, roughness: 1, metalness: 0, side });
  m.onBeforeCompile = s => {
    for (const k of ['uTime', 'uWind', 'uDither', 'uCell', 'uNight', 'uSnow', 'uLean', 'uLsFade']) s.uniforms[k] = U[k];
    Object.assign(s.uniforms, CS_UNI);
    if (ground) { s.uniforms.uPath = U.uPath; s.uniforms.uHouse = U.uHouse; s.uniforms.uTree = U.uTree; }
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime, uWind; uniform vec2 uLean; varying vec3 vWp;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        ${sway ? `{ float hh = max(position.z, 0.);
          #ifdef USE_INSTANCING
            vec2 io = instanceMatrix[3].xy;
          #else
            vec2 io = vec2(0.);
          #endif
          float ph = io.x * .37 + io.y * .53;
          float sw = sin(uTime * 1.6 + ph) * .5 + sin(uTime * 2.7 + ph * 1.7) * .5;
          float amp = uWind * ${sway.toFixed(3)} * hh * hh;
          transformed.x += sw * amp; transformed.y += cos(uTime * 1.3 + ph) * amp * .6;
          transformed.xy += uLean * ${sway.toFixed(3)} * hh * hh; }` : ''}
        #ifdef USE_INSTANCING
          vWp = (modelMatrix * instanceMatrix * vec4(transformed, 1.)).xyz;
        #else
          vWp = (modelMatrix * vec4(transformed, 1.)).xyz;
        #endif`);
    // the shadow fades out towards the border of the shadow camera: no straight cut where a long shadow leaves the frustum
    s.fragmentShader = s.fragmentShader.replace('#include <lights_fragment_begin>', THREE.ShaderChunk.lights_fragment_begin.replace(/getShadow\(\s*directionalShadowMap\[ i \],[^;]*?vDirectionalShadowCoord\[ i \]\s*\)/, m => '( 1.0 - ( 1.0 - ' + m + ' ) * ( smoothstep( 0.0, 0.14, min( min( vDirectionalShadowCoord[ i ].x, 1.0 - vDirectionalShadowCoord[ i ].x ), min( vDirectionalShadowCoord[ i ].y, 1.0 - vDirectionalShadowCoord[ i ].y ) ) ) ) )' ));
    let fs = s.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWp;\n${CS_GLSL}\n${GLSL_COMMON}${ground ? 'uniform vec4 uPath[3]; uniform vec4 uHouse; uniform vec4 uTree[12]; uniform float uLsFade;' : ''}`)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n      if (uSnow > 0.001) { float up = smoothstep(.45, .85, inverseTransformDirection(normal, viewMatrix).z); diffuseColor.rgb = mix(diffuseColor.rgb, vec3(.9, .92, .96), uSnow * up); }')
      .replace('#include <tonemapping_fragment>', 'gl_FragColor.rgb *= csM(vWp);\n#include <tonemapping_fragment>')   // the cloud shadows, relative to the house (cloud-shadows.js)
      .replace('#include <dithering_fragment>', 'gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);');
    if (ground) fs = fs.replace('#include <color_fragment>', `
      { vec2 p = vWp.xy;
        float dc = length(p - cameraPosition.xy);
        if (uLsFade > 0.) { float fa = 1. - uLsFade * smoothstep(100., 250., dc); if (fa < 1. && bayer8() > fa) discard; }   // the far landscape (landscape.js) takes over: a dithered fade
        float t = fbm(p * .045) * .62 + fbm(p * .33 + 7.) * .26 + vn(p * 1.7) * .12;
        t = mix(t, .5, smoothstep(50., 180., dc) * .75);
        float sc = clamp(t * 1.15 - .08, 0., .999) * 3.;
        float lo = floor(sc), f = sc - lo;
        float pick = mix(f, step(bayer8(), f), uDither);
        float k = lo + pick;
        vec3 c0 = vec3(.10, .21, .06), c1 = vec3(.17, .32, .09), c2 = vec3(.27, .43, .12), c3 = vec3(.42, .50, .17);
        vec3 g = k < 1. ? mix(c0, c1, k) : k < 2. ? mix(c1, c2, k - 1.) : mix(c2, c3, k - 2.);
        // dry earth patches
        float dry = smoothstep(.66, .8, vn(p * .09 + 31.) * .6 + vn(p * .3 + 5.) * .4);
        g = mix(g, vec3(.34, .27, .15), dry * .55);
        // the path to the front door: three segments, a stone colour with lighter joints
        float pd = 1e3;
        for (int i = 0; i < 3; i++) {
          vec4 sg = uPath[i]; if (sg.z == sg.x && sg.w == sg.y) continue;
          vec2 a = sg.xy, b = sg.zw, ab = b - a;
          float tt = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-4), 0., 1.);
          pd = min(pd, length(p - a - ab * tt));
        }
        float onPath = smoothstep(.95, .75, pd + .06 * (vn(p * 3.) - .5));
        float stones = step(.12, vn(p * 5.5)) * .12;
        g = mix(g, vec3(.52, .48, .42) * (.88 + stones) , onPath);
        // a little occlusion: the ground is darker along the walls and under the crowns of the tall trees
        vec2 hh2 = uHouse.zw * .5, q = abs(p - (uHouse.xy + hh2)) - hh2;
        float hdist = length(max(q, 0.)) + min(max(q.x, q.y), 0.);
        float ao = hdist < 0. ? mix(.62, .85, smoothstep(0., 2., -hdist)) : mix(.62, 1., smoothstep(0., 2.6, hdist));
        for (int i = 0; i < 12; i++) { vec4 tr = uTree[i]; if (tr.z > 0.) ao *= mix(.8, 1., smoothstep(tr.z * .15, tr.z, length(p - tr.xy))); }
        diffuseColor.rgb *= g * ao;
      }`);
    s.fragmentShader = fs;
  };
  m.customProgramCacheKey = () => 'scenery-' + (sway ? 'sway' + sway : 'still') + (ground ? '-ground' : '') + (side === THREE.DoubleSide ? '-ds' : '');
  return m;
}

// ---------- geometry ----------
function paint(g, hex, jit = 0, r) {
  const n = g.attributes.position.count, a = new Float32Array(n * 3), c = new THREE.Color(hex);
  for (let i = 0; i < n; i++) { const k = 1 + (jit ? (r() - .5) * jit : 0); a[i * 3] = c.r * k; a[i * 3 + 1] = c.g * k; a[i * 3 + 2] = c.b * k; }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3)); return g;
}
function plain(g) { g = g.index ? g.toNonIndexed() : g; g.deleteAttribute('uv'); return g; }
function blob(r, detail, x, y, z, sx, sy, sz, hex, rand) {
  let g = new THREE.IcosahedronGeometry(r, detail); g = plain(g);
  const P = g.attributes.position, v = new THREE.Vector3(), memo = new Map();
  for (let i = 0; i < P.count; i++) {   // the same corner moves the same way in every triangle
    v.fromBufferAttribute(P, i); const k = v.x.toFixed(3) + v.y.toFixed(3) + v.z.toFixed(3);
    let j = memo.get(k); if (j === undefined) { j = 0.86 + rand() * 0.28; memo.set(k, j); }
    P.setXYZ(i, v.x * j * sx, v.y * j * sy, v.z * j * sz + z); P.setX(i, P.getX(i) + x); P.setY(i, P.getY(i) + y);
  }
  g.computeVertexNormals(); return paint(g, hex, 0.12, rand);
}
function cyl(r0, r1, h, seg, z, hex, rand) { const g = plain(new THREE.CylinderGeometry(r1, r0, h, seg, 1)); g.rotateX(Math.PI / 2); g.translate(0, 0, z + h / 2); return paint(g, hex, 0.1, rand); }
function cone(r, h, seg, z, hex, rand) { const g = plain(new THREE.ConeGeometry(r, h, seg, 1)); g.rotateX(Math.PI / 2); g.translate(0, 0, z + h / 2); return paint(g, hex, 0.12, rand); }
function box(x, y, z, w, d, h, hex, rand) { const g = plain(new THREE.BoxGeometry(w, d, h)); g.translate(x, y, z + h / 2); return paint(g, hex, 0.08, rand); }

function buildGeometries(R) {
  const treeA = mergeGeometries([cyl(0.16, 0.1, 1.9, 6, 0, '#6b4a2e', R),
    blob(1.35, 1, 0, 0, 2.7, 1, 1, 0.9, '#4f9140', R), blob(1.0, 1, 0.55, 0.2, 3.5, 1, 1, 0.9, '#5ea348', R), blob(0.95, 1, -0.5, -0.25, 3.2, 1, 1, 0.9, '#448638', R)]);
  const treeB = mergeGeometries([cyl(0.14, 0.09, 1.1, 6, 0, '#5d4029', R), cone(1.45, 2.0, 8, 0.9, '#2f6b3c', R), cone(1.15, 1.8, 8, 2.2, '#397a45', R), cone(0.8, 1.6, 8, 3.5, '#438a4f', R)]);
  const bush = mergeGeometries([blob(0.6, 1, 0, 0, 0.42, 1.2, 1, 0.85, '#4b8a3a', R), blob(0.42, 1, 0.5, 0.1, 0.34, 1, 1, 0.8, '#5a9a44', R), blob(0.4, 1, -0.45, -0.1, 0.32, 1, 1, 0.8, '#3f7a33', R)]);
  const rock = mergeGeometries([blob(0.5, 0, 0, 0, 0.18, 1.3, 1, 0.65, '#8b8a85', R), blob(0.28, 0, 0.45, 0.2, 0.1, 1.2, 1, 0.7, '#77766f', R)]);
  // a tuft: five thin blades, each a tilted triangle
  const tuft = (() => {
    const pos = [], col = [], c0 = new THREE.Color('#2f5f1c'), c1 = new THREE.Color('#9bc255');
    for (let b = 0; b < 5; b++) {
      const a = b / 5 * Math.PI * 2 + R() * 0.6, tilt = 0.18 + R() * 0.22, h = 0.28 + R() * 0.22, w = 0.028;
      const dx = Math.cos(a), dy = Math.sin(a), px = -dy, py = dx, ox = dx * 0.05, oy = dy * 0.05;
      pos.push(ox - px * w, oy - py * w, 0, ox + px * w, oy + py * w, 0, ox + dx * tilt * h, oy + dy * tilt * h, h);
      col.push(c0.r, c0.g, c0.b, c0.r, c0.g, c0.b, c1.r, c1.g, c1.b);
    }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3)); g.computeVertexNormals(); return g;
  })();
  const flower = (() => {
    const stem = cyl(0.01, 0.01, 0.22, 4, 0, '#3f7a2a', R), head = blob(0.045, 0, 0, 0, 0.25, 1, 1, 0.6, '#ffffff', R);
    return mergeGeometries([stem, head]);
  })();
  // one fence section, 1.8 m: two posts and two rails
  const fence = mergeGeometries([box(-0.88, 0, 0, 0.08, 0.08, 0.95, '#8a6a46', R), box(0.88, 0, 0, 0.08, 0.08, 0.95, '#8a6a46', R), box(0, 0, 0.28, 1.8, 0.04, 0.07, '#9a7a52', R), box(0, 0, 0.66, 1.8, 0.04, 0.07, '#9a7a52', R)]);
  return { treeA, treeB, bush, rock, tuft, flower, fence };
}

// ---------- where things go ----------
function layout(R) {
  const hb = app.houseBox, plot = app.plot || { x0: hb.min.x - 14, x1: hb.max.x + 14, y0: hb.min.y - 12, y1: hb.max.y + 12 };
  const cx = (hb.min.x + hb.max.x) / 2, cy = (hb.min.y + hb.max.y) / 2;
  // exterior doors: where the walk comes in, and the views from them
  const doors = [];
  const ops = app.systems && Array.isArray(app.systems.openings) ? app.systems.openings.filter(o => o.kind === 'door' && o.exterior) : [];
  const fronts = ops.length ? ops.map(o => ({ x: o.hinge[0], y: o.hinge[1], label: o.label })) : app.graph.nodes.filter(n => n.c === 'IfcDoor' && /Haus/i.test(n.l)).map(n => { const b = new THREE.Box3().setFromObject(app.meshByGuid.get(n.n)).getCenter(new THREE.Vector3()); return { x: b.x, y: b.y, label: n.l }; });
  for (const f of fronts) {
    const dx = f.x - cx, dy = f.y - cy; let ox = 0, oy = 0;
    if (Math.abs(dx) / (hb.max.x - hb.min.x) > Math.abs(dy) / (hb.max.y - hb.min.y)) ox = Math.sign(dx) || 1; else oy = Math.sign(dy) || 1;
    doors.push({ x: f.x, y: f.y, ox, oy, front: /Haus/i.test(f.label || '') });
  }
  if (!doors.length) doors.push({ x: hb.min.x, y: cy, ox: -1, oy: 0, front: true });
  const front = doors.find(d => d.front) || doors[0];
  // the path: from the door out, a gentle bend, to the plot edge
  const edgeX = front.ox < 0 ? plot.x0 : front.ox > 0 ? plot.x1 : front.x, edgeY = front.oy < 0 ? plot.y0 : front.oy > 0 ? plot.y1 : front.y;
  const p0 = new THREE.Vector2(front.x + front.ox * 0.3, front.y + front.oy * 0.3), p1 = new THREE.Vector2(front.x + front.ox * 7, front.y + front.oy * 7), p2 = new THREE.Vector2(edgeX, edgeY);
  p1.x += front.oy * 1.8; p1.y += front.ox * -1.8; p2.x += front.oy * 3; p2.y += front.ox * -3;
  U.uPath.value[0].set(p0.x, p0.y, p1.x, p1.y); U.uPath.value[1].set(p1.x, p1.y, p2.x, p2.y); U.uPath.value[2].set(0, 0, 0, 0);
  U.uHouse.value.set(hb.min.x, hb.min.y, hb.max.x - hb.min.x, hb.max.y - hb.min.y);
  const segs = [[p0, p1], [p1, p2]];
  const dseg = (p, a, b) => { const ab = b.clone().sub(a), t = cl(p.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1); return p.distanceTo(a.clone().addScaledVector(ab, t)); };
  const houseDist = (x, y) => { const qx = Math.max(hb.min.x - x, 0, x - hb.max.x), qy = Math.max(hb.min.y - y, 0, y - hb.max.y); return Math.hypot(qx, qy); };
  const v = new THREE.Vector2();
  // the outdoor connections of the systems file (poles, the meter pit, overhead lines, buried runs): nothing is planted on them or in their way
  const svcPts = [], svcSegs = [], cones = [];
  const inCone = (x, y, extra) => cones.some(c => { const ax = (x - c.x) * c.dx + (y - c.y) * c.dy, lat = Math.abs((x - c.x) * c.dy - (y - c.y) * c.dx); return ax > -1 && ax < c.len && lat < ax * c.tan + 0.6 + extra * 0.5; });
  { const sv = app.systems && app.systems.services, kc = sv && sv.keepClear;
    svcPts.push([FLAG_SPOT[0], FLAG_SPOT[1], 2.2]);   // the flagpole (flag.js)
    if (kc && kc.sightCone) { const c = kc.sightCone, d = Math.hypot(c.direction[0], c.direction[1]) || 1; cones.push({ x: c.origin[0], y: c.origin[1], dx: c.direction[0] / d, dy: c.direction[1] / d, tan: Math.tan((c.halfAngleDeg || 6) * Math.PI / 180), len: c.lengthM || 40 }); }   // the dish looks along this cone (data: services.keepClear.sightCone)
    if (kc) for (const [id, p] of Object.entries(kc.points || {})) svcPts.push([p[0], p[1], (kc.treeFreeRadiusM && kc.treeFreeRadiusM[id]) || 2]);
    if (sv) for (const r of app.systems.runs || []) { const lay = r.props && r.props.laying; if (!['overhead', 'buried', 'surface'].includes(lay)) continue; for (let i = 0; i + 1 < r.path.length; i++) { const a = r.path[i], b = r.path[i + 1]; if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 0.1) svcSegs.push([a[0], a[1], b[0], b[1], lay]); } } }
  const segDist = (x, y, s) => { const dx = s[2] - s[0], dy = s[3] - s[1], t = cl(((x - s[0]) * dx + (y - s[1]) * dy) / (dx * dx + dy * dy), 0, 1); return Math.hypot(x - (s[0] + dx * t), y - (s[1] + dy * t)); };
  const KEEP = { tree: [1, 2.2, 1.4], bush: [0.6, 0.8, 0.5], rock: [0.5, 1.0, 0.8], flower: [0.4, 0.5, 0.3], tuft: [0.3, 0.3, 0.2] };   // [factor of the data's radius at a pole or pit, from an overhead line, from a buried run] in metres
  // the swimming pool (pool.js, data `pool`): nothing is planted in the sunken terrace of the pool, the plant house and the heat pump, and no tree, bush or rock in the tree-free zone of the data
  const poolBox = (() => { const P = app.systems && app.systems.pool; if (!P) return null; const z = P.treeFreeZone && (P.treeFreeZone.rectClippedToPlot || P.treeFreeZone.rect), c = P.footprint; const r = a => [Math.min(...a.map(q => q[0])), Math.min(...a.map(q => q[1])), Math.max(...a.map(q => q[0])), Math.max(...a.map(q => q[1]))];
    const parts = [c.surround, c.plantHouse].filter(Boolean).map(r); if (c.heatPump) { const [ce, sz] = c.heatPump; parts.push([ce[0] - sz[0] / 2, ce[1] - 0.5, ce[0] + sz[0] / 2, ce[1] + 0.5]); }
    return { free: z ? r(z) : null, parts: parts.map(b => [b[0] - 1, b[1] - 1, b[2] + 1, b[3] + 1]) }; })();
  const inPool = (x, y, kind) => !!poolBox && (poolBox.parts.some(b => x > b[0] && x < b[2] && y > b[1] && y < b[3]) || (kind !== 'tuft' && kind !== 'flower' && poolBox.free && x > poolBox.free[0] && x < poolBox.free[2] && y > poolBox.free[1] && y < poolBox.free[3]));
  const blocked = (x, y, kind, extra = 0) => { const k = KEEP[kind] || KEEP.rock;
    return inPool(x, y, kind) || inCone(x, y, extra + (kind === 'tree' ? 1.2 : 0.2)) || svcPts.some(p => Math.hypot(p[0] - x, p[1] - y) < p[2] * k[0] + extra) || svcSegs.some(s => segDist(x, y, s) < (s[4] === 'buried' ? k[2] : k[1]) + extra * 0.6); };
  const nearPath = (x, y, w) => { v.set(x, y); return segs.some(s => dseg(v, s[0], s[1]) < w); };
  const inCorridor = (x, y, w, len) => doors.some(d => { const ax = (x - d.x) * d.ox + (y - d.y) * d.oy, lat = Math.abs((x - d.x) * d.oy - (y - d.y) * d.ox); return ax > -1 && ax < len && lat < w; });
  // the view south from the living side: a wide sector in front of the south face
  const inView = (x, y) => y < hb.min.y && y > hb.min.y - 13 && Math.abs(x - cx) < (hb.max.x - hb.min.x) / 2 + (hb.min.y - y) * 0.45;
  // the tall garden trees: a ring of big trees 5 to 12 m from the walls, none in front of the doors, on the path, in the
  // view to the south or between the house and the default camera (which looks from the east-south-east side)
  const dv = app.DEFAULT_VIEW_DIR || new THREE.Vector3(0.85, -0.95, 0.5), camDir = new THREE.Vector2(dv.x, dv.y).normalize();
  const inCam = (x, y) => { const dx = x - cx, dy = y - cy, d = Math.hypot(dx, dy); return d > 0.1 && (dx * camDir.x + dy * camDir.y) / d > 0.6; };
  // nothing tall in the line of the first view: a widening strip from the house toward where the camera starts
  const camLine = (x, y) => { const dx = x - cx, dy = y - cy, ax = dx * camDir.x + dy * camDir.y, lat = Math.abs(dx * camDir.y - dy * camDir.x); return ax > 0 && ax < 48 && lat < 5.5 + ax * 0.3; };
  const garden = [];
  const nearGarden = (x, y, rad) => garden.some(g => Math.hypot(g.x - x, g.y - y) < rad);
  const free = (x, y, kind) => {
    if (blocked(x, y, kind)) return false;
    const hd = houseDist(x, y);
    if (kind === 'tree') return hd > 5 && !nearPath(x, y, 3) && !inCorridor(x, y, 3.2, 14) && !inView(x, y) && !nearGarden(x, y, 5.5) && !camLine(x, y);
    if (kind === 'bush') return hd > 2 && !nearPath(x, y, 1.8) && !inCorridor(x, y, 2, 8) && !(inView(x, y) && hd < 6) && !nearGarden(x, y, 1.4);
    if (kind === 'flower') return hd > 1.5 && hd < 5 && !nearPath(x, y, 1.4) && !inCorridor(x, y, 1.6, 8) && !nearGarden(x, y, 1.2);
    if (kind === 'tuft') return hd > 1.5 && !nearPath(x, y, 1.1);
    return hd > 1.5 && !nearPath(x, y, 1.6) && !nearGarden(x, y, 1.6);
  };
  const within = (m = 0) => [plot.x0 + m + R() * (plot.x1 - plot.x0 - 2 * m), plot.y0 + m + R() * (plot.y1 - plot.y0 - 2 * m)];
  const pick = (n, kind, margin, minDist, out, tries = 40) => {
    for (let i = 0; i < n; i++) for (let k = 0; k < tries; k++) {
      const [x, y] = within(margin);
      if (!free(x, y, kind)) continue;
      if (minDist && out.some(o => Math.hypot(o[0] - x, o[1] - y) < minDist)) continue;
      out.push([x, y]); break;
    }
    return out;
  };
  const L = { plot, hb, doors, front, garden, nearTrees: [], bushes: [], rocks: [], flowers: [], tufts: [], fence: [], far: [] };
  L.path = [[p0.x, p0.y], [p1.x, p1.y], [p2.x, p2.y]];   // the stone path: the door, the bend, the gap in the fence (the gate); walk.js starts first person just inside it
  // ---- the trees on the sun side: chosen by what they shade ----
  // Candidates (tall, broad crowns, conifer and broadleaf) are scored by ray casting from points along the walls toward the sun
  // (21 Jun, 21 Mar, 21 Dec at 9 to 18 h, from the sun API of the site): a tree that stands between a lit wall and the sun at many
  // of those hours wins. Greedy, so each next tree shades what the others do not. Trees may not hide more than 40 % of the house
  // from the default camera and keep off the doors' corridors and the path.
  const crown = (x, y, s, A) => ({ x, y, z: (A ? 2.9 : 3.0) * s, ax: (A ? 1.7 : 1.2) * s, az: (A ? 1.65 : 2.1) * s });
  const hitsCrown = (c, p, d) => {   // ray p + t d (t > 0) against the crown ellipsoid
    const ox = (p.x - c.x) / c.ax, oy = (p.y - c.y) / c.ax, oz = (p.z - c.z) / c.az, dx = d.x / c.ax, dy = d.y / c.ax, dz = d.z / c.az;
    const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k;
    if (disc <= 0) return false; const sq = Math.sqrt(disc); return (-b + sq) / a > 0;
  };
  const sunDirs = [];
  try { if (app.sun) for (const d of ['2026-06-21', '2026-03-21', '2026-12-21']) for (const h of [9, 10.5, 12, 13.5, 15, 16.5, 18]) { const q = app.sun.position({ date: d, time: h }); if (q.elevation > 4) sunDirs.push(q.direction.clone()); } } catch { /* no sun: only the scattered trees */ }
  const wallPts = [];
  for (const z of [1.4, 4.2]) for (let t = 0; t <= 1.0001; t += 1 / 9) {
    const x = hb.min.x + (hb.max.x - hb.min.x) * t, y = hb.min.y + (hb.max.y - hb.min.y) * t;
    wallPts.push({ x, y: hb.min.y - 0.15, z, nx: 0, ny: -1 }, { x, y: hb.max.y + 0.15, z, nx: 0, ny: 1 }, { x: hb.min.x - 0.15, y, z, nx: -1, ny: 0 }, { x: hb.max.x + 0.15, y, z, nx: 1, ny: 0 });
  }
  const pairs = [], pw = [];   // [wall point, sun direction] that are lit at all; the faces the default camera sees (south and east side of the model) count four times
  for (const w of wallPts) for (const d of sunDirs) if (w.nx * d.x + w.ny * d.y > 0.15) { pairs.push([w, d]); pw.push(w.ny < 0 || w.nx > 0 ? 4 : 1); }
  // where the default camera is (scene.js frameAll: 45 degrees, 1.55 times the fitted distance, from the east-south-east side)
  const hs = hb.getSize(new THREE.Vector3()), camDist = Math.max(hs.x, hs.y, hs.z) / 2 / Math.tan(22.5 * Math.PI / 180) * 1.55;
  const cam = new THREE.Vector3(cx, cy, (hb.min.z + hb.max.z) / 2).addScaledVector((app.DEFAULT_VIEW_DIR || new THREE.Vector3(0.85, -0.95, 0.5)).clone().normalize(), camDist);
  const hpts = []; for (const fx of [0.1, 0.5, 0.9]) for (const fy of [0.1, 0.5, 0.9]) for (const fz of [0.15, 0.5, 0.9]) hpts.push({ x: hb.min.x + (hb.max.x - hb.min.x) * fx, y: hb.min.y + (hb.max.y - hb.min.y) * fy, z: hb.min.z + (hb.max.z - hb.min.z) * fz });
  // the house points a crown hides from the camera; null when the crown is close to the camera or in the middle of the picture
  const hidden = c => {
    if (Math.hypot(c.x - cam.x, c.y - cam.y) < 14) return null;
    const o = new Set();
    hpts.forEach((h, i) => {
      const dx = h.x - cam.x, dy = h.y - cam.y, dz = h.z - cam.z, l = Math.hypot(dx, dy, dz), d = { x: dx / l, y: dy / l, z: dz / l };
      const ax = c.ax * 1.12, az = c.az * 1.05;   // a margin: a crown beside the house still crowds the picture
      const ox = (cam.x - c.x) / ax, oy = (cam.y - c.y) / ax, oz = (cam.z - c.z) / az, ex = d.x / ax, ey = d.y / ax, ez = d.z / az;
      const a = ex * ex + ey * ey + ez * ez, b = ox * ex + oy * ey + oz * ez, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k;
      if (disc > 0 && (-b - Math.sqrt(disc)) / a < l) o.add(i);
    });
    return o;
  };
  const covered = new Set(), hiddenAll = new Set(), picked = [];
  if (pairs.length) for (let n = 0; n < 7; n++) {
    let best = null;
    for (let k = 0; k < 400; k++) {
      const [x, y] = within(2.5), A = (k + n) % 2 === 0, s = A ? 2.0 + R() * 1.0 : 2.2 + R() * 0.9, r = (A ? 1.7 : 1.45) * s, hd = houseDist(x, y);
      if (hd < r * 0.8 + 1 || hd > 11 || camLine(x, y) || blocked(x, y, 'tree', r * 0.6) || nearPath(x, y, 2.2 + r * 0.6) || inCorridor(x, y, 2.4 + r * 0.6, 14)) continue;
      if (picked.some(g => Math.hypot(g.x - x, g.y - y) < (g.r + r) * 0.8)) continue;
      const c = crown(x, y, s, A), hid = hidden(c); if (!hid || [...new Set([...hiddenAll, ...hid])].length > hpts.length * 0.35) continue;
      let gain = 0; for (let i = 0; i < pairs.length; i++) if (!covered.has(i) && hitsCrown(c, pairs[i][0], pairs[i][1])) gain += pw[i];
      if (!best || gain > best.gain) best = { x, y, s, A, r, gain, c, hid };
    }
    if (!best || best.gain < 16) break;
    for (let i = 0; i < pairs.length; i++) if (hitsCrown(best.c, pairs[i][0], pairs[i][1])) covered.add(i);
    best.hid.forEach(i => hiddenAll.add(i)); picked.push(best);
    garden.push({ x: best.x, y: best.y, s: best.s, k: best.A ? 'A' : 'B', r: best.r, h: (best.A ? 4.6 : 5.2) * best.s, sunSide: true });
  }
  const dbg = {};   // per face and sun sample: lit points / shaded points (diagnostic)
  pairs.forEach(([w, d], i) => { const f = w.ny < 0 ? 'S' : w.ny > 0 ? 'N' : w.nx < 0 ? 'W' : 'E', k = f + ':' + sunDirs.indexOf(d); const e = dbg[k] || (dbg[k] = [0, 0]); e[0]++; if (covered.has(i)) e[1]++; });
  L.sunShade = { pairs: pairs.length, covered: covered.size, trees: picked.length, hiddenOfHouse: hiddenAll.size / hpts.length, dbg };
  // the scattered garden trees, on the other sides
  for (let i = garden.length; i < 12; i++) {
    for (let k = 0; k < 120; k++) {
      const [x, y] = within(2.5), A = R() < 0.6, s = A ? 1.7 + Math.pow(R(), 0.8) * 1.3 : 1.8 + Math.pow(R(), 0.8) * 1.0;
      const r = (A ? 1.7 : 1.45) * s, hd = houseDist(x, y);
      if (hd < r + 1 || hd > 12.5 || blocked(x, y, 'tree', r * 0.6) || inCam(x, y) || camLine(x, y) || inView(x, y) || nearPath(x, y, 2.5 + r * 0.7) || inCorridor(x, y, 2.6 + r * 0.7, 14)) continue;
      if (garden.some(g => Math.hypot(g.x - x, g.y - y) < (g.r + r) * 0.75)) continue;
      const hid = hidden(crown(x, y, s, A)); if (!hid || [...new Set([...hiddenAll, ...hid])].length > hpts.length * 0.35) continue;
      hid.forEach(q => hiddenAll.add(q));
      garden.push({ x, y, s, k: A ? 'A' : 'B', r, h: (A ? 4.6 : 5.2) * s }); break;
    }
  }
  const nt = garden.map(g => [g.x, g.y]);
  pick(16, 'tree', 2, 5.5, nt);
  pick(34, 'bush', 1.5, 2.2, L.bushes);
  pick(14, 'rock', 1.5, 3, L.rocks);
  // flowers in small clusters near the house
  for (let c = 0; c < 9; c++) { const [x, y] = within(0); if (!free(x, y, 'flower')) { c--; if (R() < 0.02) break; continue; } for (let k = 0; k < 7; k++) { const fx = x + (R() - .5) * 1.6, fy = y + (R() - .5) * 1.6; if (free(fx, fy, 'flower')) L.flowers.push([fx, fy]); } }
  pick(900, 'tuft', 0.6, 0, L.tufts, 3);
  // a forest ring outside the plot
  const rMin = Math.hypot(plot.x1 - plot.x0, plot.y1 - plot.y0) / 2 + 4;
  for (let i = 0; i < 130; i++) { const a = R() * Math.PI * 2, r = rMin + Math.pow(R(), 1.4) * 70; L.far.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r * 0.9]); }
  // the fence around the plot, with a gap where the path leaves
  const seg = 1.8, side = (x0, y0, x1, y1) => { const len = Math.hypot(x1 - x0, y1 - y0), n = Math.round(len / seg), ang = Math.atan2(y1 - y0, x1 - x0); for (let i = 0; i < n; i++) { const t = (i + 0.5) / n, x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t; if (v.set(x, y).distanceTo(p2) < 2.6 || svcSegs.some(s => s[4] === 'buried' && segDist(x, y, s) < 0.9)) continue; L.fence.push([x, y, ang, len / n / seg]); } };
  side(plot.x0, plot.y0, plot.x1, plot.y0); side(plot.x1, plot.y0, plot.x1, plot.y1); side(plot.x1, plot.y1, plot.x0, plot.y1); side(plot.x0, plot.y1, plot.x0, plot.y0);
  return L;
}

// The land data's garden section (2026-12-04, land.js garden()) is the source of the rocks, the fence sections, the shrubs outside the plot and the flower and tuft patches: each list is the
// data's items in the order of the page's own layout, an item that is not in the data is not drawn. Without the section the page's own lists stand.
function gardenLists(L) {
  const GD = app.land && app.land.garden ? app.land.garden() : null; if (!GD) return;
  const ord = kind => GD.of(kind).sort((a, b) => a.order - b.order);
  const tag = (x, y, s, rot) => { const e = [x, y]; if (s != null) e.dScale = s; if (rot != null) e.dRot = rot; return e; };
  L.rocks = ord('rock').map(i => tag(i.x, i.y, i.scale, i.rotation));
  L.fence = ord('fence-section').map(i => [i.x, i.y, i.angle, i.stretch]);
  const plants = new Set((app.land.plants ? app.land.plants() : []).map(p => p.id));
  const pos = Object.fromEntries((app.land.plants ? app.land.plants() : []).map(p => [p.id, p]));
  L.bushes = (GD.bushOrder || []).filter(id => GD.ids.has(id) || plants.has(id)).map(id => { const g = GD.byId[id], p = pos[id]; return g ? tag(g.x, g.y, g.scale, g.rotation) : tag(p.x, p.y, null, null); });
  const stems = kind => [].concat(...ord(kind).map(i => i.stems || [])).sort((a, b) => a[4] - b[4]).map(q => tag(q[0], q[1], q[2], q[3]));   // q[4]: the place in the page's own list, so every instance keeps its random colour
  L.tufts = stems('tuft-patch');
  L.flowers = stems('flower-patch');
  L.garden_ = true;
}

// ---------- building ----------
function build() {
  flagSpotFromData();
  const R = rng(20261128), L = layout(R); app.scenery_layout = L;
  gardenLists(L);   // the data's rocks, fence, shrubs outside the plot and patches replace the lists of the page's own layout (the random numbers are still drawn as before)
  const G = buildGeometries(R);
  const m1 = litMaterial({ sway: 0.02 }), m2 = litMaterial({ sway: 0.9, side: THREE.DoubleSide, flat: false });
  const land = app.land && app.land.h ? app.land : null, hz = land ? (x, y) => land.h(x, y) : () => 0;   // with the land layer everything stands on the terrain
  const mT = land ? litMaterial({ sway: 0.02 }) : m1;   // the plants have a material of their own: their crowns thin out and change colour (land-trees.js)
  if (land) patchTreeMaterial(mT);
  group = new THREE.Group(); group.name = 'scenery'; nature = new THREE.Group(); nature.name = 'nature';
  const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), S = new THREE.Vector3(), P = new THREE.Vector3(), Z = new THREE.Vector3(0, 0, 1), col = new THREE.Color();
  const make = (name, geo, mat, list, { scale = [0.8, 1.3], tilt = 0, palette = null, z = 0, stretch = null, cast = false, receive = false, onItem = null } = {}) => {
    const n = list.length, im = new THREE.InstancedMesh(geo, mat, Math.max(1, n));
    for (let i = 0; i < n; i++) {
      const e = list[i], rs = scale[0] + R() * (scale[1] - scale[0]), s0 = e[4] != null ? e[4] : rs, s = e.dScale != null ? e.dScale : s0;   // dScale, dRot: the garden data's size and turn of this instance
      if (onItem) onItem(e, s, i);
      const rot0 = e[2] != null ? e[2] : R() * Math.PI * 2;
      Q.setFromAxisAngle(Z, e.dRot != null ? e.dRot : rot0); S.set(s * (stretch ? e[3] : 1), s, s); P.set(e[0], e[1], z + hz(e[0], e[1]));
      M.compose(P, Q, S); im.setMatrixAt(i, M);
      if (palette) col.set(palette[Math.floor(R() * palette.length)]); else col.setScalar(0.85 + R() * 0.3);
      im.setColorAt(i, col);
    }
    im.count = n; im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.frustumCulled = false; im.castShadow = cast; im.receiveShadow = receive; im.name = name; im.raycast = () => {};
    nature.add(im); inst[name] = im; totals[name] = n; return im;
  };
  // trees: kind A and B, the near ones first (the thermal model can ray cast just those); the tall garden trees come first of all
  const gA = L.garden.filter(g => g.k === 'A').map(g => [g.x, g.y, null, null, g.s]), gB = L.garden.filter(g => g.k === 'B').map(g => [g.x, g.y, null, null, g.s]);
  const nearA = [...gA, ...L.nearTrees.filter((_, i) => i % 5 < 3)], nearB = [...gB, ...L.nearTrees.filter((_, i) => i % 5 >= 3)];
  const farA = L.far.filter((_, i) => i % 2 === 0), farB = L.far.filter((_, i) => i % 2 === 1);
  nearCounts = { treeA: nearA.length, treeB: nearB.length };
  // the boxes the shadow camera has to cover: the trees within about 12 m of the walls (scene.js fits the shadow frustum to them)
  shadowBoxes = [];
  const hbx = L.hb, dist = (x, y) => Math.hypot(Math.max(hbx.min.x - x, 0, x - hbx.max.x), Math.max(hbx.min.y - y, 0, y - hbx.max.y));
  const treeBox = (A, nNear) => (e, s, i) => { if (i >= nNear || dist(e[0], e[1]) > 12.5) return; const r = (A ? 1.7 : 1.45) * s, h = (A ? 4.6 : 5.2) * s; shadowBoxes.push(new THREE.Box3(new THREE.Vector3(e[0] - r, e[1] - r, 0), new THREE.Vector3(e[0] + r, e[1] + r, h))); };
  make('treeA', G.treeA, mT, [...nearA, ...farA], { scale: [0.85, 1.35], cast: true, receive: true, onItem: treeBox(true, nearA.length) });
  make('treeB', G.treeB, mT, [...nearB, ...farB], { scale: [0.85, 1.4], cast: true, receive: true, onItem: treeBox(false, nearB.length) });
  make('bush', G.bush, mT, L.bushes, { scale: [0.8, 1.5], cast: true, receive: true });
  make('rock', G.rock, m1, L.rocks, { scale: [0.7, 1.6], cast: true, receive: true });
  make('tuft', G.tuft, m2, L.tufts, { scale: [0.8, 1.7], receive: true });
  make('flower', G.flower, m2, L.flowers, { scale: [0.9, 1.4], palette: ['#f4d03f', '#ffffff', '#e85d9a', '#9b6fe0', '#ff8a3d'] });
  make('fence', G.fence, m1, L.fence, { scale: [1, 1], stretch: true, cast: true, receive: true });
  // the trees under which the ground is a little darker (cheap occlusion that also works with the shadows off)
  L.garden.slice(0, 12).forEach((g, i) => U.uTree.value[i].set(g.x, g.y, g.r * 0.9, 1));
  // birds: every instance flies a circle, in the vertex shader
  const birdGeo = new THREE.BufferGeometry();
  birdGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0.5, 0, -0.14, -0.1, 0, 0.14, -0.1, 0, -1.2, -0.25, 0, -0.14, 0.15, 0, -0.1, -0.1, 0, 1.2, -0.25, 0, 0.14, 0.15, 0, 0.1, -0.1, 0], 3));
  const nb = 7, ab = new Float32Array(nb * 4), ah = new Float32Array(nb * 2);
  for (let i = 0; i < nb; i++) { ab.set([L.plot.x0 / 2 + L.plot.x1 / 2 + (R() - .5) * 60, L.plot.y0 / 2 + L.plot.y1 / 2 + (R() - .5) * 60, 55 + R() * 70, R() * 6.28], i * 4); ah.set([28 + R() * 22, (R() < .5 ? -1 : 1) * (0.05 + R() * 0.05)], i * 2); }
  const bg = new THREE.InstancedBufferGeometry(); bg.index = null; bg.setAttribute('position', birdGeo.attributes.position); bg.setAttribute('aB', new THREE.InstancedBufferAttribute(ab, 4)); bg.setAttribute('aH', new THREE.InstancedBufferAttribute(ah, 2)); bg.instanceCount = nb;
  birds = new THREE.Mesh(bg, new THREE.ShaderMaterial({
    uniforms: { uTime: U.uTime, uNight: U.uNight }, transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
    vertexShader: `attribute vec4 aB; attribute vec2 aH; uniform float uTime; void main(){
      float ang = uTime * aH.y + aB.w; vec3 c = vec3(aB.x + cos(ang) * aB.z, aB.y + sin(ang) * aB.z, aH.x + sin(ang * 3.) * 3.);
      vec3 fwd = vec3(-sin(ang), cos(ang), 0.) * sign(aH.y), rad = vec3(cos(ang), sin(ang), 0.);
      float flap = sin(uTime * 7. + aB.w * 3.) * abs(position.x) * .55;
      vec3 p = c + rad * position.x * 1.6 + fwd * position.y * 1.6 + vec3(0., 0., position.z + flap * 1.6);
      gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.); }`,
    fragmentShader: 'uniform float uNight; void main(){ gl_FragColor = vec4(vec3(.07, .08, .1), .85 * (1. - uNight)); }',
  }));
  birds.frustumCulled = false; birds.name = 'birds'; birds.raycast = () => {}; nature.add(birds);
  // fireflies at night
  const nf = 80, fp = new Float32Array(nf * 3), fs = new Float32Array(nf);
  for (let i = 0; i < nf; i++) { const a = R() * 6.28, r = 3 + R() * 16; { const fx = (L.hb.min.x + L.hb.max.x) / 2 + Math.cos(a) * r, fy = (L.hb.min.y + L.hb.max.y) / 2 + Math.sin(a) * r; fp.set([fx, fy, hz(fx, fy) + 0.4 + R() * 2.4], i * 3); } fs[i] = R() * 6.28; }
  const fg = new THREE.BufferGeometry(); fg.setAttribute('position', new THREE.BufferAttribute(fp, 3)); fg.setAttribute('aS', new THREE.BufferAttribute(fs, 1));
  fireflies = new THREE.Points(fg, new THREE.ShaderMaterial({
    uniforms: { uTime: U.uTime, uNight: U.uNight, uPR: U.uPR }, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    vertexShader: `attribute float aS; uniform float uTime, uPR, uNight; varying float vA; void main(){
      vec3 p = position + vec3(sin(uTime * .6 + aS * 3.), cos(uTime * .5 + aS * 5.), sin(uTime * .8 + aS) * .5) * 1.4;
      vA = uNight * (.55 + .45 * sin(uTime * 2.2 + aS * 9.));
      vec4 mv = modelViewMatrix * vec4(p, 1.); gl_Position = projectionMatrix * mv; gl_PointSize = (4. + 3. * vA) * uPR; }`,
    fragmentShader: 'varying float vA; void main(){ float d = length(gl_PointCoord - .5); float a = smoothstep(.5, .0, d) * vA; gl_FragColor = vec4(vec3(.85, 1., .4) * a, a); }',
  }));
  fireflies.frustumCulled = false; fireflies.name = 'fireflies'; fireflies.raycast = () => {}; nature.add(fireflies);

  // sky and ground
  dome = new THREE.Mesh(new THREE.SphereGeometry(1400, 32, 16), skyMaterial()); dome.renderOrder = -9; dome.frustumCulled = false; dome.name = 'skyDome'; dome.raycast = () => {};
  groundMesh = new THREE.Mesh(new THREE.CircleGeometry(900, 48), litMaterial({ ground: true, colors: false, flat: false }));
  groundMesh.position.z = -0.03; groundMesh.receiveShadow = true; groundMesh.name = 'sceneryGround'; groundMesh.raycast = () => {};
  if (app.terrainHole) app.terrainHole.patch(groundMesh.material, 'sceneryGround');   // the stairwell of the outside cellar stair is cut out of the ground (terrain-hole.js)
  group.add(dome, groundMesh, nature); app.scene.add(group);
  built = true;
}

// ---------- state ----------
const levelFps = () => app.qualityLevels()[level].fps;       // 0: still, 60: every frame, else a cap
function animating() { return state.on && state.animate && state.wind > 0 && levelFps() > 0 && !reduced && onScreen && !document.hidden; }
function syncAnim() {
  const want = animating();
  if (want && !animOff) { const f = levelFps(); animOff = app.addTicker(() => true, f >= 60 ? {} : { fps: f }); }
  else if (!want && animOff) { animOff(); animOff = null; }
}
function applyLevel() {
  const was = levelFps() === 0;
  level = app.getQuality();
  if (was !== (levelFps() === 0)) queueMicrotask(() => app.emit('scenery', get()));   // the moving things outside (flag, vane, station, flows) stop at a still level and start again above it
  const L = app.qualityLevels()[level], d = L.density;
  for (const [k, im] of Object.entries(inst)) {
    const n = totals[k] || 0;
    im.count = k === 'fence' ? n : k === 'treeA' || k === 'treeB' ? Math.max(Math.min(n, nearCounts[k]), Math.round(n * d)) : Math.round(n * d);
  }
  if (birds) birds.visible = level !== 'low';
  U.uPR.value = app.renderer.getPixelRatio();
  U.uCell.value = Math.max(1, Math.floor(app.renderer.getPixelRatio()));
  syncAnim(); app.requestRender();
}
function onSun(e) {
  if (!built) return;
  const u = dome.material.uniforms;
  u.uTop.value.copy(e.sky.top); u.uHor.value.copy(e.sky.hor); u.uSunDir.value.copy(e.dir); u.uSunCol.value.copy(e.color);
  u.uDay.value = smooth(-6, 4, e.elevation);
  u.uCover.value = wx.cover ?? 0.46; u.uGrey.value = wx.grey; u.uSunVis.value = wx.sunVis; u.uCloudDir.value.set(wx.cloudDir[0], wx.cloudDir[1]);
  U.uNight.value = smooth(2, -8, e.elevation);
  if (fireflies) fireflies.visible = state.on && U.uNight.value > 0.02 && !nature.userData.hidden;
  const gc = groundMesh.material; gc.color.setScalar((0.2 + 0.8 * smooth(-12, 14, e.elevation)) * (1 - 0.3 * wx.wet)); gc.roughness = 1 - 0.4 * wx.wet;
}
// The plants stay in every display mode (x-ray, isolate, thermal view, colour modes): only the house changes there.
function onMoon(m) {
  if (!built) return;
  const u = dome.material.uniforms;
  u.uMoonDir.value.copy(m.dir); u.uMoonLit.value.copy(m.litDir); u.uMoonI.value.set(Math.cos(m.phaseAngle * Math.PI / 180), Math.sin(m.phaseAngle * Math.PI / 180));
}
function setNatureHidden() {
  nature.userData.hidden = false; nature.visible = state.on;
  if (fireflies) fireflies.visible = state.on && U.uNight.value > 0.02;
  app.requestRender();
}
function apply() {
  if (!built) return;
  // the plain lawn plate under the house of the GLB is covered by the scenery ground
  app.meshByGuid.forEach((o, g) => { if (!app.nodeByGuid.has(g) && o.userData.els) o.userData.els.forEach(e => { if (e) e.set.setHidden(e, state.on); }); });
  group.visible = state.on; app.sky.visible = !state.on; app.ground.visible = !state.on;
  if (app.refitShadow) app.refitShadow();   // the shadow frustum covers the trees only while the scenery is on
  U.uDither.value = state.dither; U.uWind.value = state.wind * wx.windMul;
  setNatureHidden(); syncAnim(); app.requestRender();
}

// The weather's look (weather-fx.js): { cover (0..1 or null = the page's own), grey, sunVis, windMul, cloudMul, cloudDir [x, y], lean [x, y], wet, snow (0..1) }; null puts the defaults back.
function setWeather(o) {
  const n = Object.assign({ cover: null, grey: 0, sunVis: 1, windMul: 1, cloudMul: 1, cloudDir: [1, 0.31], lean: [0, 0], wet: 0, snow: 0 }, o || {});
  Object.assign(wx, { cover: n.cover, grey: n.grey, sunVis: n.sunVis, windMul: n.windMul, cloudMul: n.cloudMul, cloudDir: n.cloudDir, wet: n.wet });
  U.uLean.value.set(n.lean[0], n.lean[1]); U.uSnow.value = n.snow;
  if (app.landscape && app.landscape.setWeather) app.landscape.setWeather({ grey: n.grey, wet: n.wet, snow: n.snow, windMul: n.windMul });
  if (built) { U.uWind.value = state.wind * wx.windMul; if (app.lastSun) onSun(app.lastSun); app.requestRender(); }
}
function get() { return { on: state.on, dither: state.dither, wind: state.wind, animate: state.animate, still: levelFps() === 0, treesShade: state.treesShade, animating: !!animOff, reducedMotion: reduced, drawCalls: state.on ? 11 : 0, fps: animOff ? (levelFps() >= 60 ? 'every frame' : levelFps()) : 0, trees: { near: nearCounts.treeA + nearCounts.treeB, total: (inst.treeA ? inst.treeA.count : 0) + (inst.treeB ? inst.treeB.count : 0) } }; }
function set(o = {}) {
  if (o.on != null) state.on = !!o.on;
  if (o.dither != null) state.dither = cl(+o.dither, 0, 1);
  if (o.wind != null) state.wind = cl(+o.wind, 0, 1);
  if (o.animate != null) state.animate = !!o.animate;
  if (o.treesShade != null && !!o.treesShade !== state.treesShade) { state.treesShade = !!o.treesShade; if (app.thermal) app.thermal.invalidate(); app.emit('scenery', { treesShade: state.treesShade }); }
  syncControls(); apply(); app.emit('scenery', get());
  return get();
}
// the instances the thermal model casts rays against: the trees near the house, only when asked
function shadeTargets() {
  if (!state.on || !state.treesShade || !built) return [];
  if (!shadeProxy) {
    shadeProxy = ['treeA', 'treeB'].map(k => { const src = inst[k], im = new THREE.InstancedMesh(src.geometry, new THREE.MeshBasicMaterial(), nearCounts[k]); im.instanceMatrix = src.instanceMatrix; im.count = nearCounts[k]; im.frustumCulled = false; im.updateMatrixWorld(); return im; });
  }
  return shadeProxy;
}

function syncControls() {
  const q = id => document.getElementById(id);
  if (q('scenCb')) q('scenCb').checked = state.on;
  if (q('scenDither')) q('scenDither').value = Math.round(state.dither * 100);
  if (q('scenWind')) q('scenWind').value = Math.round(state.wind * 100);
  if (q('scenShade')) q('scenShade').checked = state.treesShade;
}

// the instances of a mesh (treeA, treeB, bush, rock, tuft, flower, fence) as { x, y, z, s (xy), sz, rot (about z), stretch (fence) }: for the checks and for the capture of the layout into the land data
function instancesOf(name) {
  const im = inst[name]; if (!im) return null;
  const M = new THREE.Matrix4(), P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3(), E = new THREE.Euler(), out = [];
  if (!im.geometry.boundingBox) im.geometry.computeBoundingBox();
  const bb = new THREE.Box3(), r3 = v => Math.round(v * 1000) / 1000;   // box: the bounding box of the instance's mesh, in the model frame (the drawn extent; axis aligned)
  for (let i = 0; i < im.count; i++) {
    im.getMatrixAt(i, M); M.decompose(P, Q, S); E.setFromQuaternion(Q, 'ZYX'); bb.copy(im.geometry.boundingBox).applyMatrix4(M);
    out.push({ x: P.x, y: P.y, z: P.z, sx: S.x, s: S.y, sz: S.z, rot: E.z, box: [bb.min.x, bb.min.y, bb.min.z, bb.max.x, bb.max.y, bb.max.z].map(r3) });
  }
  return out;
}

export function initScenery() {
  if (built) return app.scenery;
  const mq = matchMedia('(prefers-reduced-motion: reduce)'); reduced = mq.matches;
  mq.addEventListener && mq.addEventListener('change', e => { reduced = e.matches; syncAnim(); app.requestRender(); });
  build();
  if (app.land && app.land.h) {   // the terrain in place of the flat ground, the plants on it (land.js; without the file nothing of this runs)
    const ctx = { group, nature, groundMesh, inst, layout: app.scenery_layout, shadowBoxes, litMaterial };
    try { initLandView(ctx); initLandTrees(ctx); } catch (e) { console.warn('[building] land', e && e.message, e); }
    app.emit('land', { what: 'ready' });   // the façade re-seats its path, the phenology is computed
    import('./tree-detail.js').then(m => m.initTreeDetail(ctx)).catch(e => console.warn('[building] tree detail', e && e.message));   // branches inside the crowns and the fallen leaves (tree-detail.js)
    import('./land-ui.js').then(m => m.initLandUi()).catch(e => console.warn('[building] land section', e && e.message));   // the Land section of the Display panel and the card of a plant
  }
  app.scenery = { instances: instancesOf, landscapeFade: v => { U.uLsFade.value = v; app.requestRender(); }, set, get, setWeather, gust: m => { U.uWind.value = state.wind * wx.windMul * m; }, shadeTargets, on: () => state.on, layout: () => app.scenery_layout, shadowBoxes: () => (state.on ? shadowBoxes : []) };
  app.on('sunlight', onSun); app.on('moon', onMoon);
  app.on('quality', applyLevel);
  addEventListener('resize', () => { U.uCell.value = Math.max(1, Math.floor(app.renderer.getPixelRatio())); U.uPR.value = app.renderer.getPixelRatio(); });
  document.addEventListener('visibilitychange', syncAnim);
  if (typeof IntersectionObserver !== 'undefined') new IntersectionObserver(es => { onScreen = es[es.length - 1].isIntersecting; syncAnim(); }).observe(app.renderer.domElement);
  // the clock of the animation: moves only while the animation runs, so a still scene stays still
  app.addBeforeRender(now => {
    const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
    if (animOff) { T += dt; cloudT += dt * (0.003 + 0.02 * state.wind) * wx.cloudMul; }
    U.uTime.value = T; U.uCloud.value = cloudT;
    dome.position.copy(app.camera.position);
  });
  // controls in the Look panel
  const q = id => document.getElementById(id);
  if (q('scenCb')) q('scenCb').onchange = e => set({ on: e.target.checked });
  if (q('scenDither')) q('scenDither').oninput = e => set({ dither: +e.target.value / 100 });
  if (q('scenWind')) q('scenWind').oninput = e => set({ wind: +e.target.value / 100 });
  if (q('scenShade')) q('scenShade').onchange = e => set({ treesShade: e.target.checked });
  applyLevel();
  if (app.lastSun) onSun(app.lastSun);
  if (app.lastMoon) onMoon(app.lastMoon);
  apply();
  try { initFlag(); } catch (e) { console.warn('[building] flag', e.message); }
  import('./weathervane.js').then(m => m.initWeathervane()).catch(e => console.warn('[building] weathervane', e && e.message));
  try { initCloudShadows(); } catch (e) { console.warn('[building] cloud shadows', e && e.message); }
  // compile every program now (the fireflies too), so a night or a toggle never adds one
  const fv = fireflies.visible, bv = birds.visible; fireflies.visible = birds.visible = true; nature.visible = group.visible = true;
  app.renderer.compile(app.scene, app.camera);
  fireflies.visible = fv; birds.visible = bv; apply();
  import('./landscape.js').then(m => m.initLandscape(group)).catch(e => console.warn('[building] landscape', e && e.message));   // the far landscape: its own module, its own hooks
  return app.scenery;
}
