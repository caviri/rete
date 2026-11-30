// The two round gable windows of the gallery (data 2026-12-03: `roundWindows`, and `openings[]` with `operation: centre-pivot-round`, `pivotAxis`, `stateAxes`, `rotation`, `sash`,
// `freeAreaByState`). Before 2026-12-03 the data called them fixed; the IFC defines no operation for them. They are centre-pivot windows: the SASH (a frame ring of radius 0.425 m, the glass and
// the glazing bars) turns about the horizontal axis along y through the centre of the opening at mid-thickness of the gable wall, inside the FIXED RING of the frame (inner radius 0.44 m, 1.5 cm
// clearance all round). The top edge swings into the room and the bottom edge out by 0.425 sin(angle); closed 0, tilted 15 degrees, open 60 degrees. The outer trim collar and the cladding of the
// facade (facade.js) start at the opening's own radius, 0.50 m, so the turning sash never reaches them: its projection on the wall plane is an ellipse with the semi-axes 0.425 and 0.425 cos(angle).
// What is here:
//   isRound(od), roundSpec(od)    the data of one window as numbers (the angles by state, the sign, the radii, the free areas)
//   ringGeometry, sashGeometry    the fixed ring and the parts of the sash in the coordinates states.js articulateRound() uses (the IFC mesh of the two windows has a sash ring that
//                                 overlaps its frame in radius, so it cannot turn as it is: the ring is redrawn at the data's radii; the IFC glass and its glazing bars turn with the new sash ring)
//   initRoundWindows()            app.roundWindows = { list(), has(guid), state(guid), angle(guid), targetAngle(guid), angleOf(guid, state), sign(guid), axis(guid), freeArea(guid, state?),
//                                 set(guid, state), spec(guid), objects(guid), clearance(guid, deg) } and the inspector rows (the angle and the free area now)
// The state itself is the page's own state store (states.js: registerStateful with the values of the data's state-window), so the context menu, the inspector, the first-person click, WebMCP,
// reset and the scenarios reach it like any window; the pose (rotation about the axis, eased, drawn from the leaf of the batch) is states.js too.
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';

const V3 = THREE.Vector3, rad = d => d * Math.PI / 180;

// a round window of the data that this module can draw: the wall is a gable (its thin axis is x) and the axis lies along y
export const isRound = od => !!(od && od.operation === 'centre-pivot-round' && Array.isArray(od.centre) && od.pivotAxis && Array.isArray(od.pivotAxis.direction) && Array.isArray(od.box)
  && od.box[1][0] - od.box[0][0] < 0.4 && Math.abs(od.pivotAxis.direction[1]) > 0.99);

export function roundSpec(od) {
  const s = od.sash || {}, g = (app.systems && app.systems.roundWindows && app.systems.roundWindows.geometry) || {};
  const angles = {}, signs = {}, sa = od.stateAxes || {}, sign0 = (od.rotation && od.rotation.rotationSign) || 1;
  for (const st of od.states || Object.keys(sa)) { const a = sa[st]; angles[st] = a && a.angleDeg != null ? a.angleDeg : (od.stateAngles || {})[st] || 0; signs[st] = a && a.rotationSign ? a.rotationSign : sign0; }
  const hc = app.HOUSE_CENTER, cx = od.centre[0];
  return {
    guid: od.guid, label: od.label, centre: new V3(...od.centre), axis: new V3(...od.pivotAxis.direction).normalize(), openR: od.radiusM != null ? od.radiusM : (g.openingRadiusM || 0.5),
    sashR: s.radiusM != null ? s.radiusM : (od.sashRadiusM || g.sashRadiusM || 0.425), ringIn: s.ringInnerRadiusM != null ? s.ringInnerRadiusM : (od.ringInnerRadiusM || g.ringInnerRadiusM || 0.44),
    thick: s.thicknessM != null ? s.thicknessM : (g.sashThicknessM || 0.07), sign: sign0, signs, angles, max: od.maxAngle || Math.max(0, ...Object.values(angles)), freeArea: od.freeAreaByState || {},
    states: (od.states || Object.keys(angles)).slice(), inSide: hc && hc.x != null ? (hc.x > cx ? 1 : -1) : (cx < 6 ? 1 : -1),   // +1: the room is on the +x side of the wall
  };
}

