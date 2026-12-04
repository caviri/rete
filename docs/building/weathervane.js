// A weathervane on the ridge of the house: a rooster on an arrow that turns into the wind, over four fixed arms with the cardinal
// letters (set to true north, which is not the model's +Y). Decoration: it is not an element of the graph and cannot be selected.
//   app.weathervane = { spot, group, direction() -> {bearingDeg, vector}, state() -> {wind, windFromDeg, animating, letters, visible} }
// The arrow points to where the wind comes FROM (the weather source's wind direction); with no weather source it stands in the
// breeze the trees sway in and points to the west. It moves only while the scenery animates; otherwise it is posed and still.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { app } from './app.js';
import { lang } from './i18n.js';

export const VANE_SPOT = [3.0, 5.0];   // model metres, on the ridge (it runs along x at y 5), over the west part of the house: clear of the mast on the east gable, the chimney and the vent stack
const ROD = 0.95, ARMS_Z = 0.52, ARM = 0.3;
const LETTERS = { en: ['N', 'E', 'S', 'W'], es: ['N', 'E', 'S', 'O'], de: ['N', 'O', 'S', 'W'] };   // north, east, south, west
const cl = (v, a, b) => Math.min(b, Math.max(a, v));

// the roof slabs (IFC "Dach-1", "Dach-2"): the vane stands on them and goes with them
export const isRoofSlab = guid => { const n = app.nodeByGuid && app.nodeByGuid.get(guid); return !!(n && n.c === 'IfcSlab' && /^Dach/.test(n.l || '')); };
function ridge(x, y) {
  // the roof at the spot: the two roof slabs meet exactly on the ridge line, so a ray straight down there passes between them (onto the ridge purlin under them); rays 6 cm to
  // either side meet the slabs, and the higher of the two is the top of the roof at the ridge (its z and the slab's guid: the vane goes with the roof); the house box's top if nothing answers
  let best = null;
  try {
    for (const dy of [-0.06, 0.06]) {
      const rc = new THREE.Raycaster(new THREE.Vector3(x, y + dy, 60), new THREE.Vector3(0, 0, -1), 0, 80);
      rc.camera = app.camera;   // the house holds the dead-thing sprites: a ray against a sprite needs the camera (else three logs an error)
      for (const h of rc.intersectObject(app.house, true)) {
        let o = h.object, guid = null; while (o && !guid) { guid = o.userData && o.userData.guid; o = o.parent; }
        if (guid && isRoofSlab(guid)) { if (!best || h.point.z > best.z) best = { z: h.point.z, guid }; break; }
      }
    }
  } catch { /* fall through */ }
  return best || { z: app.houseBox ? app.houseBox.max.z : 5.6, guid: null };
}

function rooster() {
  // a silhouette in the plane of the arrow: x along the arrow (the beak forward), y up; metres
  const P = [[-0.20, 0.10], [-0.24, 0.20], [-0.22, 0.30], [-0.16, 0.34], [-0.14, 0.26], [-0.10, 0.30], [-0.08, 0.22], [-0.03, 0.17],
    [0.03, 0.18], [0.07, 0.26], [0.08, 0.32], [0.07, 0.36], [0.10, 0.34], [0.11, 0.37], [0.135, 0.34], [0.15, 0.36], [0.16, 0.32],
    [0.17, 0.30], [0.21, 0.285], [0.17, 0.27], [0.165, 0.235], [0.15, 0.25], [0.15, 0.20], [0.13, 0.12], [0.08, 0.07],
    [0.05, 0.06], [0.05, 0.0], [0.02, 0.0], [0.02, 0.055], [-0.02, 0.055], [-0.02, 0.0], [-0.05, 0.0], [-0.05, 0.06], [-0.10, 0.07], [-0.16, 0.08]];
  const s = new THREE.Shape(); s.moveTo(P[0][0], P[0][1]); for (let i = 1; i < P.length; i++) s.lineTo(P[i][0], P[i][1]); s.closePath();
  return s;
}
const poly = pts => { const s = new THREE.Shape(); s.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]); s.closePath(); return s; };
// a flat cut-out standing upright: the shape's y becomes the model's z, its thickness is across the wind
const upright = (shape, depth = 0.008) => new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false }).rotateX(Math.PI / 2).translate(0, depth / 2, 0);

