// The land in 3D: the terrain mesh in place of the flat ground, the kinds of land painted on it, a Soil view, contour lines, the root space under the plants,
// the hover label ("Meadow · sandy loam brown earth · 104 m²") and the glow of a conflict. Started by scenery.js (after its build, before its first compile) when app.land exists.
//   terrain   ONE mesh in the place of the scenery ground: 0.5 m grid inside x -20..32, y -18..30 (from the recipe), a 4 m lattice out to 200 m, flat -0.3 beyond and out to the horizon;
//             the ground material is the scenery's own (wetness, snow, dither, the landscape fade, the cloud shadows), a small chain of GLSL added for the covers
//   covers    two RGBA textures (0.2 m texels over x -70..90, y -65..85): the colour of the cover with its pattern code, the colour of the soil unit; lawn, meadow, grass verge and reeds take
//             their tint from the phenology of the data (land-trees.js sets uLawnC, uMeadowC, uRainC when the date or the weather changes)
//   roots     translucent cones (the rooting body), plates, the clipped plan the roots can use, rings for the plate and the protection area; the ground turns translucent while they show
// Idle: nothing here runs per frame; everything is redrawn on the 'land' event.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';

const BOX = { x0: -70, y0: -65, w: 160, h: 150, px: 0.2 };
const INNER = { x0: -20, y0: -18, x1: 32, y1: 30, step: 0.5 }, COARSE = 4, FRAME = 1500;
const CODE = { lawn: 1, verge: 1, meadow: 2, 'rain-garden': 3, 'ditch-bank': 3, path: 4, paving: 4, 'paving-pool': 4, road: 5, 'verge-compacted': 5, water: 6, bed: 7, vegetable: 7, mulch: 7, woodland: 7, hedge: 8, building: 5, arable: 9 };
// the covers that are planted (a flower and shrub bed, the vegetable patch): drawn with low leafy planting over their soil, not as a bare strip (the bed beside the stone path on the east side)
const PLANTED = new Set(['bed', 'vegetable']), CODE_STEP = 25;

const cl = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------------------------------------------------------------- the terrain mesh
export function terrainGeometry(h) {
  const { x0, y0, x1, y1, step } = INNER, nx = Math.round((x1 - x0) / step) + 1, ny = Math.round((y1 - y0) / step) + 1;
  const kx0 = -Math.ceil((x0 + 196) / COARSE), kx1 = Math.round((x1 - x0) / COARSE) + 44, ky0 = -Math.ceil((y0 + 198) / COARSE), ky1 = Math.round((y1 - y0) / COARSE) + 44;   // lattice anchored at (x0, y0)
  const cx = k => x0 + COARSE * k, cy = k => y0 + COARSE * k;
  const mx = kx1 - kx0 + 1, my = ky1 - ky0 + 1;
  const pos = [], idx = [];
  // coarse lattice z
  const cz = new Float32Array(mx * my); for (let j = 0; j < my; j++) for (let i = 0; i < mx; i++) cz[j * mx + i] = h(cx(kx0 + i), cy(ky0 + j));
  const czAt = (kx, ky) => cz[(ky - ky0) * mx + (kx - kx0)];
  // inner grid: exact inside, on the border the linear interpolation of the coarse nodes (so the two meshes meet without a crack)
  const per = COARSE / step;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = x0 + i * step, y = y0 + j * step; let z;
    if (i === 0 || i === nx - 1 || j === 0 || j === ny - 1) {
      if (i === 0 || i === nx - 1) { const kx = i === 0 ? 0 : (x1 - x0) / COARSE, ky = Math.floor(j / per), f = (j % per) / per; z = ky + 1 > (y1 - y0) / COARSE ? czAt(kx, ky) : czAt(kx, ky) * (1 - f) + czAt(kx, ky + 1) * f; }
      else { const ky = j === 0 ? 0 : (y1 - y0) / COARSE, kx = Math.floor(i / per), f = (i % per) / per; z = kx + 1 > (x1 - x0) / COARSE ? czAt(kx, ky) : czAt(kx, ky) * (1 - f) + czAt(kx + 1, ky) * f; }
    } else z = h(x, y);
    pos.push(x, y, z);
  }
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i, b = a + 1, c = a + nx + 1, d = a + nx; idx.push(a, b, c, a, c, d); }
  // the ring of coarse cells outside the inner rectangle
  const base = pos.length / 3; for (let j = 0; j < my; j++) for (let i = 0; i < mx; i++) pos.push(cx(kx0 + i), cy(ky0 + j), cz[j * mx + i]);
  for (let j = 0; j < my - 1; j++) for (let i = 0; i < mx - 1; i++) {
    const xa = cx(kx0 + i), xb = xa + COARSE, ya = cy(ky0 + j), yb = ya + COARSE;
    if (xa >= x0 - 1e-6 && xb <= x1 + 1e-6 && ya >= y0 - 1e-6 && yb <= y1 + 1e-6) continue;
    const a = base + j * mx + i, b = a + 1, c = a + mx + 1, d = a + mx; idx.push(a, b, c, a, c, d);
  }
  // the frame: flat at the level of the data out to the horizon (the corners of the lattice are 200 m out: exactly that level)
  const XA = cx(kx0), XB = cx(kx1), YA = cy(ky0), YB = cy(ky1), zl = cz[0], fb = pos.length / 3;
  pos.push(-FRAME, -FRAME, zl, FRAME, -FRAME, zl, FRAME, FRAME, zl, -FRAME, FRAME, zl, XA, YA, zl, XB, YA, zl, XB, YB, zl, XA, YB, zl);
  const q = (a, b, c, d) => idx.push(fb + a, fb + b, fb + c, fb + a, fb + c, fb + d);
  q(0, 1, 5, 4); q(1, 2, 6, 5); q(2, 3, 7, 6); q(3, 0, 4, 7);
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  g.userData = { inner: INNER, nx, ny, lattice: { kx0, ky0, mx, my } };
  return g;
}

