// The far landscape behind the scenery: a low resolution, painted diorama of the Upper Rhine plain (layout and numbers in landscape-data.js).
//
//   fields     one huge flat plane, one shader: a patchwork of fields in a few muted colours, parcel borders, ploughed furrows, the town and
//              village ground, the Rhine and a stream (analytic curves: a flat water material that mirrors the sky and glints with the sun, a ripple
//              that moves only while the scenery animates). The ground is sampled on a coarse grid that doubles with the distance, so every
//              layer has the same visible texel (stair steps on the edges) and the dither of the scenery applies on top.
//   solids     ONE merged mesh with everything solid: ridges (aerial perspective, winter caps), blocks of conifer and broadleaf woods with a jagged top,
//              tree lines along the river, the town and the villages (pitched roofs, a church, offices, a chimney, a water tower, lit windows at night),
//              farms, hedges, roads, the railway, the bridge, power pylons, the transmitter mast. Three detail tiers in one index range:
//              low = ridges; medium = + woods, town, villages, river tree lines, roads, railway, bridge; high = + farms, hedges, pylons, mast.
//   turbines   a row of wind turbines on the Kraichgau crest; the rotors turn in the vertex shader with the weather's wind, only while animating.
//   lights     the street lamps of the town and the villages, the lamps of the bridge and the red beacon of the mast: points that switch on with
//              the sun's elevation (event 'sunlight'), no Light objects.
//
// Depth: every vertex shader here puts its own logarithmic depth (8 m to 200 km) into gl_Position.z, so the landscape ignores the camera's far plane
// (the ridges are 8 to 42 km away), sorts itself, and one clearDepth after the last landscape object (onAfterRender) leaves the depth buffer empty for the
// rest of the scene. The landscape is drawn first (renderOrder -8 to -5, after the sky dome), the scenery ground fades out under it between 100 and 250 m
// by a dithered discard (scenery.js, uLsFade) and everything else is drawn over it. All layers are in world space (parallax when flying up); the
// ridges are so far that they hardly move. The fog is the landscape's own: the scene's near and far distances for the first 600 m, then
// exp(-d / visibility) with a visibility that shrinks with the weather's fog distance, so a fog preset hides the ridges and the clear sky brings them back.
// The colour of the haze is the sky's colour in the direction of the point (the same gradient and warm band as the sky dome): a fully hazed ridge
// vanishes into the sky.
//
// Budget: 4 draw calls (fields, solids, turbines, lights), about 11,000 triangles at the highest detail. No shadows cast or received, not pickable.
// Not in the orthographic panes and the minimap (they draw no scenery); the blurred backdrop of the four-view layout draws it (it is a child of the
// scenery group).  API: app.landscape = { set({visible, detail}), get(), info(), labels(on), setWeather(o) }, event 'landscape'.
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import * as D from './landscape-data.js';
import { CS_UNI, CS_GLSL } from './cloud-shadows.js';
// the passing cloud shadows (cloud-shadows.js) on the fields and the solids: the light of the point against the unshaded sun the cached irradiance holds
const cs = fs => (fs.includes('gl_FragColor = vec4(col, 1.);') ? fs.replace('void main(', () => CS_GLSL + '\nvoid main(').replace('gl_FragColor = vec4(col, 1.);', 'col *= csA(vWp); gl_FragColor = vec4(col, 1.);') : fs);