// the four letters in one texture (cells of 64 px side by side), so the plates are one mesh
function lettersTexture(chs) {
  const cv = document.createElement('canvas'); cv.width = 256; cv.height = 64;
  const g = cv.getContext('2d'); g.clearRect(0, 0, 256, 64); g.fillStyle = '#e2b84a'; g.font = '700 54px Georgia, "Times New Roman", serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  chs.forEach((ch, i) => g.fillText(ch, 32 + 64 * i, 35));
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 4; return tex;
}
// one geometry from several (the parts of one material): fewer draw calls (5 for the whole vane)
const merge = list => mergeGeometries(list.map(g => (g.index ? g.toNonIndexed() : g)).map(g => { for (const k of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(k)) g.deleteAttribute(k); g.clearGroups(); return g; }), false);

export function initWeathervane() {
  if (app.weathervane) return app.weathervane;
  if (!app.house) return null;
  { const g = app.land && app.land.garden ? app.land.garden() : null, i = g && g.byId.weathervane; if (i && isFinite(i.x) && isFinite(i.y)) { VANE_SPOT[0] = i.x; VANE_SPOT[1] = i.y; } }   // the land data's garden section (2026-12-04) names the spot on the ridge
  const [px, py] = VANE_SPOT, group = new THREE.Group(); group.name = 'weathervane';
  const seat = ridge(px, py); group.position.set(px, py, seat.z - 0.02);
  // shown while the roof element it stands on is shown (the Roof toggle, the slab class, the storey filter, "Hide this element"), and while the scenery is on
  const hostVisible = () => { if (!seat.guid) return !app.house || app.house.visible !== false; for (let o = app.meshByGuid && app.meshByGuid.get(seat.guid); o; o = o.parent) if (o.visible === false) return false; return true; };
  const iron = new THREE.MeshStandardMaterial({ color: '#2b2c30', roughness: 0.55, metalness: 0.6 });
  const copper = new THREE.MeshStandardMaterial({ color: '#b87333', roughness: 0.42, metalness: 0.7 });
  const add = (geo, mat, parent = group) => { const m = new THREE.Mesh(geo, mat); m.castShadow = true; m.name = 'weathervanePart'; m.raycast = () => {}; parent.add(m); return m; };

  // ---- fixed: a saddle on the ridge, the rod, a ball, the four arms with their letters. They are in one group turned to true north (the saddle, the rod and the ball are
  // round about the rod, so they turn with it unseen): the iron, the copper and the four letter plates are one mesh each ----
  const north = () => ((app.sun && app.sun.site && app.sun.site.northAzimuthDeg) || 0);
  const angleOf = bearing => { const th = (bearing + north()) * Math.PI / 180; return Math.atan2(Math.cos(th), Math.sin(th)); };   // a true bearing as a model angle from +x
  const letters = LETTERS[lang] || LETTERS.en, compass = new THREE.Group(); group.add(compass);
  const ironFixed = [new THREE.CylinderGeometry(0.05, 0.09, 0.08, 12).rotateX(Math.PI / 2).translate(0, 0, 0.04), new THREE.CylinderGeometry(0.011, 0.014, ROD, 8).rotateX(Math.PI / 2).translate(0, 0, ROD / 2)];
  const plates = [];
  for (let i = 0; i < 4; i++) {   // arm i points to the bearing i x 90 degrees: inside the compass group, a quarter turn clockwise each (the group's rotation is the angle of north)
    const a = -i * Math.PI / 2;
    ironFixed.push(new THREE.CylinderGeometry(0.006, 0.006, ARM, 6).rotateZ(Math.PI / 2).translate(ARM / 2, 0, ARMS_Z).rotateZ(a));
    const pl = new THREE.PlaneGeometry(0.12, 0.12), uv = pl.attributes.uv; for (let k = 0; k < uv.count; k++) uv.setX(k, (i + uv.getX(k)) / 4);   // the cell of its letter in the texture
    plates.push(pl.rotateX(Math.PI / 2).translate(ARM + 0.05, 0, ARMS_Z).rotateZ(a));
  }
  add(merge(ironFixed), iron, compass);
  add(new THREE.SphereGeometry(0.045, 14, 10).translate(0, 0, ARMS_Z + 0.16), copper, compass);
  const plateMat = new THREE.MeshStandardMaterial({ map: lettersTexture(letters), transparent: false, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.5, metalness: 0.5 });
  const plate = new THREE.Mesh(merge(plates), plateMat); plate.name = 'weathervaneLetter'; plate.raycast = () => {}; compass.add(plate);
  const setArms = () => { compass.rotation.z = angleOf(0); };
  setArms();

  // ---- turning: the arrow and the rooster on it (the iron parts one mesh, the copper rooster one) ----
  const turn = new THREE.Group(); turn.position.z = ROD; group.add(turn);
  add(merge([new THREE.BoxGeometry(0.62, 0.012, 0.012),
    upright(poly([[0.42, 0.0], [0.30, 0.055], [0.30, -0.055]])),                                  // the head: it points into the wind
    upright(poly([[-0.43, 0.085], [-0.29, 0.0], [-0.43, -0.085], [-0.37, 0.0]])),                 // the tail fin: the wind pushes it round
    new THREE.CylinderGeometry(0.02, 0.02, 0.03, 10).rotateX(Math.PI / 2)]), iron, turn);        // the bearing
  add(upright(rooster()).translate(-0.02, 0, 0.006), copper, turn);
  app.scene.add(group);

  // ---- the wind ----
  const animOk = () => { const sc = app.scenery && app.scenery.get && app.scenery.get(); let red = false; try { red = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { /* none */ } return !!(sc && sc.on && sc.animate && !sc.still && sc.wind > 0) && !red && !document.hidden; };
  let from = 270, wind = 0, shown = null, T = 0, off = null;   // from: the true bearing the wind comes from
  function read() {
    const w = app.weather, on = w && w.active && w.active(); let now = null; if (on) { try { now = w.now(); } catch { now = null; } }
    const sc = app.scenery && app.scenery.get && app.scenery.get();
    wind = now ? now.wind : (sc && sc.on && sc.wind > 0 ? sc.wind * 8 : 0);
    if (now && Number.isFinite(now.windDir)) from = now.windDir;
  }
  function pose(dt) {
    const want = angleOf(from);
    if (shown == null || !dt) shown = want;
    else if (wind > 0.3) { let d = want - shown; d = Math.atan2(Math.sin(d), Math.cos(d)); shown += d * Math.min(1, dt * (0.6 + wind * 0.25)); }   // a calm leaves it where it stood
    const k = cl(wind / 10, 0, 1);
    const hunt = dt && wind > 0.3 ? (0.22 - 0.14 * k) * (Math.sin(T * 1.1) * 0.6 + Math.sin(T * 2.7 + 0.9) * 0.4) : 0;   // it hunts about the wind: more in a light one
    turn.rotation.z = shown + hunt;
  }
  function sync() {
    const was = group.visible, z0 = turn.rotation.z;
    group.visible = hostVisible() && (!app.scenery || !app.scenery.on || app.scenery.on());
    setArms(); read(); pose(0);
    if (group.visible !== was || Math.abs(turn.rotation.z - z0) > 1e-6) app.requestRender();   // an event that changes nothing of it draws nothing
    if (group.visible && animOk() && wind > 0.3 && !off) off = app.addTicker(dt => { const d = Math.max(0, dt); T += d; read(); pose(d); if (!(group.visible && animOk() && wind > 0.3)) { off = null; return false; } }, { fps: 20 });
  }
  for (const ev of ['weather', 'time', 'site', 'scenery', 'ready', 'visibility', 'reset']) app.on(ev, sync);
  document.addEventListener('visibilitychange', sync);
  sync();
  app.weathervane = {
    spot: VANE_SPOT.slice(), group,
    // the garden item (land data `garden`, id 'weathervane'): the envelope of the fixed and the turning parts (the arrow is 0.85 m long and turns), and the roof slab it stands on
    item: () => ({ id: 'weathervane', kind: 'weathervane', x: VANE_SPOT[0], y: VANE_SPOT[1], z: group.position.z, host: seat.guid, box: [VANE_SPOT[0] - 0.43, VANE_SPOT[1] - 0.43, group.position.z, VANE_SPOT[0] + 0.43, VANE_SPOT[1] + 0.43, group.position.z + ROD + 0.37].map(v => +v.toFixed(3)),
      params: { rodHeightM: ROD, armLengthM: ARM, arrowLengthM: 0.85 } }),
    // where the arrow points: the true bearing the wind comes from, and the same as a model vector
    direction: () => ({ bearingDeg: ((from % 360) + 360) % 360, vector: [Math.cos(turn.rotation.z), Math.sin(turn.rotation.z)] }),
    state: () => ({ wind, windFromDeg: from, animating: !!off, letters: letters.slice(), visible: group.visible, z: group.position.z, host: seat.guid, roofZ: seat.z,
      // the model direction each letter's arm points to (N, E, S, W): north is the site's true north, not the model's +Y
      arms: [0, 1, 2, 3].map(i => { const a = compass.rotation.z - i * Math.PI / 2; return [+Math.cos(a).toFixed(4), +Math.sin(a).toFixed(4)]; }), meshes: (() => { let n = 0; group.traverse(o => { if (o.isMesh) n++; }); return n; })() }),
  };
  return app.weathervane;
}