// ---------------------------------------------------------------- the cover and soil textures
function rasterise(J, list, colourOf, codeOf) {
  const W = Math.round(BOX.w / BOX.px), H = Math.round(BOX.h / BOX.px), data = new Uint8Array(W * H * 4);
  const col = new THREE.Color();
  for (const u of list) {
    const c = colourOf(u); col.set(c); col.convertLinearToSRGB(); const r = Math.round(col.r * 255), g = Math.round(col.g * 255), b = Math.round(col.b * 255), code = codeOf(u);
    for (const P of u.polygons) {
      let xa = 1e9, ya = 1e9, xb = -1e9, yb = -1e9; for (const q of P) { xa = Math.min(xa, q[0]); ya = Math.min(ya, q[1]); xb = Math.max(xb, q[0]); yb = Math.max(yb, q[1]); }
      const i0 = Math.max(0, Math.floor((xa - BOX.x0) / BOX.px)), i1 = Math.min(W - 1, Math.ceil((xb - BOX.x0) / BOX.px)), j0 = Math.max(0, Math.floor((ya - BOX.y0) / BOX.px)), j1 = Math.min(H - 1, Math.ceil((yb - BOX.y0) / BOX.px));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const x = BOX.x0 + (i + 0.5) * BOX.px, y = BOX.y0 + (j + 0.5) * BOX.px; let s = 0, inside = true;
        for (let k = 0, n = P.length; k < n; k++) { const A = P[k], B = P[(k + 1) % n], cr = (B[0] - A[0]) * (y - A[1]) - (B[1] - A[1]) * (x - A[0]); if (cr !== 0) { if (s !== 0 && (cr > 0) !== (s > 0)) { inside = false; break; } s = cr; } }
        if (inside) { const o = (j * W + i) * 4; data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = Math.round(code * CODE_STEP); }   // the code in steps of 25 (codes up to 9 fit a byte: steps of 32 wrapped hedge and arable to 0 and lawn); a quarter step marks a planted cover
      }
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat); tex.colorSpace = THREE.SRGBColorSpace; tex.magFilter = THREE.NearestFilter; tex.minFilter = THREE.NearestFilter; tex.generateMipmaps = false; tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------- the ground shader: covers, soils, lawn tint
const GROUND_UNI = { uLandCover: { value: null }, uLandSoil: { value: null }, uLandBox: { value: new THREE.Vector4(BOX.x0, BOX.y0, BOX.w, BOX.h) }, uLandMode: { value: 0 }, uLandCov: { value: 1 },
  uLawnC: { value: new THREE.Color('#4f9140') }, uMeadowC: { value: new THREE.Color('#6a9a42') }, uRainC: { value: new THREE.Color('#4a8a45') }, uFlowerC: { value: new THREE.Color('#f0e6a8') }, uFlower: { value: 0 }, uRainWet: { value: 0 } };   // uRainWet: the rain garden soaked by the roof water (rain-live.js)
export const landUniforms = GROUND_UNI;
const GROUND_GLSL = `
      if (uLandBox.z > 0.) { vec2 lt = (p - uLandBox.xy) / uLandBox.zw;
        if (lt.x > 0. && lt.y > 0. && lt.x < 1. && lt.y < 1.) {
          vec4 cv = texture2D(uLandCover, lt); int code = int(cv.a * 255. / 25. + .5);
          if (uLandMode > .5) { vec3 sc = texture2D(uLandSoil, lt).rgb; if (code > 0) g = sc * (.82 + .3 * t); }
          else if (code > 0 && uLandCov > .5) {
            vec3 base = cv.rgb;
            if (code == 1) base = uLawnC * (.78 + .5 * t);
            else if (code == 2) { base = uMeadowC * (.74 + .6 * t); float fl = step(.72, vn(p * 6.5 + 3.)) * uFlower; base = mix(base, uFlowerC * .85, fl * .55); }
            else if (code == 3) { base = uRainC * (.7 + .6 * vn(p * 4.)); base = mix(base, base * vec3(.52, .56, .6), uRainWet * (.75 + .25 * vn(p * 2.3))); }
            else if (code == 4) { vec2 q = fract(p / .55 + vec2(.13, .31)); float jn = 1. - step(.035, min(q.x, q.y)); base *= (1. - .28 * jn) * (.9 + .2 * h21(floor(p / .55))); }
            else if (code == 7) { base *= .72 + .6 * vn(p * 9.);
              if (cv.a * 255. - float(code) * 25. > 3.) { float lf = smoothstep(.42, .68, vn(p * 2.6 + 11.)) * (.75 + .25 * vn(p * 13.)); base = mix(base, uMeadowC * (.5 + .45 * vn(p * 7.)), lf * .85); } }
            else if (code == 8) base *= .6 + .8 * vn(p * 5.);
            else if (code == 9) base *= .85 + .3 * step(.5, fract(p.x * .45 + p.y * .12));
            else if (code == 6) base *= .9;
            g = base;
          }
        } }
      `;
function patchGround(mat) {
  const prev = mat.onBeforeCompile, key = mat.customProgramCacheKey ? mat.customProgramCacheKey() : '';
  mat.onBeforeCompile = (s, r) => {
    if (prev) prev(s, r);
    Object.assign(s.uniforms, GROUND_UNI);
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nuniform sampler2D uLandCover, uLandSoil; uniform vec4 uLandBox; uniform float uLandMode, uLandCov, uFlower, uRainWet; uniform vec3 uLawnC, uMeadowC, uRainC, uFlowerC;')
      .replace('diffuseColor.rgb *= g * ao;', GROUND_GLSL + 'diffuseColor.rgb *= g * ao;');
  };
  mat.customProgramCacheKey = () => key + '-land';
  mat.needsUpdate = true;
}

// ---------------------------------------------------------------- the root space
const RCOL = r => { const c = new THREE.Color(); if (r < 1) c.setHSL(0.0, 0.8, 0.5); else if (r < 2) c.setHSL(0.02 + (r - 1) * 0.1, 0.85, 0.5); else c.setHSL(Math.min(0.36, 0.12 + (r - 2) * 0.08), 0.7, 0.45); return c; };

export function initLandView(ctx) {
  const L = app.land; if (!L || !ctx || !ctx.groundMesh) return null;
  const J = L.data, h = L.h, gm = ctx.groundMesh;
  // ---- terrain
  const geo = terrainGeometry(h); gm.geometry.dispose(); gm.geometry = geo; gm.position.z = 0; gm.name = 'sceneryGround'; gm.userData.land = true;
  gm.material.polygonOffset = true; gm.material.polygonOffsetFactor = 2; gm.material.polygonOffsetUnits = 2;   // the data's own paving and slabs at the same level win
  GROUND_UNI.uLandCover.value = rasterise(J, J.covers, c => c.colour, c => (CODE[c.id] || 5) + (PLANTED.has(c.id) ? 0.25 : 0));
  GROUND_UNI.uLandSoil.value = rasterise(J, J.soils, s => s.colour, () => 1);
  patchGround(gm.material);
  if (app.ground) app.ground.userData.land = true;
  const root = new THREE.Group(); root.name = 'land'; app.scene.add(root);

  // ---- the house on the ground: the IFC walls start at z 0, the terrain is at the pad level (-0.30 at the house): a plinth under every exterior wall down to the pad, a porch slab and a step at each door
  // (the legacy lawn level, -0.03, is the top of the porch: the façade's door mat and pots stand on it), one merged mesh
  const base = { plinth: 0, porches: 0, mesh: null };
  function buildBase() {
    const pad = L.terrainZ, boxes = [], B = new THREE.Box3(), foot = { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 }, walls = [];
    app.house.updateMatrixWorld(true);
    app.nodeByGuid.forEach((n, g) => { if (n.c !== 'IfcWallStandardCase') return; const o = app.meshByGuid.get(g); if (!o) return; B.setFromObject(o); walls.push(B.clone()); foot.x0 = Math.min(foot.x0, B.min.x); foot.y0 = Math.min(foot.y0, B.min.y); foot.x1 = Math.max(foot.x1, B.max.x); foot.y1 = Math.max(foot.y1, B.max.y); });
    const bx = (x0, y0, x1, y1, z0, z1) => { const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0).translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2).toNonIndexed(); g.deleteAttribute('uv'); boxes.push(g); };
    for (const w of walls) {
      const ext = w.min.x < foot.x0 + 0.06 || w.max.x > foot.x1 - 0.06 || w.min.y < foot.y0 + 0.06 || w.max.y > foot.y1 - 0.06;
      // only walls that stand on the ground: an upper-storey wall starts 2.7 m up, and a plinth under it would fill the ground floor (every window then shows a flat wall)
      if (ext && w.min.z - pad > 0.005 && w.min.z - pad < 1.0) { bx(w.min.x - 0.006, w.min.y - 0.006, w.max.x + 0.006, w.max.y + 0.006, pad - 0.02, w.min.z + 0.01); base.plinth++; }
    }
    const lay = app.scenery_layout, GZD = -0.035;   // 5 mm under the legacy lawn level (-0.03) the façade's mat and pots stand at
    for (const d of (lay && lay.doors) || []) {
      const ox = d.ox, oy = d.oy, w = 1.7;   // half width: the pots stand about a metre either side of the door
      const along = (u0, u1, v0, v1, top) => { const x0 = ox ? d.x + ox * u0 : d.x - w, x1 = ox ? d.x + ox * u1 : d.x + w, y0 = oy ? d.y + oy * u0 : d.y - w, y1 = oy ? d.y + oy * u1 : d.y + w; const q = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]; bx(...q, pad - 0.02, top); if (app.walkSurfaces) app.walkSurfaces.add({ id: 'porch-' + (u0 > 0.5 ? 'step' : 'slab') + '-' + base.porches, box: q, z: top }); };   // the slab and the step are surfaces the walker steps on (step-walk.js)
      along(0.02, 1.0, 0, 0, GZD); along(1.0, 1.4, 0, 0, (pad + GZD) / 2); base.porches++;
    }
    if (!boxes.length) return;
    const g = mergeGeometries(boxes); g.computeVertexNormals();
    const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: '#b3ada1', roughness: 0.95, metalness: 0 })); m.name = 'landHouseBase'; m.receiveShadow = true; m.castShadow = true; m.raycast = () => {}; root.add(m); base.mesh = m;
  }
  try { buildBase(); } catch (e) { console.warn('[building] house base', e && e.message); }

  // ---- contours (every 0.25 m in the plot, 1 m outside)
  const cpos = [], addLines = lines => { for (const ln of lines) for (let i = 0; i + 3 < ln.pts.length; i += 2) { const ax = ln.pts[i] / 100, ay = ln.pts[i + 1] / 100, bx = ln.pts[i + 2] / 100, by = ln.pts[i + 3] / 100; if (Math.hypot(bx - ax, by - ay) > 8) continue; cpos.push(ax, ay, h(ax, ay) + 0.05, bx, by, h(bx, by) + 0.05); } };
  addLines(J.terrain.contours.inner.lines);
  const cg = new THREE.BufferGeometry(); cg.setAttribute('position', new THREE.Float32BufferAttribute(cpos, 3));
  const contours = new THREE.LineSegments(cg, new THREE.LineBasicMaterial({ color: 0x4a3210, transparent: true, opacity: 0.85, fog: true })); contours.name = 'landContours'; contours.visible = false; contours.raycast = () => {}; contours.frustumCulled = false; root.add(contours);

  // ---- roots
  const coneG = new THREE.CylinderGeometry(1, 0.35, 1, 28, 1).rotateX(Math.PI / 2), plateG = new THREE.CylinderGeometry(1, 1, 1, 20, 1).rotateX(Math.PI / 2);
  const n = L.plants().length;
  const cones = new THREE.InstancedMesh(coneG, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide }), n);
  const plates = new THREE.InstancedMesh(plateG, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.4, depthWrite: false, color: 0x8a5a2c }), n);
  for (const m of [cones, plates]) { m.frustumCulled = false; m.raycast = () => {}; m.renderOrder = 1; m.visible = false; root.add(m); }
  cones.name = 'rootBodies'; plates.name = 'rootPlates'; cones.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
  const areaMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide });
  const area = new THREE.Mesh(new THREE.BufferGeometry(), areaMat); area.name = 'rootArea'; area.renderOrder = 1; area.visible = false; area.frustumCulled = false; area.raycast = () => {}; root.add(area);
  const rings = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95 })); rings.name = 'rootRings'; rings.visible = false; rings.frustumCulled = false; rings.raycast = () => {}; rings.renderOrder = 2; root.add(rings);
  const M = new THREE.Matrix4(), Q = new THREE.Quaternion(), Pz = new THREE.Vector3(), Sc = new THREE.Vector3();
  const stats = { lastBuild: 0, volumes: 0 };
  function rebuildRoots() {
    const ps = L.plants(), ap = [], ac = [], rp = [], rc = [], I = new THREE.Color();
    ps.forEach((s, i) => {
      const rz = L.rootZone('rootzone-' + s.id), r = s.root, col = RCOL(r.sufficiency), top = s.z - 0.02;
      Pz.set(s.x, s.y, top - r.depthM / 2); Sc.set(r.bodyRadiusM, r.bodyRadiusM, r.depthM); M.compose(Pz, Q.identity(), Sc); cones.setMatrixAt(i, M); cones.setColorAt(i, col);
      Pz.set(s.x, s.y, top - r.plateDepthM / 2); Sc.set(r.plateRadiusM, r.plateRadiusM, r.plateDepthM); M.compose(Pz, Q.identity(), Sc); plates.setMatrixAt(i, M);
      // the plan the roots can use (building, pool shell, paving cut out), scaled about the trunk with the rooting body
      const k = r.bodyScale;
      for (const poly of (rz && rz.plan) || []) {
        if (poly.length < 3) continue; let cx = 0, cy = 0; for (const q of poly) { cx += q[0]; cy += q[1]; } cx /= poly.length; cy /= poly.length;
        const V = poly.map(q => { const x = s.x + (q[0] - s.x) * k, y = s.y + (q[1] - s.y) * k; return [x, y, h(x, y) - 0.03]; }), c0 = [s.x + (cx - s.x) * k, s.y + (cy - s.y) * k]; const zc = h(c0[0], c0[1]) - 0.03;
        for (let a = 0; a < V.length; a++) { const b = (a + 1) % V.length; ap.push(c0[0], c0[1], zc, V[a][0], V[a][1], V[a][2], V[b][0], V[b][1], V[b][2]); for (let q = 0; q < 3; q++) ac.push(col.r, col.g, col.b); }
      }
      const ring = (R, c) => { for (let a = 0; a < 48; a++) { const a0 = a / 48 * Math.PI * 2, a1 = (a + 1) / 48 * Math.PI * 2, x0 = s.x + Math.cos(a0) * R, y0 = s.y + Math.sin(a0) * R, x1 = s.x + Math.cos(a1) * R, y1 = s.y + Math.sin(a1) * R; rp.push(x0, y0, h(x0, y0) + 0.06, x1, y1, h(x1, y1) + 0.06); rc.push(c.r, c.g, c.b, c.r, c.g, c.b); } };
      ring(r.rpaRadiusM, I.set('#ffb020')); ring(r.plateRadiusM, I.set('#7a4a1c'));
    });
    cones.instanceMatrix.needsUpdate = true; cones.instanceColor.needsUpdate = true; plates.instanceMatrix.needsUpdate = true;
    area.geometry.dispose(); const ag = new THREE.BufferGeometry(); ag.setAttribute('position', new THREE.Float32BufferAttribute(ap, 3)); ag.setAttribute('color', new THREE.Float32BufferAttribute(ac, 3)); area.geometry = ag;
    rings.geometry.dispose(); const rg = new THREE.BufferGeometry(); rg.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3)); rg.setAttribute('color', new THREE.Float32BufferAttribute(rc, 3)); rings.geometry = rg;
    stats.volumes = ps.reduce((a, s) => a + s.root.bodyM3, 0); stats.lastBuild = L.rev();
  }

  // ---- what shows: roots when asked, in x-ray or in a ground cutaway; the ground turns translucent over them
  const xray = () => !!(app.svc && app.svc.isXray && app.svc.isXray());
  const cutaway = () => (app.ground && app.ground.getCutaway ? app.ground.getCutaway() : 'none');
  function sync() {
    const S = L.get(), showRoots = S.roots || xray() || cutaway() !== 'none';
    for (const m of [cones, plates, area, rings]) m.visible = showRoots;
    if (showRoots) rebuildRoots();
    contours.visible = S.contours;
    GROUND_UNI.uLandMode.value = S.soil ? 1 : 0; GROUND_UNI.uLandCov.value = S.covers ? 1 : 0;
    const gmat = gm.material, tr = showRoots && cutaway() === 'none';
    if (gmat.transparent !== tr) { gmat.transparent = tr; gmat.depthWrite = !tr; gmat.needsUpdate = true; gm.renderOrder = tr ? 3 : 0; }
    gmat.opacity = tr ? 0.4 : 1;
    app.requestRender();
  }
  app.on('land', sync); app.on('xray', sync); app.on('cutaway', sync);
  sync();

  // ---- the lawn, meadow and reeds follow the temperature (phenology of the data)
  function tint() {
    for (const [k, u] of [['lawn', 'uLawnC'], ['meadow', 'uMeadowC'], ['rain-garden', 'uRainC']]) { const g = L.groundColour(k); if (g && g.colour) GROUND_UNI[u].value.set(g.colour); if (k === 'meadow' && g) { GROUND_UNI.uFlower.value = g.flower ? 1 : 0; if (g.flower) GROUND_UNI.uFlowerC.value.set(g.flower); } }
    app.requestRender();
  }
  app.on('land', e => { if (e && (e.what === 'phenology' || e.what === 'ready')) tint(); }); tint();

  // ---- the conflict glow: the run or foundation involved, a line from the tree to it
  const glow = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xff2fd0, depthTest: false, transparent: true })); glow.name = 'landConflict'; glow.visible = false; glow.renderOrder = 9; glow.raycast = () => {}; glow.frustumCulled = false; root.add(glow);
  let glowId = null;
  function highlight(cid) {
    glowId = cid || null; if (!glowId) { glow.visible = false; app.requestRender(); return null; }
    const c = L.conflicts().find(q => q.id === cid); if (!c) { glow.visible = false; return null; }
    const p = L.plant(c.tree);
    const run = (app.systems && app.systems.runs || []).find(r => r.id === c.other);
    const seg = []; if (run && run.path) { const q = run.path; let bi = 0, bd = 1e9; q.forEach((a, i) => { const d = Math.hypot(a[0] - p.x, a[1] - p.y); if (d < bd) { bd = d; bi = i; } }); seg.push(p.x, p.y, p.z + 1.2, q[bi][0], q[bi][1], q[bi][2] ?? L.terrainZ); for (let i = 0; i + 1 < q.length; i++) seg.push(q[i][0], q[i][1], (q[i][2] ?? L.terrainZ) + 0.05, q[i + 1][0], q[i + 1][1], (q[i + 1][2] ?? L.terrainZ) + 0.05); }
    else { const th = app.svc && app.svc.thingFor && app.svc.thingFor(c.other); let tx = p.x, ty = p.y, tz = p.z; if (th && th.obj) { const b = new THREE.Box3().setFromObject(th.obj).getCenter(new THREE.Vector3()); tx = b.x; ty = b.y; tz = b.z; } else if (app.houseBox && /house|roof|building/.test(c.otherKind + c.other)) { const b = app.houseBox.getCenter(new THREE.Vector3()); tx = b.x; ty = b.y; tz = b.z; } seg.push(p.x, p.y, p.z + 1.2, tx, ty, tz); }
    glow.geometry.dispose(); const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3)); glow.geometry = g; glow.visible = true; app.requestRender(); return c;
  }

  // ---- picking: a ray against the plants' crowns and the terrain; the hover label and the click on a plant
  const rc = new THREE.Raycaster(), ndc = new THREE.Vector2(), el = app.renderer.domElement;
  function groundT(ray) {
    const o = ray.origin, d = ray.direction; if (d.z >= -1e-4 && o.z > 4) return null;
    let tt = 0, prev = o.z - h(o.x, o.y), pt = 0; if (prev < 0) return null;
    for (let i = 0; i < 700 && tt < 420; i++) { const st = cl(prev * 0.5, 0.15, 3); pt = tt; tt += st; const z = o.z + d.z * tt - h(o.x + d.x * tt, o.y + d.y * tt); if (z < 0) { let a = pt, b = tt; for (let k = 0; k < 14; k++) { const m = (a + b) / 2; if (o.z + d.z * m - h(o.x + d.x * m, o.y + d.y * m) < 0) b = m; else a = m; } return (a + b) / 2; } prev = z; }
    return null;
  }
  function plantT(ray) {
    let best = null;
    for (const s of L.plants()) {
      const pr = L.plantRaw(s.id), e = pr.crownEllipsoid, ax = e.radiusXY * s.kc, az = e.radiusZ * s.kh, cz = s.z + (e.cz - pr.z) * s.kh;
      const ox = (ray.origin.x - s.x) / ax, oy = (ray.origin.y - s.y) / ax, oz = (ray.origin.z - cz) / az, dx = ray.direction.x / ax, dy = ray.direction.y / ax, dz = ray.direction.z / az;
      const a = dx * dx + dy * dy + dz * dz, b = ox * dx + oy * dy + oz * dz, k = ox * ox + oy * oy + oz * oz - 1, disc = b * b - a * k; if (disc <= 0) continue;
      const tt = (-b - Math.sqrt(disc)) / a; if (tt > 0 && (!best || tt < best.t)) best = { t: tt, id: s.id };
    }
    return best;
  }
  function pickRay(ray) {
    const g = groundT(ray), p = plantT(ray); let hb = null; try { rc.ray.copy(ray); const hh = rc.intersectObject(app.house, true).filter(x => x.object.visible)[0]; hb = hh ? hh.distance : null; } catch { /* no house */ }
    const tg = g == null ? 1e9 : g, tp = p ? p.t : 1e9, th = hb == null ? 1e9 : hb;
    if (th < Math.min(tg, tp)) return null;
    if (p && tp <= tg) return { kind: 'plant', id: p.id, t: tp };
    if (g == null) return null;
    const x = ray.origin.x + ray.direction.x * g, y = ray.origin.y + ray.direction.y * g;
    return { kind: 'ground', x, y, z: h(x, y), cover: L.coverAt(x, y), soil: L.soilAt(x, y), label: L.label(x, y), t: g };
  }
  function pickAt(cx, cy) { const r = el.getBoundingClientRect(); ndc.set((cx - r.left) / r.width * 2 - 1, -((cy - r.top) / r.height * 2 - 1)); app.camera.updateMatrixWorld(true); rc.setFromCamera(ndc, app.camera); return pickRay(rc.ray.clone()); }
  const tip = document.createElement('div'); tip.id = 'landTip'; tip.style.cssText = 'position:fixed;z-index:30;pointer-events:none;display:none;padding:3px 8px;border-radius:6px;font:12px/1.3 system-ui,sans-serif;background:rgba(20,24,28,.88);color:#fff;white-space:nowrap'; document.body.appendChild(tip);
  let raf = 0, last = null;
  const hoverOn = () => { const S = L.get(); return (S.covers || S.soil || S.roots) && app.mode !== 'walk' && !app.landHoverOff; };
  el.addEventListener('pointermove', e => { if (!hoverOn() || e.buttons) { if (tip.style.display !== 'none') tip.style.display = 'none'; return; } last = e; if (raf) return; raf = requestAnimationFrame(() => { raf = 0; const p = pickAt(last.clientX, last.clientY); if (!p) { tip.style.display = 'none'; return; } tip.textContent = p.kind === 'plant' ? plantLine(p.id) : p.label; tip.style.display = p.label || p.kind === 'plant' ? 'block' : 'none'; tip.style.left = (last.clientX + 14) + 'px'; tip.style.top = (last.clientY + 14) + 'px'; }); });
  el.addEventListener('pointerleave', () => { tip.style.display = 'none'; });
  let down = null; el.addEventListener('pointerdown', e => { down = [e.clientX, e.clientY]; tip.style.display = 'none'; });
  el.addEventListener('click', e => { if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 || app.mode === 'walk') return; const p = pickAt(e.clientX, e.clientY); if (p && p.kind === 'plant') L.selectPlant(p.id); });
  const plantLine = id => { const s = L.plant(id); return `${L.speciesName(s.species)} · ${s.heightM.toFixed(1)} m`; };

  Object.assign(L, {
    // the rain garden's wet look (cover kind 3 darkened in the ground shader): rain-live.js sets it while the east downpipes discharge into it and as it dries
    setRainGardenWet: v => { v = Math.min(1, Math.max(0, +v || 0)); if (Math.abs(v - GROUND_UNI.uRainWet.value) < 0.02 && !(v === 0 && GROUND_UNI.uRainWet.value > 0)) return; GROUND_UNI.uRainWet.value = v; app.requestRender(); }, rainGardenWet: () => GROUND_UNI.uRainWet.value,
    houseBase: () => ({ plinth: base.plinth, porches: base.porches, mesh: !!base.mesh }), view: { root, terrain: gm, contours, cones, plates, area, rings, glow, uniforms: GROUND_UNI, stats, rebuildRoots, sync }, highlight, pickAt, pickRay, groundT,
    info: () => ({ terrainVertices: geo.attributes.position.count, terrainTriangles: geo.index.count / 3, drawCalls: { terrain: 1, contours: contours.visible ? 1 : 0, roots: [cones, plates, area, rings].filter(m => m.visible).length }, roots: { visible: cones.visible, volumeM3: stats.volumes }, contours: contours.visible, glow: glowId, groundTransparent: gm.material.transparent }) });
  app.requestRender();
  return L.view;
}