const cl = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, x) => { const k = cl((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const polar = (b, r) => [Math.sin(rad(b)) * r, Math.cos(rad(b)) * r];
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
const hash1 = (i, s) => { let a = (Math.imul(i | 0, 374761393) + Math.imul(s | 0, 668265263)) >>> 0; a = Math.imul(a ^ (a >>> 13), 1274126177) >>> 0; return ((a ^ (a >>> 16)) >>> 0) / 4294967296; };
const noise1 = (x, s) => { const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f); return hash1(i, s) * (1 - u) + hash1(i + 1, s) * u; };
const noise2 = (x, y, s) => { const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), h = (a, b) => hash1(a + b * 7919, s); return (h(i, j) * (1 - ux) + h(i + 1, j) * ux) * (1 - uy) + (h(i, j + 1) * (1 - ux) + h(i + 1, j + 1) * ux) * uy; };
const lin = hex => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
const mixc = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const mulc = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const F = x => { const s = String(+(+x).toPrecision(9)); return /[.e]/.test(s) ? s : s + '.'; };

// ---------------------------------------------------------------- GLSL
const R_ = D.RIVER, S_ = D.STREAM;
const GL_COMMON = `
uniform float uDither, uCell, uNight, uSnow, uWet, uGrey, uWinter, uK, uFogNear, uFogFar, uCap, uVis, uT, uDetail, uRot, uPR;
uniform vec3 uSunDir, uSunI, uSunCol, uHemiS, uHemiG, uHemiDir, uAmbI, uHor, uTop;
float bayer8(){
  ivec2 q = ivec2(mod(floor(gl_FragCoord.xy / max(uCell, 1.)), 8.));
  int x = q.x ^ q.y, y = q.y;
  int v = ((y & 1) << 5) | ((x & 1) << 4) | ((y & 2) << 2) | ((x & 2) << 1) | ((y & 4) >> 1) | ((x & 4) >> 2);
  return (float(v) + 0.5) / 64.;
}
vec3 ditherQ(vec3 c){
  if (uDither < 0.004) return c;
  float L = mix(96., 6., pow(uDither, 0.65));
  return clamp(floor(c * (L - 1.) + bayer8()) / (L - 1.), 0., 1.);
}
float h21(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y); }
// the sky in a direction: the gradient and the warm band of the sky dome (scenery.js), so haze and sky are one colour
vec3 skyIn(vec3 v, float bw){
  float h = v.z;
  vec3 c = mix(uHor, uTop, pow(clamp(h, 0., 1.), .5));
  vec2 sxy = normalize(uSunDir.xy + 1e-4);
  float az = max(dot(normalize(v.xy + 1e-4), sxy), 0.);
  float low = smoothstep(.5, 0., abs(uSunDir.z));
  float band = exp(-abs(h) * 5.) * pow(az, 3.) * low;
  return c + uSunCol * vec3(1., .5, .28) * band * .6 * bw;
}
// how much of the sky's colour a point d metres away (z m high) has taken: the scene's fog for the near plain, then a haze
float fogAmt(float d, float z){
  float f0 = min(smoothstep(uFogNear, uFogFar, d), uCap);
  float f = 1. - (1. - f0) * exp(-d / uVis);
  f = 1. - (1. - f) * (1. - uGrey * .22 * smoothstep(400., 5000., d));
  f = 1. - (1. - f) * (1. - .28 * exp(-max(z, 0.) / 140.) * smoothstep(3000., 12000., d) * (1. - uGrey * .5));
  return clamp(f, 0., 1.);
}
vec3 irr(vec3 n){ return mix(uHemiG, uHemiS, .5 + .5 * dot(n, uHemiDir)) + uAmbI + uSunI * max(dot(n, uSunDir), 0.); }
`;
// depth of its own: 8 m ... 200 km on a log scale, whatever the camera's near and far are
const GL_CLIP = `
vec4 lsClip(vec3 wp){
  vec4 c = projectionMatrix * viewMatrix * vec4(wp, 1.);
  float d = length(wp - cameraPosition);
  c.z = c.w * (-1. + 1.96 * clamp(log2(max(d, 8.) / 8.) / 14.6, 0., 1.));
  return c;
}
`;
const VS_SOLID = `
${GL_CLIP}
attribute vec3 aCol; attribute float aK;
#ifdef SPIN
attribute vec3 aHub; attribute vec3 aAx; attribute vec3 aBase; uniform float uRot, uYaw;
#endif
varying vec3 vWp, vN, vC; varying float vK;
void main(){
  vec3 p = position, nn = normal;
  #ifdef SPIN
  if (dot(aAx, aAx) > .1) { vec3 r = p - aHub; float c = cos(uRot), s = sin(uRot);
    r = r * c + cross(aAx, r) * s + aAx * dot(aAx, r) * (1. - c); p = aHub + r;
    nn = nn * c + cross(aAx, nn) * s + aAx * dot(aAx, nn) * (1. - c); }
  { float yc = cos(uYaw), ys = sin(uYaw); vec3 q = p - aBase;   // the nacelle turns into the wind about the tower
    p = aBase + vec3(q.x * yc - q.y * ys, q.x * ys + q.y * yc, q.z); nn = vec3(nn.x * yc - nn.y * ys, nn.x * ys + nn.y * yc, nn.z); }
  #endif
  vec4 wp = modelMatrix * vec4(p, 1.);
  vWp = wp.xyz; vN = normalize(mat3(modelMatrix) * nn); vC = aCol; vK = aK;
  gl_Position = lsClip(wp.xyz);
}`;
const FS_SOLID = `
${GL_COMMON}
varying vec3 vWp, vN, vC; varying float vK;
void main(){
  vec3 n = normalize(vN); if (!gl_FrontFacing) n = -n;
  vec3 V0 = vWp - cameraPosition; float d = length(V0); vec3 V = V0 / d;
  vec3 alb = vC; float kd = vK;
  // canopy: blotches on a coarse grid (the same visible texel as the ground), averaged away with the distance
  if (kd > 2.5) alb *= 1. + (vn(floor(vWp.xy / 16.) + floor(vWp.z / 7.) * 7.3) - .5) * .7 * (1. - smoothstep(1500., 5000., d));
  else if (abs(kd - 2.) < .5) alb *= 1. + (vn(vWp.xy / 500. + vWp.z / 220.) - .5) * .5 * (1. - smoothstep(9000., 30000., d));
  if (abs(kd - 4.) < .5) alb = mix(alb, vec3(.24, .2, .15), uWinter * .7);
  float up = smoothstep(.3, .8, n.z);
  float sk = uSnow * up * (abs(kd - 3.) < .5 ? .5 : .95);
  if (abs(kd - 2.) < .5) sk = max(sk, uWinter * smoothstep(560., 800., vWp.z) * .9);
  alb = mix(alb, vec3(.88, .9, .95), clamp(sk, 0., 1.));
  vec3 col = alb * uK * irr(n);
  if (abs(kd - 1.) < .5 && uNight > .01 && abs(n.z) < .4) {
    vec2 wc = vec2((vWp.x * n.y - vWp.y * n.x) * .16, vWp.z * .32);
    vec2 cell = floor(wc);
    float lit = step(.78, h21(cell + 17.3)) * step(.25, fract(wc.x)) * step(.35, fract(wc.y)) * (1. - smoothstep(2500., 5500., d));
    col += vec3(1., .72, .36) * lit * uNight * 1.4;
  }
  gl_FragColor = vec4(col, 1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb = mix(gl_FragColor.rgb, linearToOutputTexel(vec4(skyIn(V, smoothstep(400., 4000., d)), 1.)).rgb, fogAmt(d, vWp.z));
  gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);
}`;
// the plane is drawn as a screen-filling quad: every pixel below the horizon intersects its view ray with z = 0 (no huge triangles to interpolate)
const VS_GROUND = `
varying vec3 vRay;
void main(){
  vec4 pv = inverse(projectionMatrix) * vec4(position.xy, 1., 1.);
  vRay = (inverse(viewMatrix) * vec4(pv.xyz / pv.w, 0.)).xyz;
  gl_Position = vec4(position.xy, .999, 1.);
}`;
const FS_GROUND = `
${GL_COMMON}
uniform vec4 uPl[6]; uniform mat4 uInvRoot;
varying vec3 vRay;
float riverDist(vec2 e){
  float n = e.y, a = n * ${F(R_.k1)} + ${F(R_.p1)}, b = n * ${F(R_.k2)} + ${F(R_.p2)};
  float xc = ${F(R_.e0)} + ${F(R_.a1)} * sin(a) + ${F(R_.a2)} * sin(b);
  float sl = ${F(R_.a1 * R_.k1)} * cos(a) + ${F(R_.a2 * R_.k2)} * cos(b);
  return abs(e.x - xc) / sqrt(1. + sl * sl);
}
float streamDist(vec2 e){
  float x = e.x, a = x * ${F(S_.k1)} + ${F(S_.p1)}, b = x * ${F(S_.k2)} + ${F(S_.p2)};
  float nc = ${F(S_.n0)} + ${F(S_.a1)} * sin(a) + ${F(S_.a2)} * sin(b);
  float sl = ${F(S_.a1 * S_.k1)} * cos(a) + ${F(S_.a2 * S_.k2)} * cos(b);
  return abs(e.y - nc) / sqrt(1. + sl * sl);
}
void main(){
  vec3 V = normalize(vRay);
  if (V.z > -1e-6) discard;
  float d = min(max(cameraPosition.z, .2) / -V.z, 3e5);
  vec3 vWp = cameraPosition + V * d;
  vec2 vE = (uInvRoot * vec4(vWp, 1.)).xy;
  // the ground is sampled on a grid that doubles with the distance: the texel stays about the same size on the screen
  float T = clamp(exp2(floor(log2(max(d, 60.) * .004))), 2., 128.);
  vec2 q = (floor(vE / T) + .5) * T;
  float contrast = smoothstep(140., 900., d);
  // ---- the patchwork of fields
  float ang = .42 + .35 * vn(q / 7000.), ca = cos(ang), sa = sin(ang);
  vec2 g = vec2(q.x * ca + q.y * sa, -q.x * sa + q.y * ca) / vec2(210., 140.);
  vec2 id = floor(g), f = g - id;
  float h1 = h21(id + 3.7), h2 = h21(id * 1.7 + 11.3), h3 = h21(id + 29.1);
  vec3 meadow = vec3(.215, .36, .10);
  vec3 pal = h1 < .28 ? vec3(.20, .35, .09) : h1 < .45 ? vec3(.11, .25, .065) : h1 < .60 ? vec3(.50, .43, .17) : h1 < .72 ? vec3(.30, .205, .115) : h1 < .80 ? vec3(.55, .48, .12) : h1 < .92 ? vec3(.31, .43, .13) : vec3(.43, .36, .20);
  pal *= .88 + .24 * h3;
  vec3 alb = mix(meadow, pal, contrast);
  if (T < 4.5 && uDetail > 1.5) {
    vec2 dir = h2 > .5 ? vec2(ca, sa) : vec2(-sa, ca);
    alb *= 1. - .06 * (.5 + .5 * sin(dot(q, dir) * .419)) * smoothstep(100., 300., d) * (1. - smoothstep(300., 1100., d));
  }
  if (uDetail > 1.5 && d < 3000. && h2 > .35) {
    vec2 fe = min(f, 1. - f) * vec2(210., 140.);
    alb = mix(alb, vec3(.07, .16, .05), (1. - smoothstep(T * .25, T * .8 + .5, min(fe.x, fe.y))) * .6 * (1. - smoothstep(1200., 3000., d)) * smoothstep(120., 260., d));
  }
  alb = mix(alb, vec3(.27, .36, .15), smoothstep(2500., 14000., d) * .8);
  alb = mix(alb, vec3(.31, .29, .21), uWinter * .35);
  // ---- the town and the villages: paved and built ground
  float urb = 0.;
  if (uDetail > .5) for (int i = 0; i < 6; i++) {
    vec4 p = uPl[i]; if (p.z <= 0.) continue;
    float rr = p.z * (.92 + .25 * vn(q * .02));
    urb = max(urb, 1. - smoothstep(rr * .75, rr * 1.05, length(q - p.xy)));
  }
  alb = mix(alb, vec3(.34, .325, .30) * (.85 + .3 * vn(q * .15)), urb * .75);
  // ---- the Rhine, its green banks, the stream
  float water = 0.;
  if (uDetail > .5) {
    float W = riverDist(q), half_ = ${F(R_.width / 2)};
    water = 1. - smoothstep(half_ - T * .5, half_ + T * .5, W);
    float bank = (1. - smoothstep(half_, half_ + 60., W)) * (1. - water);
    alb = mix(alb, vec3(.09, .19, .06), bank * .8);
  }
  if (uDetail > 1.5) {
    float sd = streamDist(q);
    water = max(water, (1. - smoothstep(${F(S_.width / 2)} - T * .5 + .5, ${F(S_.width / 2)} + T * .5 + .5, sd)) * (1. - smoothstep(1200., 2400., d)));
  }
  alb = mix(alb, vec3(.9, .92, .96), uSnow * (.88 + .12 * h3));
  vec3 col = alb * uK * irr(vec3(0., 0., 1.));
  col += vec3(1., .55, .22) * urb * uNight * .05;
  if (water > .5) {
    vec2 rp = q * .05 + vec2(0., -uT * .6);
    vec2 rip = vec2(vn(rp) - .5, vn(rp.yx * 1.3 + 7.) - .5) * .18;
    vec3 nr = normalize(vec3(rip, 1.));
    vec3 Vw = -V;
    float fr = .03 + .97 * pow(1. - clamp(dot(Vw, nr), 0., 1.), 5.);
    vec3 R = reflect(V, nr);
    vec3 sk = skyIn(vec3(R.xy, max(R.z, 0.)), 1.);
    vec3 wc = vec3(.04, .08, .09) * (.85 + .3 * vn(q * .02)) * uK * irr(vec3(0., 0., 1.));
    wc = mix(wc, sk, fr * (1. - .35 * uWet));
    float sp = max(dot(R, uSunDir), 0.);
    wc += uSunI * 3.14159 * (pow(sp, 160.) * 6. + pow(sp, 12.) * .12) * (1. - uGrey * .8);
    col = wc;
  }
  gl_FragColor = vec4(col, 1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb = mix(gl_FragColor.rgb, linearToOutputTexel(vec4(skyIn(V, smoothstep(400., 4000., d)), 1.)).rgb, fogAmt(d, 0.));
  gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);
}`;
const VS_POINTS = `
${GL_CLIP}
attribute float aC, aS; uniform float uPR; varying vec3 vWp; varying float vC;
void main(){ vec4 wp = modelMatrix * vec4(position, 1.); vWp = wp.xyz; vC = aC; gl_Position = lsClip(wp.xyz); gl_PointSize = uPR * (1.6 + aS); }`;
const FS_POINTS = `
${GL_COMMON}
varying vec3 vWp; varying float vC;
void main(){
  if (uNight < .03 || length(gl_PointCoord - .5) > .5) discard;
  vec3 V0 = vWp - cameraPosition; float d = length(V0);
  vec3 c = vC > .5 ? vec3(1., .12, .08) : vec3(1., .72, .36);
  gl_FragColor = vec4(c * 1.6, 1.);
  #include <colorspace_fragment>
  gl_FragColor.rgb = mix(gl_FragColor.rgb, linearToOutputTexel(vec4(skyIn(V0 / d, smoothstep(400., 4000., d)), 1.)).rgb, fogAmt(d, vWp.z));
  gl_FragColor.rgb = ditherQ(gl_FragColor.rgb);
}`;

// ---------------------------------------------------------------- geometry
function makeBuilder() {
  const T = [0, 1, 2].map(() => ({ p: [], n: [], c: [], k: [] }));
  let tier = 0;
  const B = {
    tier(v) { tier = v; },
    tri(a, b, c, ca, cb, cc, k = 0) {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz); if (l < 1e-9) return;
      nx /= l; ny /= l; nz /= l;
      const o = T[tier]; o.p.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); o.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      cb = cb || ca; cc = cc || ca; o.c.push(ca[0], ca[1], ca[2], cb[0], cb[1], cb[2], cc[0], cc[1], cc[2]); o.k.push(k, k, k);
    },
    quad(a, b, c, d, ca, cb, cc, cd, k) { B.tri(a, b, c, ca, cb, cc, k); B.tri(a, c, d, ca, cc, cd, k); },
    count: i => T[i].p.length / 9,
    finish() {
      const n = T.map(o => o.p.length / 3), tot = n[0] + n[1] + n[2], P = new Float32Array(tot * 3), N = new Float32Array(tot * 3), C = new Float32Array(tot * 3), K = new Float32Array(tot);
      let v = 0;
      for (const o of T) { P.set(o.p, v * 3); N.set(o.n, v * 3); C.set(o.c, v * 3); K.set(o.k, v); v += o.p.length / 3; }
      return { P, N, C, K, ends: [n[0], n[0] + n[1], tot] };
    },
  };
  return B;
}
const rot2 = (x, y, c, s) => [x * c - y * s, x * s + y * c];
// a house with a pitched roof (ridge along its x), walls darker at the foot
function gable(B, cx, cy, w, d, h, rh, ang, wall, roof, k = 1) {
  const c = Math.cos(ang), s = Math.sin(ang), hw = w / 2, hd = d / 2, P = (x, y, z) => { const q = rot2(x, y, c, s); return [cx + q[0], cy + q[1], z]; };
  const wd = mulc(wall, .7), cs = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  for (let i = 0; i < 4; i++) { const a = cs[i], b = cs[(i + 1) % 4]; B.quad(P(a[0], a[1], 0), P(b[0], b[1], 0), P(b[0], b[1], h), P(a[0], a[1], h), wd, wd, wall, wall, k); }
  B.quad(P(-hw, -hd, h), P(hw, -hd, h), P(hw, 0, h + rh), P(-hw, 0, h + rh), roof, roof, roof, roof, 0);
  B.quad(P(hw, hd, h), P(-hw, hd, h), P(-hw, 0, h + rh), P(hw, 0, h + rh), mulc(roof, .82), mulc(roof, .82), mulc(roof, .82), mulc(roof, .82), 0);
  B.tri(P(hw, -hd, h), P(hw, hd, h), P(hw, 0, h + rh), wall, wall, wall, k); B.tri(P(-hw, hd, h), P(-hw, -hd, h), P(-hw, 0, h + rh), wall, wall, wall, k);
}
function block(B, cx, cy, w, d, h, ang, wall, roof, k = 1, z0 = 0) {
  const c = Math.cos(ang), s = Math.sin(ang), hw = w / 2, hd = d / 2, P = (x, y, z) => { const q = rot2(x, y, c, s); return [cx + q[0], cy + q[1], z]; };
  const wd = z0 > 0 ? wall : mulc(wall, .7), cs = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  for (let i = 0; i < 4; i++) { const a = cs[i], b = cs[(i + 1) % 4]; B.quad(P(a[0], a[1], z0), P(b[0], b[1], z0), P(b[0], b[1], z0 + h), P(a[0], a[1], z0 + h), wd, wd, wall, wall, k); }
  B.quad(P(-hw, -hd, z0 + h), P(hw, -hd, z0 + h), P(hw, hd, z0 + h), P(-hw, hd, z0 + h), roof, roof, roof, roof, 0);
}
function pyramid(B, cx, cy, w, z0, h, ang, col) {
  const c = Math.cos(ang), s = Math.sin(ang), hw = w / 2, P = (x, y, z) => { const q = rot2(x, y, c, s); return [cx + q[0], cy + q[1], z]; }, ap = [cx, cy, z0 + h];
  const cs = [[-hw, -hw], [hw, -hw], [hw, hw], [-hw, hw]];
  for (let i = 0; i < 4; i++) { const a = cs[i], b = cs[(i + 1) % 4]; B.tri(P(a[0], a[1], z0), P(b[0], b[1], z0), ap, col, col, col, 0); }
}
function frustum(B, cx, cy, r0, r1, h, sides, cb, ct, k = 0, z0 = 0, cap = false) {
  for (let i = 0; i < sides; i++) {
    const a0 = i / sides * Math.PI * 2 + .3, a1 = (i + 1) / sides * Math.PI * 2 + .3;
    const p0 = [cx + Math.cos(a0) * r0, cy + Math.sin(a0) * r0, z0], p1 = [cx + Math.cos(a1) * r0, cy + Math.sin(a1) * r0, z0];
    const q0 = [cx + Math.cos(a0) * r1, cy + Math.sin(a0) * r1, z0 + h], q1 = [cx + Math.cos(a1) * r1, cy + Math.sin(a1) * r1, z0 + h];
    B.quad(p0, p1, q1, q0, cb, cb, ct, ct, k);
    if (cap) B.tri(q0, q1, [cx, cy, z0 + h], ct, ct, ct, 0);
  }
}
// a stand of trees: a ring of random radius, the top ring a little smaller with a jagged height
function wood(B, cx, cy, rx, ry, h, sides, cb, ct, k, R, jag = .5) {
  // a low extruded block: near-vertical sides, a rim and an inner ring of mounds of different heights, a jagged top; conifers darker with a serrated rim
  const conifer = k === 3, ph = R() * 6.28, out = [], rim = [], inn = [];
  for (let i = 0; i < sides; i++) {
    const a = ph + i / sides * Math.PI * 2, j = .8 + .4 * R(), ex = Math.cos(a) * rx * j, ey = Math.sin(a) * ry * j;
    out.push([cx + ex, cy + ey, 0]);
    rim.push([cx + ex * .93, cy + ey * .93, h * (conifer ? (i % 2 ? .68 : 1.2) * (.92 + .16 * R()) : .85 + .3 * R())]);
    inn.push([cx + ex * .5, cy + ey * .5, h * (conifer ? (i % 2 ? .85 : 1.3) : .95 + .4 * R())]);
  }
  const mid = [cx, cy, h * (conifer ? 1.05 : 1.15)], v = c => mulc(c, .8 + R() * .4), ctt = v(ct);
  const cr = rim.map(() => v(ct)), ci = inn.map(() => v(ct));
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    B.quad(out[i], out[j], rim[j], rim[i], cb, cb, cr[j], cr[i], k);
    B.quad(rim[i], rim[j], inn[j], inn[i], cr[i], cr[j], ci[j], ci[i], k);
    B.tri(inn[i], inn[j], mid, ci[i], ci[j], ctt, k);
  }
}
// a belt of trees along a path (the tree lines of the river banks, the hedges)
function belt(B, pts, width, h, jag, cb, ct, k, R) {
  const nodes = pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, nx = -dy / l, ny = dx / l;
    const th = h * (1 + jag * (R() - .5));
    return { l: [p[0] + nx * width / 2, p[1] + ny * width / 2, 0], r: [p[0] - nx * width / 2, p[1] - ny * width / 2, 0], tl: [p[0] + nx * width * .3, p[1] + ny * width * .3, th], tr: [p[0] - nx * width * .3, p[1] - ny * width * .3, th * (.9 + .2 * R())] };
  });
  for (let i = 0; i + 1 < nodes.length; i++) {
    const a = nodes[i], b = nodes[i + 1];
    B.quad(a.l, b.l, b.tl, a.tl, cb, cb, ct, ct, k); B.quad(b.r, a.r, a.tr, b.tr, cb, cb, ct, ct, k); B.quad(a.tl, b.tl, b.tr, a.tr, ct, ct, ct, ct, k);
  }
}
function ribbon(B, pts, width, z, col, k = 0) {
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, nx = -dy / l * width / 2, ny = dx / l * width / 2;
    B.quad([a[0] + nx, a[1] + ny, z], [b[0] + nx, b[1] + ny, z], [b[0] - nx, b[1] - ny, z], [a[0] - nx, a[1] - ny, z], col, col, col, col, k);
  }
}
const segDist = (e, n, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], k = cl(((e - a[0]) * dx + (n - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1); return Math.hypot(e - a[0] - dx * k, n - a[1] - dy * k); };
const polyDist = (e, n, pts) => { let m = 1e9; for (let i = 0; i + 1 < pts.length; i++) m = Math.min(m, segDist(e, n, pts[i], pts[i + 1])); return m; };
const riverDist = (e, n) => Math.abs(e - D.riverE(n)) / Math.hypot(1, D.riverSlope(n));
const streamDist = (e, n) => Math.abs(n - D.streamN(e)) / Math.hypot(1, D.streamSlope(e));

function buildRidge(B, Rg) {
  B.tier(Rg.tier || 0);
  const span = Rg.b1 - Rg.b0, cols = Math.max(8, Math.ceil(span / 1.15)), S = Rg.r * 0.13, prof = [];
  const col = lin(Rg.col), foot = lin(Rg.foot);
  for (let i = 0; i <= cols; i++) {
    const u = i / cols, b = Rg.b0 + span * u, env = Math.pow(Math.sin(Math.PI * u), 0.6);
    let h = Rg.h * Rg.ex * env * (0.55 + 0.55 * noise1(b * 0.33, Rg.seed) + 0.25 * noise1(b * 1.6, Rg.seed + 5)) * (0.92 + 0.16 * noise1(b * 5, Rg.seed + 3));
    if (Rg.bump) h *= 1 + Rg.bump.k * Math.exp(-(((b - Rg.bump.b) / Rg.bump.w) ** 2));
    const r = Rg.r * (1 + 0.1 * (noise1(b * 0.4, Rg.seed + 9) - 0.5)), rj = noise1(b * 2.1, Rg.seed + 13) - 0.5;
    prof.push({ b, r, h, c: [...polar(b, r), h], m: [...polar(b, r - S * 0.45 * (1 + 0.3 * rj)), h * (0.55 + 0.2 * noise1(b * 0.9, Rg.seed + 2))], f: [...polar(b, r - S * (1 + 0.25 * rj)), -4] });
  }
  const cc = mulc(col, 0.88), cm = col;
  for (let i = 0; i < cols; i++) {
    const a = prof[i], b = prof[i + 1];
    B.quad(a.f, b.f, b.m, a.m, foot, foot, cm, cm, 2);
    B.quad(a.m, b.m, b.c, a.c, cm, cm, cc, cc, 2);
  }
  return prof;
}
const crestMax = prof => prof.reduce((m, p) => (p.h > m.h ? p : m), prof[0]);
const crestAt = (prof, b) => { let best = prof[0]; for (const p of prof) if (Math.abs(p.b - b) < Math.abs(best.b - b)) best = p; return best; };

// everything else; returns { geo, places, urban, lights, turbines }
function buildAll() {
  const B = makeBuilder(), R = rng(20261130), places = {}, lights = [];
  const prof = {};
  for (const Rg of D.RIDGES) prof[Rg.id] = buildRidge(B, Rg);
  // ---- the road network, as polylines
  const roadPts = D.ROADS.map(r => r.pts), railPts = D.RAIL.pts;
  const nearRoad = (e, n, m) => roadPts.some(p => polyDist(e, n, p) < m) || polyDist(e, n, railPts) < m;
  const setOf = (e, n) => D.SETTLEMENTS.reduce((m, s) => Math.min(m, Math.hypot(e - s.e, n - s.n) - s.r), 1e9);
  const freeAt = (e, n, rad) => Math.hypot(e, n) > 200 + rad && riverDist(e, n) > R_.width / 2 + 110 + rad && streamDist(e, n) > rad + 18 && !nearRoad(e, n, rad + 16) && setOf(e, n) > rad + 70;
  // ---- woods (tier 1): blocks near the house plain, bigger and darker towards the Black Forest side
  B.tier(1);
  const se = (e, n) => { const l = Math.hypot(e, n) || 1; return cl((e * 0.6 - n * 0.8) / l, -1, 1) * 0.5 + 0.5; };
  const cand = [];
  for (let gx = -3000; gx < 3000; gx += 205) for (let gy = -3000; gy < 3000; gy += 205) {
    const e = gx + R() * 170, n = gy + R() * 170, d = Math.hypot(e, n);
    if (d < 380 || d > 3100) continue;
    const s = se(e, n), score = noise2(e / 650, n / 650, 41) * 0.8 + s * 0.35 + R() * 0.25 - d / 14000;
    if (score > 0.62 && freeAt(e, n, 100)) cand.push({ e, n, score, s });
  }
  cand.sort((a, b) => b.score - a.score);
  let nWood = 0;
  for (const c of cand.slice(0, 80)) {
    const conifer = noise2(c.e / 900, c.n / 900, 5) + c.s * 0.5 > 0.78, rx = 45 + R() * 55, ry = 40 + R() * 50, h = conifer ? 15 + R() * 6 : 11 + R() * 4;
    const pal = conifer ? D.COL.conifer : D.COL.broad;
    wood(B, c.e, c.n, rx, ry, h, 7, lin(pal[0]), mixc(lin(pal[1]), lin(pal[0]), R() * 0.4), conifer ? 3 : 4, R, conifer ? 0.55 : 0.4); nWood++;
    if (R() < 0.15) wood(B, c.e + (R() - 0.5) * 120, c.n + (R() - 0.5) * 120, rx * 0.6, ry * 0.6, h * 0.9, 5, lin(pal[0]), lin(pal[1]), conifer ? 3 : 4, R, 0.5);
  }
  // further out: a few big dark stands that make the plain deeper
  for (let i = 0; i < 24; i++) {
    const a = R() * Math.PI * 2, r = 3300 + R() * 4200, e = Math.sin(a) * r, n = Math.cos(a) * r;
    if (riverDist(e, n) < R_.width / 2 + 200 || setOf(e, n) < 400) continue;
    const s = se(e, n), conifer = noise2(e / 1500, n / 1500, 5) + s * 0.5 > 0.7, pal = conifer ? D.COL.conifer : D.COL.broad, h = 22 + R() * 8;
    wood(B, e, n, 150 + R() * 180, 120 + R() * 130, h, 7, lin(pal[0]), lin(pal[1]), conifer ? 3 : 4, R, 0.6); nWood++;
  }
  places.woods = nWood;
  // ---- the Rhine's tree lines (tier 1)
  for (const side of [-1, 1]) {
    const pts = []; for (let n = -9000; n <= 9000; n += 260) pts.push([D.riverE(n) + side * (R_.width / 2 + 38) + (R() - 0.5) * 20, n]);
    belt(B, pts, 56, 17, 0.95, lin(D.COL.broad[0]), lin(D.COL.broad[1]), 4, R);
  }
  // ---- roads and the railway (tier 1)
  for (const r of D.ROADS) ribbon(B, r.pts, r.width, 0.25, lin(D.COL.road));
  ribbon(B, railPts, D.RAIL.width + 6, 0.2, lin(D.COL.ballast)); ribbon(B, railPts, D.RAIL.width * 0.4, 0.4, lin(D.COL.rail));
  // ---- the bridge over the Rhine on the first road (tier 1)
  const bn = -1010, be = D.riverE(bn), half = R_.width / 2 + 70, bridgeAng = Math.PI / 2;
  block(B, be, bn, half * 2, 13, 5, 0, lin('#77746e'), lin('#6b6964'), 0, 9);
  for (let i = 0; i < 5; i++) block(B, be - half + 60 + i * (half * 2 - 120) / 4, bn, 7, 14, 10, 0, lin('#8f8d86'), lin('#8f8d86'), 0, 0);
  places.bridge = [be, bn, 14];
  for (let i = 0; i < 12; i++) lights.push([be - half + 20 + i * (half * 2 - 40) / 11, bn + 6.5, 12, 0]);
  void bridgeAng;
  // ---- the town and the villages (tier 1; the details of the town tier 2)
  const urban = [];
  for (const S of D.SETTLEMENTS) {
    urban.push([S.e, S.n, S.r, S.kind === 'town' ? 1 : 0]);
    const rot = (S.kind === 'town' ? 0.35 : 0.1) + R() * 0.4, ca = Math.cos(rot), sa = Math.sin(rot), sp = S.spacing;
    let count = 0;
    for (let gx = -S.r; gx <= S.r; gx += sp) for (let gy = -S.r; gy <= S.r; gy += sp) {
      const e = S.e + gx * ca - gy * sa + (R() - 0.5) * sp * 0.4, n = S.n + gx * sa + gy * ca + (R() - 0.5) * sp * 0.4;
      const dist = Math.hypot(e - S.e, n - S.n), edge = S.r * (0.82 + 0.3 * noise2(e / 300, n / 300, 9));
      if (dist > edge || (S.kind === 'campus' && R() < 0.4) || R() < 0.12 + 0.5 * (dist / edge) ** 2 || polyDist(e, n, railPts) < 25 || roadPts.some(p => polyDist(e, n, p) < 14) || riverDist(e, n) < R_.width / 2 + 90) continue;
      B.tier(1);
      const hs = S.kind === 'town' ? 1.35 : 1;   // the town is drawn taller so it reads against the hills
      const core = S.kind === 'town' && dist < S.r * 0.38, big = core && R() < 0.4;
      const wall = lin(D.COL.wall[Math.floor(R() * D.COL.wall.length)]), roof = lin(D.COL.roof[Math.floor(R() * D.COL.roof.length)]), a = rot + (R() < 0.5 ? 0 : Math.PI / 2) + (R() - 0.5) * 0.12;
      if (S.kind === 'campus') block(B, e, n, 26 + R() * 20, 12 + R() * 8, 6 + R() * 5, a, lin(D.COL.block[Math.floor(R() * 3)]), lin('#8d9093'), 1);
      else if (big) block(B, e, n, 20 + R() * 12, 16 + R() * 8, (14 + R() * 10) * hs, a, lin(D.COL.block[Math.floor(R() * 3)]), lin('#7c7f82'), 1);
      else gable(B, e, n, (15 + R() * 10) * (hs > 1 ? 1.15 : 1), 10 + R() * 4, (6 + R() * (core ? 5 : 3)) * hs, (3 + R() * 2.5) * hs, a, wall, roof);
      count++;
      if (R() < (S.kind === 'town' ? 0.5 : 0.7)) lights.push([e + 8, n + 6, 5, 0]);
    }
    if (S.kind === 'campus') for (let q = 0; q < 14; q++) {   // the trees between the boxes
      const a2 = R() * Math.PI * 2, r2 = Math.sqrt(R()) * S.r * 0.95, we = S.e + Math.cos(a2) * r2, wn = S.n + Math.sin(a2) * r2, br = R() < 0.3;
      const pal = br ? D.COL.conifer : D.COL.broad;
      wood(B, we, wn, 28 + R() * 30, 26 + R() * 26, br ? 14 + R() * 5 : 10 + R() * 4, 6, lin(pal[0]), lin(pal[1]), br ? 3 : 4, R, 0.4);
    }
    places['n_' + S.id] = count;
  }
  const kar = D.SETTLEMENTS[0];
  B.tier(1);
  { const ce = kar.e + 40, cn = kar.n - 30;                                       // the church
    block(B, ce, cn, 11, 11, 24, 0.4, lin('#b9ad98'), lin('#b9ad98'), 1); pyramid(B, ce, cn, 11, 24, 15, 0.4, lin('#4e7a6a'));
    gable(B, ce + 18, cn - 10, 14, 30, 11, 6, 0.4 + Math.PI / 2, lin('#cfc5b0'), lin('#7a4a3a')); }
  block(B, kar.e - 120, kar.n + 90, 32, 22, 46, 0.3, lin('#aeb2b6'), lin('#8f9498'), 1);   // two office blocks
  block(B, kar.e - 70, kar.n + 145, 28, 18, 34, 0.3, lin('#9ca3a8'), lin('#8f9498'), 1);
  const vN = D.SETTLEMENTS[3]; block(B, vN.e + 20, vN.n + 10, 7, 7, 14, 0.2, lin('#b9ad98'), lin('#b9ad98'), 1); pyramid(B, vN.e + 20, vN.n + 10, 7, 14, 9, 0.2, lin('#6c5148'));
  B.tier(2);
  { const ce = kar.e + 480, cn = kar.n - 300;                                      // the chimney of an industrial yard and a few long sheds
    frustum(B, ce, cn, 4.2, 2.6, 78, 8, lin('#7c453a'), lin('#9a5a48'), 1); places.chimney = [ce, cn, 78];
    for (let i = 0; i < 5; i++) block(B, ce - 60 + (i % 3) * 55, cn + 40 + Math.floor(i / 3) * 40, 50, 24, 9, 0.35, lin('#a5a8a6'), lin('#8b8f90'), 1);
    lights.push([ce, cn, 79, 1]); }
  { const we = kar.e - 520, wn = kar.n - 260;                                      // the water tower
    frustum(B, we, wn, 3.4, 3.4, 32, 6, lin('#b8b3a8'), lin('#c8c3b8'), 1);
    frustum(B, we, wn, 9, 13, 13, 8, lin('#aaa59a'), lin('#c2bdb2'), 1, 32); frustum(B, we, wn, 13, 0.5, 5, 8, lin('#8a8780'), lin('#8a8780'), 0, 45);
    places.waterTower = [we, wn, 50]; }
  // ---- farms along the roads (tier 2)
  for (let i = 0, tries = 0; i < 12 && tries < 400; tries++) {
    const r = roadPts[Math.floor(R() * roadPts.length)], k = Math.floor(R() * (r.length - 1)), a = r[k], b = r[k + 1], u = R();
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, side = R() < 0.5 ? -1 : 1, off = 55 + R() * 90;
    const e = a[0] + dx * u - dy / l * off * side, n = a[1] + dy * u + dx / l * off * side;
    if (Math.hypot(e, n) < 260 || riverDist(e, n) < R_.width / 2 + 160 || setOf(e, n) < 120 || streamDist(e, n) < 40) continue;
    i++; const ang = Math.atan2(dy, dx);
    gable(B, e, n, 32, 14, 7, 5.5, ang, lin('#c9bba2'), lin('#6e3f33'));
    gable(B, e + Math.cos(ang) * 30 - Math.sin(ang) * 18, n + Math.sin(ang) * 30 + Math.cos(ang) * 18, 14, 10, 6, 3.6, ang + 0.1, lin('#d6cdb8'), lin('#9a4a35'));
    frustum(B, e - Math.cos(ang) * 22, n - Math.sin(ang) * 22, 4, 4, 15, 6, lin('#a4a8a8'), lin('#c0c4c4'), 1, 0, true);
    if (R() < 0.6) lights.push([e + 10, n + 4, 6, 0]);
  }
  // ---- tree lines along the roads (tier 2); the hedges between the parcels are in the field shader
  for (let i = 0, tries = 0; i < 5 && tries < 200; tries++) {
    const r = roadPts[Math.floor(R() * roadPts.length)], k = Math.floor(R() * (r.length - 1)), a = r[k], b = r[k + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, side = R() < 0.5 ? -1 : 1, u0 = R() * 0.5, len = Math.min(l * (0.2 + R() * 0.2), 150);
    const pts = []; for (let q = 0; q <= 3; q++) { const u = u0 + len / l * q / 3; pts.push([a[0] + dx * u - dy / l * 9 * side, a[1] + dy * u + dx / l * 9 * side]); }
    if (pts.some(p => Math.hypot(p[0], p[1]) < 230 || riverDist(p[0], p[1]) < R_.width / 2 + 110 || setOf(p[0], p[1]) < 60 || streamDist(p[0], p[1]) < 25)) continue;
    i++; belt(B, pts, 9, 9, 1.0, lin('#2a4c27'), lin('#4a7a38'), 4, R);
  }
  // ---- the power line (tier 2)
  { const [x0, y0] = D.PYLONS.p0, [x1, y1] = D.PYLONS.p1, ang = Math.atan2(y1 - y0, x1 - x0), ca = Math.cos(ang), sa = Math.sin(ang), g = lin('#6f757a');
    for (let i = 0; i < D.PYLONS.count; i++) {
      const u = i / (D.PYLONS.count - 1), e = x0 + (x1 - x0) * u, n = y0 + (y1 - y0) * u;
      frustum(B, e, n, 6, 1.6, 44, 4, g, mulc(g, 1.15), 0);
      block(B, e, n, 1.8, 26, 1.8, ang, g, g, 0, 36);   // the cross arm, across the line
    } }
  // ---- the transmitter on the Black Forest summit (tier 2)
  { const pk = crestAt(prof[D.MAST.ridge], D.MAST.bearing), [me, mn] = pk.c, h0 = pk.c[2];
    frustum(B, me, mn, 7, 1.4, D.MAST.height, 4, lin('#8a8f94'), lin('#c7ccd0'), 0, h0 - 6);
    block(B, me, mn, 6, 6, 5, 0, lin('#d9dcdf'), lin('#d9dcdf'), 0, h0 + D.MAST.height * 0.72);
    lights.push([me, mn, h0 + D.MAST.height - 4, 1]); places.mast = [me, mn, h0 + D.MAST.height]; }
  const geo = B.finish();
  // ---- the wind turbines on the Kraichgau crest: their own geometry (the rotor spins in the vertex shader)
  const tp = [], tn = [], tc = [], tk = [], th = [], ta = [], tb = []; let curBase = [0, 0, 0];
  const pushT = (a, b, c, col, hub, ax) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz); if (l < 1e-9) return; nx /= l; ny /= l; nz /= l;
    for (const q of [a, b, c]) { tp.push(...q); tn.push(nx, ny, nz); tc.push(...col); tk.push(0); th.push(...(hub || [0, 0, 0])); ta.push(...(ax || [0, 0, 0])); tb.push(...curBase); }
  };
  const yaw = rad(255), axv = [Math.sin(yaw), Math.cos(yaw), 0], sidev = [axv[1], -axv[0], 0], turbines = [];
  for (const b of D.TURBINES.bearings) {
    const pk = crestAt(prof[D.TURBINES.ridge], b), [te, tn_, tz] = pk.c, hub = [te, tn_, tz + D.TURBINES.hub], white = lin('#e6e8ea'), grey = lin('#c4c8cc');
    turbines.push([te, tn_, tz]); curBase = [te, tn_, tz];
    for (let i = 0; i < 6; i++) {
      const a0 = i / 6 * Math.PI * 2 + 0.3, a1 = (i + 1) / 6 * Math.PI * 2 + 0.3, r0 = 3.2, r1 = 2;
      const p0 = [te + Math.cos(a0) * r0, tn_ + Math.sin(a0) * r0, tz], p1 = [te + Math.cos(a1) * r0, tn_ + Math.sin(a1) * r0, tz], q0 = [te + Math.cos(a0) * r1, tn_ + Math.sin(a0) * r1, hub[2]], q1 = [te + Math.cos(a1) * r1, tn_ + Math.sin(a1) * r1, hub[2]];
      pushT(p0, p1, q1, white); pushT(p0, q1, q0, white);
    }
    const nl = [hub[0] - axv[0] * 6, hub[1] - axv[1] * 6, hub[2]], nr = [hub[0] + axv[0] * 4, hub[1] + axv[1] * 4, hub[2]];   // the nacelle
    pushT([nl[0] + sidev[0] * 1.7, nl[1] + sidev[1] * 1.7, hub[2] + 1.7], [nl[0] - sidev[0] * 1.7, nl[1] - sidev[1] * 1.7, hub[2] + 1.7], [nr[0], nr[1], hub[2] + 1.7], grey);
    pushT([nl[0] + sidev[0] * 1.7, nl[1] + sidev[1] * 1.7, hub[2] - 1.7], [nr[0], nr[1], hub[2] - 1.7], [nl[0] - sidev[0] * 1.7, nl[1] - sidev[1] * 1.7, hub[2] - 1.7], grey);
    pushT([nl[0] + sidev[0] * 1.7, nl[1] + sidev[1] * 1.7, hub[2] + 1.7], [nr[0], nr[1], hub[2] + 1.7], [nr[0], nr[1], hub[2] - 1.7], grey);
    pushT([nl[0] - sidev[0] * 1.7, nl[1] - sidev[1] * 1.7, hub[2] + 1.7], [nr[0], nr[1], hub[2] - 1.7], [nr[0], nr[1], hub[2] + 1.7], grey);
    const ph = R() * 2.1, rh = [hub[0] + axv[0] * 4.5, hub[1] + axv[1] * 4.5, hub[2]];
    for (let k = 0; k < 3; k++) {
      const f = ph + k * Math.PI * 2 / 3, dB = [sidev[0] * Math.sin(f), sidev[1] * Math.sin(f), Math.cos(f)];
      const perp = [axv[1] * dB[2] * 0 + (axv[2] * dB[1] - axv[1] * dB[2]), axv[2] * dB[0] - axv[0] * dB[2], axv[0] * dB[1] - axv[1] * dB[0]];
      const A = [rh[0] + dB[0] * 1.5 + perp[0] * 1.8, rh[1] + dB[1] * 1.5 + perp[1] * 1.8, rh[2] + dB[2] * 1.5 + perp[2] * 1.8];
      const Bq = [rh[0] + dB[0] * 1.5 - perp[0] * 0.5, rh[1] + dB[1] * 1.5 - perp[1] * 0.5, rh[2] + dB[2] * 1.5 - perp[2] * 0.5];
      const C = [rh[0] + dB[0] * D.TURBINES.rotor, rh[1] + dB[1] * D.TURBINES.rotor, rh[2] + dB[2] * D.TURBINES.rotor];
      pushT(A, Bq, C, white, rh, axv);
    }
  }
  const nT = tp.length / 3;
  const turbGeo = { P: new Float32Array(tp), N: new Float32Array(tn), C: new Float32Array(tc), K: new Float32Array(tk), H: new Float32Array(th), A: new Float32Array(ta), Bs: new Float32Array(tb), tris: nT / 3 };
  // ---- the lights
  const lp = new Float32Array(lights.length * 3), lc = new Float32Array(lights.length), ls = new Float32Array(lights.length);
  lights.forEach((l, i) => { lp.set([l[0], l[1], l[2]], i * 3); lc[i] = l[3]; ls[i] = l[3] ? 1.2 : R() * 0.8; });
  return { geo, turbGeo, lights: { P: lp, C: lc, S: ls, n: lights.length }, prof, places, urban, turbines };
}