const finish = g => { g = g.index ? g.toNonIndexed() : g; g.deleteAttribute('uv'); g.clearGroups(); return g; };
// a ring (an annulus) with its axis along x, between x0 and x1, centred on (0, 0, 0)
function annulus(rIn, rOut, x0, x1, seg = 72) {
  const sh = new THREE.Shape(); sh.absarc(0, 0, rOut, 0, Math.PI * 2, false); const h = new THREE.Path(); h.absarc(0, 0, rIn, 0, Math.PI * 2, true); sh.holes.push(h);
  const g = new THREE.ExtrudeGeometry(sh, { depth: x1 - x0, bevelEnabled: false, curveSegments: seg });   // along local z: z -> x after the turn about y
  g.rotateY(Math.PI / 2); g.translate(x0, 0, 0); return finish(g);
}
// the fixed ring of the frame, in WORLD coordinates (the frame mesh of the element has no transform): inner radius ringIn, outer radius the opening's, as deep as the IFC frame (x0..x1 in the world)
export function ringGeometry(spec, x0, x1) { const g = annulus(spec.ringIn, spec.openR, x0 - spec.centre.x, x1 - spec.centre.x); g.translate(spec.centre.x, spec.centre.y, spec.centre.z); return g; }
// the sash ring (from the glass to its radius, 7 cm thick about the axis) and the handle on its room face at the bottom, relative to the centre (the pivot)
export function sashGeometry(spec, glassR) {
  const ring = annulus(glassR, spec.sashR, -spec.thick / 2, spec.thick / 2);
  const hg = new THREE.BoxGeometry(0.022, 0.1, 0.02); hg.translate(spec.inSide * (spec.thick / 2 + 0.011), 0, -(spec.sashR + glassR) / 2);
  return { ring, handle: finish(hg) };
}

export function initRoundWindows() {
  const list = ((app.systems && app.systems.openings) || []).filter(isRound); if (!list.length || app.roundWindows) return app.roundWindows || null;
  const byGuid = new Map(list.map(o => [o.guid, o]));
  const art = guid => app.openables().find(o => o.guid === guid && o.round) || null;
  const specOf = guid => { const a = art(guid); return a ? a.round : null; };
  const state = guid => app.getState(guid);
  const angleOf = (guid, st) => { const s = specOf(guid); return s ? (s.angles[st] || 0) : 0; };
  const api = {
    list: () => list.map(o => o.guid), has: guid => byGuid.has(guid), state, spec: specOf,
    angle: guid => { const a = art(guid); return a ? a.cur.r : 0; },                                  // the angle the sash has now (degrees, 0 to the open angle; the turn about the axis is sign x angle)
    targetAngle: guid => angleOf(guid, state(guid)), angleOf, sign: guid => { const s = specOf(guid); return s ? s.sign : 0; },
    axis: guid => { const s = specOf(guid); return s ? { point: s.centre.clone(), dir: s.axis.clone() } : null; },
    freeArea: (guid, st) => { const s = specOf(guid); return s ? (s.freeArea[st || state(guid)] || 0) : 0; },   // m2, the data's effective area (Cd 0.6 x pi r2 x (1 - cos a))
    set: (guid, st, opts) => app.setState(guid, st, opts),
    objects: guid => { const a = art(guid); if (!a) return null; const parts = {}; a.group.traverse(o => { if (o.isMesh && o.userData.part) parts[o.userData.part] = o; }); return { group: a.group, pivot: a.leaves[0].pOpen, parts }; },
    // the largest distance from the centre, in the plane of the wall, that any vertex of the sash reaches at an angle (metres): the sash is clear of the fixed ring and of the collar when this stays below their radii
    clearance(guid, deg) {
      const a = art(guid); if (!a) return null; const s = a.round, pv = a.leaves[0].pOpen, keep = pv.rotation.y; pv.rotation.y = rad(s.sign * deg); pv.updateMatrixWorld(true);
      let r = 0; const v = new V3();
      pv.traverse(o => { if (!o.isMesh) return; const P = o.geometry.attributes.position; for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i).applyMatrix4(o.matrixWorld); r = Math.max(r, Math.hypot(v.y - s.centre.y, v.z - s.centre.z)); } });
      pv.rotation.y = keep; pv.updateMatrixWorld(true); return { maxRadius: r, ringInner: s.ringIn, collarInner: s.openR };
    },
  };
  app.roundWindows = api;
  // the rows of the inspector: the angle and the free area of the state
  app.registerInfo(thing => {
    const guid = thing && (thing.id || (thing.node && thing.node.n)); if (!thing || thing.kind !== 'element' || !byGuid.has(guid)) return null;
    const st = state(guid), box = document.createElement('div');
    const row = (k, v) => { const r = document.createElement('div'); r.className = 'kv'; const b = document.createElement('b'); b.textContent = k + ' '; r.appendChild(b); r.appendChild(document.createTextNode(v)); return r; };
    box.appendChild(row(t('Opening angle:'), api.angleOf(guid, st) + '°'));
    box.appendChild(row(t('Free area:'), api.freeArea(guid, st).toFixed(3) + ' m²'));
    return box;
  });
  return api;
}