// ---------------------------------------------------------------- the module
export function initLandscape(parent) {
  if (app.landscape) return app.landscape;
  const U = {
    uDither: { value: 0.55 }, uCell: { value: 1 }, uNight: { value: 0 }, uSnow: { value: 0 }, uWet: { value: 0 }, uGrey: { value: 0 }, uWinter: { value: 0 }, uK: { value: 1 },
    uFogNear: { value: 120 }, uFogFar: { value: 600 }, uCap: { value: 0.22 }, uVis: { value: 24400 }, uT: { value: 0 }, uDetail: { value: 2 }, uRot: { value: 0 }, uYaw: { value: 0 }, uPR: { value: 1 },
    uSunDir: { value: new THREE.Vector3(0, 0, 1) }, uSunI: { value: new THREE.Vector3() }, uSunCol: { value: new THREE.Vector3(1, 0.9, 0.8) }, uHemiS: { value: new THREE.Vector3() }, uHemiG: { value: new THREE.Vector3() }, uHemiDir: { value: new THREE.Vector3(0, 1, 0) },
    uAmbI: { value: new THREE.Vector3() }, uHor: { value: new THREE.Vector3(0.5, 0.67, 0.89) }, uTop: { value: new THREE.Vector3(0.2, 0.4, 0.8) },
  };
  const L = buildAll();
  app.landscape_layout = L;
  const state = { visible: true, detail: 'auto', eff: 'high', labels: false };
  const wx = { snow: 0, wet: 0, grey: 0, windMul: 1, cover: null };
  const root = new THREE.Group(); root.name = 'landscape';
  const hb = app.houseBox, ox = hb ? (hb.min.x + hb.max.x) / 2 : 6, oy = hb ? (hb.min.y + hb.max.y) / 2 : 5;
  root.position.set(ox, oy, 0);
  const north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
  const mk = (vs, fs, defines, uniforms) => new THREE.ShaderMaterial({ vertexShader: vs, fragmentShader: cs(fs), defines: defines || {}, uniforms: { ...U, ...CS_UNI, ...(uniforms || {}) }, side: THREE.DoubleSide, depthWrite: true, depthTest: true, fog: false });
  // fields
  const gg = new THREE.BufferGeometry();
  gg.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3)); gg.setIndex([0, 1, 2, 0, 2, 3]);
  const plArr = Array.from({ length: 6 }, (_, i) => (L.urban[i] ? new THREE.Vector4(L.urban[i][0], L.urban[i][1], L.urban[i][2], L.urban[i][3]) : new THREE.Vector4()));
  const invRoot = new THREE.Matrix4(), gm = mk(VS_GROUND, FS_GROUND, null, { uPl: { value: plArr }, uInvRoot: { value: invRoot } }); gm.depthTest = false; gm.depthWrite = false;
  const fields = new THREE.Mesh(gg, gm); fields.name = 'landscapeFields'; fields.renderOrder = -8;
  // solids
  const sg = new THREE.BufferGeometry();
  sg.setAttribute('position', new THREE.BufferAttribute(L.geo.P, 3)); sg.setAttribute('normal', new THREE.BufferAttribute(L.geo.N, 3)); sg.setAttribute('aCol', new THREE.BufferAttribute(L.geo.C, 3)); sg.setAttribute('aK', new THREE.BufferAttribute(L.geo.K, 1));
  const solids = new THREE.Mesh(sg, mk(VS_SOLID, FS_SOLID)); solids.name = 'landscapeSolids'; solids.renderOrder = -7;
  // turbines
  const tg = new THREE.BufferGeometry(), TG = L.turbGeo;
  tg.setAttribute('position', new THREE.BufferAttribute(TG.P, 3)); tg.setAttribute('normal', new THREE.BufferAttribute(TG.N, 3)); tg.setAttribute('aCol', new THREE.BufferAttribute(TG.C, 3)); tg.setAttribute('aK', new THREE.BufferAttribute(TG.K, 1));
  tg.setAttribute('aHub', new THREE.BufferAttribute(TG.H, 3)); tg.setAttribute('aAx', new THREE.BufferAttribute(TG.A, 3)); tg.setAttribute('aBase', new THREE.BufferAttribute(TG.Bs, 3));
  const turb = new THREE.Mesh(tg, mk(VS_SOLID, FS_SOLID, { SPIN: '' })); turb.name = 'landscapeTurbines'; turb.renderOrder = -6;
  // lights
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.BufferAttribute(L.lights.P, 3)); pg.setAttribute('aC', new THREE.BufferAttribute(L.lights.C, 1)); pg.setAttribute('aS', new THREE.BufferAttribute(L.lights.S, 1));
  const pts = new THREE.Points(pg, mk(VS_POINTS, FS_POINTS)); pts.name = 'landscapeLights'; pts.renderOrder = -5;
  const all = [fields, solids, turb, pts];
  for (const o of all) { o.frustumCulled = false; o.raycast = () => {}; o.castShadow = false; o.receiveShadow = false; root.add(o); }
  parent.add(root);

  const tierOf = { low: 0, medium: 1, high: 2 };
  let T = 0, rot = 0, yawCur = 255, yawTarget = 255, lastNow = 0, clearOn = null, labelObjs = null, labelTimer = 0;
  const wind = () => { const s = app.scenery && app.scenery.get ? app.scenery.get() : null; return s ? s.wind : 0.4; };
  function effective() { return state.detail === 'auto' ? app.getQuality() : state.detail; }
  function relink() {
    const last = [pts, turb, solids].find(o => o.visible);
    if (clearOn === last) return;
    for (const o of all) o.onAfterRender = () => {};
    clearOn = last; if (last) last.onAfterRender = r => { r.clearDepth(); };
  }
  function sunTier() { return tierOf[state.eff] ?? 2; }
  function applyDetail() {
    state.eff = effective(); const tr = sunTier();
    sg.setDrawRange(0, L.geo.ends[tr]); U.uDetail.value = tr;
    turb.visible = tr >= 2; pts.visible = tr >= 2;
    relink();
  }
  // the ground cutaway (ground.js: trench, hidden) looks under the lawn: the fields would cover what it opens, so the landscape stands aside meanwhile
  const cutaway = () => (app.ground && app.ground.getCutaway ? app.ground.getCutaway() : 'none');
  const shown = () => state.visible && cutaway() === 'none';
  function applyVisible() {
    root.visible = shown();
    if (app.scenery && app.scenery.landscapeFade) app.scenery.landscapeFade(shown() ? 1 : 0);
    relink();
  }
  const setV3 = (v, c, k = 1) => v.set(c.r * k, c.g * k, c.b * k);
  function syncLight() {
    const s = app.lastSun; if (!s || !app.lighting) return;
    const sun = app.lighting.sun(), hemi = app.lighting.hemi(), amb = app.lighting.amb(), fog = app.lighting.fog(), iPi = 1 / Math.PI;
    U.uSunDir.value.copy(s.dir); setV3(U.uSunI.value, s.color, sun.intensity * iPi / (app.cloudShade ? app.cloudShade() : 1)); setV3(U.uSunCol.value, s.color);
    setV3(U.uHemiS.value, hemi.color, hemi.intensity * iPi); setV3(U.uHemiG.value, hemi.groundColor, hemi.intensity * iPi); setV3(U.uAmbI.value, amb.color, amb.intensity * iPi); U.uHemiDir.value.copy(hemi.position).normalize();
    setV3(U.uHor.value, s.sky.hor); setV3(U.uTop.value, s.sky.top);
    const fk = cl(fog.far / 600, 0.05, 1);
    U.uFogNear.value = fog.near; U.uFogFar.value = fog.far; U.uCap.value = cl(0.22 + 0.9 * (1 - fk), 0.22, 1); U.uVis.value = 400 + 24000 * fk;
    U.uNight.value = smooth(2, -8, s.elevation); U.uK.value = (0.2 + 0.8 * smooth(-12, 14, s.elevation)) * (1 - 0.3 * wx.wet);
    syncWind(); U.uGrey.value = wx.grey; U.uWet.value = wx.wet; U.uSnow.value = wx.snow;
    try { const m = +String(app.sun.get().date).slice(5, 7); U.uWinter.value = [1, 1, 0.5, 0, 0, 0, 0, 0, 0, 0, 0.5, 1][m - 1] || 0; } catch { /* no date yet */ }
    app.requestRender();
  }
  // the wind comes from the weather's direction (true bearing); with no weather the fixed bearing of the layout
  function syncWind() { let y = 255; try { const W = app.weather; if (W && W.active && W.active()) { const d = W.now().windDir; if (isFinite(d)) y = ((d % 360) + 360) % 360; } } catch { /* no weather */ } yawTarget = y; }
  function applyNorth() { root.rotation.z = -rad(north()); root.updateMatrixWorld(true); invRoot.copy(root.matrixWorld).invert(); }
  function applyDither() { const s = app.scenery && app.scenery.get && app.scenery.get(); if (s) U.uDither.value = s.dither; }
  function applyPR() { const pr = app.renderer.getPixelRatio(); U.uPR.value = pr; U.uCell.value = Math.max(1, Math.floor(pr)); }

  // the clock: moves only while the scenery animates (its ticker keeps the frames coming); a still scene stays still
  app.addBeforeRender(now => {
    const dt = Math.min(0.1, (now - lastNow) / 1000); lastNow = now;
    const s = app.scenery && app.scenery.get ? app.scenery.get() : null;
    if (s && s.animating && root.visible) { T += dt; rot += dt * (0.25 + 0.55 * Math.min(3, wx.windMul) * (0.4 + s.wind)); }
    if (s && s.animating && root.visible && Math.abs(yawTarget - yawCur) > 1e-6) {   // the nacelles turn slowly into the wind, only while animating
      const dl = ((yawTarget - yawCur + 540) % 360) - 180, st = 15 * dt; yawCur = (yawCur + (Math.abs(dl) <= st ? dl : Math.sign(dl) * st) + 360) % 360;
    }
    U.uT.value = T; U.uRot.value = rot; U.uYaw.value = -rad(yawCur - 255);
    if (labelObjs && labelObjs.shown) placeLabels();
  });

  // ---- places
  function where(p) {
    const [kind, id] = p.at.split(':'); let e = 0, n = 0, z = 0;
    if (kind === 'river') { n = 0; e = D.riverE(0); }
    else if (kind === 'crest') { const c = crestMax(L.prof[id]); [e, n, z] = c.c; }
    else if (kind === 'settlement') { const s = D.SETTLEMENTS.find(x => x.id === id); e = s.e; n = s.n; z = 30; }
    else if (kind === 'mast') [e, n, z] = L.places.mast;
    else if (kind === 'turbines') { const q = L.turbines[Math.floor(L.turbines.length / 2)]; e = q[0]; n = q[1]; z = q[2] + 100; }
    else if (kind === 'bridge') [e, n, z] = L.places.bridge;
    return { e, n, z };
  }
  function placeList() {
    const th = rad(north());
    return D.PLACES.map(p => {
      const w = where(p), bearing = (deg(Math.atan2(w.e, w.n)) + 360) % 360, dist = Math.hypot(w.e, w.n), wd = rad(bearing) + th;
      return { id: p.id, name: t(p.name), bearingDeg: +bearing.toFixed(1), distanceM: Math.round(dist), heightM: Math.round(w.z), world: [+(ox + Math.sin(wd) * dist).toFixed(1), +(oy + Math.cos(wd) * dist).toFixed(1)], compass: [Math.round(w.e), Math.round(w.n)] };
    });
  }

  // ---- labels on the horizon (default off; hold L, or app.landscape.labels(true))
  function makeLabel(text) {
    const c = document.createElement('canvas'); c.width = 256; c.height = 64; const g = c.getContext('2d');
    g.font = '600 26px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = 'rgba(10,18,30,.55)'; const w = Math.min(246, g.measureText(text).width + 24); g.beginPath(); g.roundRect ? g.roundRect(128 - w / 2, 14, w, 36, 18) : g.rect(128 - w / 2, 14, w, 36); g.fill();
    g.fillStyle = '#fff'; g.fillText(text, 128, 33);
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true, sizeAttenuation: false, fog: false, toneMapped: false }));
    sp.scale.set(0.16, 0.04, 1); sp.renderOrder = 100; sp.frustumCulled = false; sp.raycast = () => {}; sp.name = 'landscapeLabel'; return sp;
  }
  const labelIds = ['rhine', 'blackforest', 'karlsruhe', 'kraichgau', 'vosges', 'transmitter', 'turbines'];
  function placeLabels() {
    const cam = app.camera.position, th = rad(north());
    for (const sp of labelObjs.list) {
      const p = sp.userData.place, wd = rad(p.bearingDeg) + th, wx_ = ox + Math.sin(wd) * p.distanceM, wy_ = oy + Math.cos(wd) * p.distanceM, wz = p.heightM + 60;
      const dx = wx_ - cam.x, dy = wy_ - cam.y, dz = wz - cam.z, l = Math.hypot(dx, dy, dz) || 1;
      sp.position.set(cam.x + dx / l * 300, cam.y + dy / l * 300, cam.z + dz / l * 300);
    }
  }
  function labels(on, ms = 7000) {
    on = on !== false;
    clearTimeout(labelTimer);
    if (!on) { if (labelObjs && labelObjs.shown) { app.scene.remove(labelObjs.group); labelObjs.shown = false; app.requestRender(); app.emit('landscape', get()); } return false; }
    if (!shown() || !(app.scenery && app.scenery.get().on)) return false;
    const pl = placeList().filter(p => labelIds.includes(p.id));
    if (labelObjs) { app.scene.remove(labelObjs.group); labelObjs.list.forEach(s => { s.material.map.dispose(); s.material.dispose(); }); }
    labelObjs = { group: new THREE.Group(), list: pl.map(p => { const s = makeLabel(p.name); s.userData.place = p; return s; }), shown: true };
    labelObjs.group.name = 'landscapeLabels'; labelObjs.list.forEach(s => labelObjs.group.add(s)); app.scene.add(labelObjs.group);
    placeLabels(); app.requestRender(); app.emit('landscape', get());
    if (ms > 0) labelTimer = setTimeout(() => labels(false), ms);
    return true;
  }
  const typing = () => { const a = document.activeElement; return a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName); };
  addEventListener('keydown', e => { if ((e.key === 'l' || e.key === 'L') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && !typing()) labels(true, 0); });
  addEventListener('keyup', e => { if ((e.key === 'l' || e.key === 'L') && labelObjs && labelObjs.shown) labels(false); });

  // ---- the API
  function tris() { return 2 + L.geo.ends[sunTier()] / 3 + (turb.visible ? L.turbGeo.tris : 0); }
  function calls() { const sc = app.scenery && app.scenery.get ? app.scenery.get().on : true; return !(sc && shown()) ? 0 : all.filter(o => o.visible).length; }
  function get() { return { visible: state.visible, suspended: state.visible && !shown(), detail: state.detail, effective: state.eff, labels: !!(labelObjs && labelObjs.shown), drawCalls: calls(), triangles: calls() ? Math.round(tris()) : 0, turbineAngle: +rot.toFixed(4), turbineYaw: +yawCur.toFixed(2), windFrom: yawTarget, time: +T.toFixed(3) }; }
  function info() {
    const names = { fields: 'fields, river, stream, town ground', solids: 'ridges, woods, tree lines, town, villages, farms, hedges, roads, railway, bridge, pylons, mast', turbines: 'wind turbines', lights: 'street lamps and beacons' };
    const tr = sunTier(), e = L.geo.ends;
    return {
      ...get(), north: north(), origin: [ox, oy], textureTexelM: [2, 128], depth: 'own log depth, cleared after the landscape',
      layers: [{ id: 'fields', calls: 1, triangles: 2, what: names.fields }, { id: 'solids', calls: 1, triangles: e[tr] / 3, byTier: [e[0] / 3, (e[1] - e[0]) / 3, (e[2] - e[1]) / 3], what: names.solids },
        { id: 'turbines', calls: turb.visible ? 1 : 0, triangles: turb.visible ? L.turbGeo.tris : 0, what: names.turbines }, { id: 'lights', calls: pts.visible ? 1 : 0, points: L.lights.n, what: names.lights }],
      places: placeList(), woods: L.places.woods, settlements: D.SETTLEMENTS.map(s => ({ id: s.id, houses: L.places['n_' + s.id] })), maxTriangles: Math.round(2 + e[2] / 3 + L.turbGeo.tris),
    };
  }
  function set(o = {}) {
    if (o.visible != null) state.visible = !!o.visible;
    if (o.detail != null) { if (!['auto', 'low', 'medium', 'high'].includes(o.detail)) throw new Error('detail is auto, low, medium or high.'); state.detail = o.detail; }
    applyVisible(); applyDetail(); app.requestRender(); app.emit('landscape', get());
    return get();
  }
  function setWeather(o) {
    const n = Object.assign({ grey: 0, wet: 0, snow: 0, windMul: 1 }, o || {});
    wx.grey = n.grey; wx.wet = n.wet; wx.snow = n.snow; wx.windMul = n.windMul; syncLight();
  }
  app.landscape = { set, get, info, labels, setWeather };
  app.on('weather', syncLight); app.on('sunlight', syncLight); app.on('time', syncLight); app.on('cutaway', () => { applyVisible(); app.requestRender(); app.emit('landscape', get()); });
  app.on('site', () => { applyNorth(); syncLight(); app.emit('landscape', get()); });
  app.on('quality', () => { applyPR(); applyDetail(); syncLight(); app.emit('landscape', get()); });
  app.on('scenery', () => { applyDither(); app.emit('landscape', get()); app.requestRender(); });
  addEventListener('resize', applyPR);
  try { const ws = app.weatherFx && app.weatherFx.state && app.weatherFx.state().scenery; if (ws) { wx.grey = ws.grey || 0; wx.wet = ws.wet || 0; wx.snow = ws.snow || 0; wx.windMul = ws.windMul || 1; } } catch { /* no weather */ }
  applyNorth(); applyPR(); applyDither(); applyDetail(); applyVisible(); syncLight();
  try { app.renderer.compile(app.scene, app.camera); } catch (e) { console.warn('[building] landscape compile', e.message); }
  app.requestRender(); app.emit('landscape', get());
  return app.landscape;
}
