// A minimap in the bottom left corner of the 3D view: a small plan of the house on a 2D canvas (no second WebGL view, no 3D frame asked for)
// that shows where the viewer is: a marker with a view cone in first person and in fly mode, the camera's ground position in orbit.
//
// What it draws (all from data the page already has)
//   walls, railings, the stair   the house graph's elements of the shown storey (their meshes' boxes: walls are axis-aligned boxes)
//   rooms                        app.systems.rooms (polygon, storey) when the services file is there, else the rectangles of the room volumes
//   doors and windows            app.systems.openings (box, hinge, swing, state) as gaps in the wall with a leaf; an open door is drawn open
//                                (app.getState), without the services file the door and window elements of the graph
//   plot, path, outdoor things   systems.site.plot (faint edge), the stone path of the scenery, the outdoor devices as dots while a services layer
//                                that has any is visible (energy layer, other layers by their own colour)
//   north and scale              an arrow to true north (the compass's rule) and a scale bar
//   the viewer                   marker + cone (field of view of the camera); outside the map: an arrow at the edge and the distance
//   selection                    the selected room or element in the selection colour
//
// API (app.minimap, event 'minimap' when what the map says changes: room, storey, heading, shown, collapsed, heading up, zoom)
//   show(bool) visible() enabled()   the Display panel's switch; visible() is false when the layout is the four views (the plan pane shows it there)
//   collapse(bool)         a small icon button instead of the map
//   setHeadingUp(bool)     the map turns with the viewer (north up otherwise: true north is up)
//   setStorey(n)           the storey shown in orbit (first person and fly follow the viewer's storey)
//   setZoom('house'|'plot')  the wheel does the same
//   toPoint(x, y)          model metres -> {x, y} in CSS px of the canvas (the map as drawn last)
//   labels()               the room names drawn last, as boxes in canvas px {x, y, w, h, guid}
//   info()                 {x, y, storey, room, roomId, headingDeg (from true north, clockwise), compass (a word), mode, zoom, headingUp, collapsed,
//                           marker {x, y} (canvas px, unclamped), coneDeg (screen angle of the cone, clockwise from up), mapRotationDeg, edge (the marker is outside the map)}
// Clicking a point goes there: first person teleports to the nearest free spot (the heading stays), fly moves, orbit moves the orbit target
// with the page's soft camera move (the viewing direction stays). A click on a room's name selects the room.
import * as THREE from 'three';
import { app } from './app.js';
import { t } from './i18n.js';
import { ui, saveUi, isNarrow, isMedium } from './shared.js';
import { roomName, storeyName, colOf } from './classes.js';

const CSS = `
#minimap{position:absolute;left:12px;bottom:10px;z-index:8;width:var(--mm-w,180px);box-sizing:border-box;background:var(--overlay);backdrop-filter:blur(6px);border:1px solid var(--line);
  border-radius:var(--r3,10px);color:var(--ink);font-size:11px;line-height:1.2;user-select:none;-webkit-user-select:none;touch-action:none}
#minimap:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
#minimap[hidden]{display:none}
#minimap .mm-head{display:flex;align-items:center;gap:2px;height:24px;padding:0 3px 0 4px;border-bottom:1px solid var(--line)}
#minimap .mm-sp{flex:1}
#minimap .mm-st{display:inline-flex;gap:2px}
#minimap button{display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 4px;margin:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--ink2);font:inherit;font-size:11px;font-weight:600;cursor:pointer}
#minimap button:hover{background:var(--s3);color:var(--ink)}
#minimap button[aria-pressed="true"]{background:var(--accent-weak);border-color:var(--accent);color:var(--ink)}
#minimap button[aria-disabled="true"]{opacity:.45;cursor:default}
#minimap button svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
#minimap canvas{display:block;cursor:crosshair;border-radius:0 0 calc(var(--r3,10px) - 1px) calc(var(--r3,10px) - 1px)}
#minimap .mm-open{display:none;width:34px;height:34px}
#minimap.col{width:34px;height:34px;background:var(--overlay)}
#minimap.col .mm-head,#minimap.col canvas{display:none}
#minimap.col .mm-open{display:inline-flex;border-radius:var(--r3,10px)}
#minimap .mm-open svg{width:18px;height:18px}
body[data-layout="quad"] #minimap{display:none}
@media (min-width:641px){body.mm-on #legend{bottom:calc(10px + var(--mm-h,162px) + 8px)}}
@media (pointer:coarse){
  body.walking #minimap{bottom:auto;top:108px;left:14px}
  body.flying #minimap{bottom:auto;top:66px;left:12px}
}
@media (pointer:coarse) and (max-width:640px){body.walking #minimap{top:88px}}
`;
const ICON = {
  head: '<svg viewBox="0 0 16 16"><path d="M8 1.5 12 13 8 10.6 4 13Z"/></svg>',
  zoom: '<svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2 14 14M5.2 7h3.6M7 5.2v3.6"/></svg>',
  collapse: '<svg viewBox="0 0 16 16"><path d="M3.5 8h9"/></svg>',
  map: '<svg viewBox="0 0 16 16"><path d="M2 3.5 6 2v10.5L2 14ZM6 2l4 1.5V14L6 12.5ZM10 3.5 14 2v10.5L10 14Z"/></svg>',
};
const DIRS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
const NICE = [1, 2, 5, 10, 20, 50, 100];
const TAU = Math.PI * 2, deg = r => r * 180 / Math.PI, rad = d => d * Math.PI / 180;

let root, cv, ctx, textEl, W = 180, H = 136, dpr = 1;
let inited = false, G = null, frame = null, last = null, labels = [], sel = null;
let on = true, collapsed = false, headingUp = false, zoom = 'house', manualStorey = 0, shownStorey = 0;
let lastKey = '', lastEv = '', textAt = 0, textTimer = 0, lastText = '', cols = null, colsKey = '';
const _d = new THREE.Vector3(), _u = new THREE.Vector3();

const pref = () => ui.minimap || (ui.minimap = {});
const save = () => { const p = pref(); p.on = on; p.collapsed = collapsed; p.headingUp = headingUp; p.zoom = zoom; saveUi(); };
const quad = () => document.body.dataset.layout === 'quad';
const visible = () => on && !quad();

// ---------------------------------------------------------------- the data
const rectPoly = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const boxXY = o => { const b = new THREE.Box3().setFromObject(o); return b.isEmpty() ? null : { x0: b.min.x, y0: b.min.y, x1: b.max.x, y1: b.max.y, z0: b.min.z, z1: b.max.z }; };
const levels = () => (app.graph && app.graph.storeys ? app.graph.storeys.map(s => +s.el) : [0]);
// the placed instruments as plan points with their storey (the highest floor level at most 0.3 m above them); none until the tools have started
const placedDots = () => { let l = []; try { l = app.tools && app.tools.placed ? app.tools.placed() : []; } catch { l = []; } const lv = levels(); return l.filter(p => p.point).map(p => { let st = 0; lv.forEach((e, i) => { if (p.point[2] >= e - 0.3) st = i; }); return { id: p.id, x: p.point[0], y: p.point[1], st }; }); };
function storeyAtZ(z) { const el = levels(); let s = 0; for (let i = 0; i < el.length; i++) if (z >= el[i] - 0.05) s = i; return s; }
const inPoly = (x, y, p) => { let c = false; for (let i = 0, j = p.length - 1; i < p.length; j = i++) if ((p[i][1] > y) !== (p[j][1] > y) && x < (p[j][0] - p[i][0]) * (y - p[i][1]) / (p[j][1] - p[i][1]) + p[i][0]) c = !c; return c; };
const centroid = p => { let a = 0, cx = 0, cy = 0; for (let i = 0; i < p.length; i++) { const [x0, y0] = p[i], [x1, y1] = p[(i + 1) % p.length], f = x0 * y1 - x1 * y0; a += f; cx += (x0 + x1) * f; cy += (y0 + y1) * f; } if (Math.abs(a) < 1e-9) return p[0]; return [cx / (3 * a), cy / (3 * a)]; };
const polyBox = p => ({ x0: Math.min(...p.map(q => q[0])), x1: Math.max(...p.map(q => q[0])), y0: Math.min(...p.map(q => q[1])), y1: Math.max(...p.map(q => q[1])) });

function build() {
  const g = app.graph, sys = app.systems;
  const out = { storeys: levels().length, walls: [], rails: [], stairs: [], rooms: [], openings: [], outdoor: [], plot: null, path: null, foot: null };
  const foot = { x0: 1e9, y0: 1e9, x1: -1e9, y1: -1e9 };
  for (const n of g.nodes) {
    const m = app.meshByGuid.get(n.n); if (!m) continue;
    if (n.c === 'IfcWallStandardCase') { const b = boxXY(m); if (b) { out.walls.push({ ...b, st: n.st }); foot.x0 = Math.min(foot.x0, b.x0); foot.y0 = Math.min(foot.y0, b.y0); foot.x1 = Math.max(foot.x1, b.x1); foot.y1 = Math.max(foot.y1, b.y1); } }
    else if (n.c === 'IfcRailing') { const b = boxXY(m); if (b) out.rails.push({ ...b, st: n.st }); }
    else if (n.c === 'IfcStair') { const b = boxXY(m); if (b) out.stairs.push({ ...b, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, r: Math.max(b.x1 - b.x0, b.y1 - b.y0) / 2, st: n.st }); }
  }
  if (foot.x0 > foot.x1) { const hb = app.houseBox; Object.assign(foot, hb ? { x0: hb.min.x, y0: hb.min.y, x1: hb.max.x, y1: hb.max.y } : { x0: 0, y0: 0, x1: 12, y1: 10 }); }
  out.foot = foot;
  // rooms: the services file's polygons, else the rectangles of the room volumes
  const sr = sys && Array.isArray(sys.rooms) ? sys.rooms.filter(r => Array.isArray(r.polygon) && r.polygon.length >= 3) : [];
  if (sr.length) for (const r of sr) out.rooms.push({ guid: r.guid, label: r.label, st: r.storey, poly: r.polygon, c: centroid(r.polygon), box: polyBox(r.polygon), z0: r.z0, z1: r.z1 });
  else for (const r of app.roomByGuid.values()) { const b = r.box, p = rectPoly(b.min.x, b.min.y, b.max.x, b.max.y); out.rooms.push({ guid: r.guid, label: r.label, st: r.storey, poly: p, c: centroid(p), box: polyBox(p), z0: b.min.z, z1: b.max.z }); }
  // the designed cellar (data 2026-12-07, `basement`): storey -1 = ONE room under the whole footprint with its walls, the columns and the beams (as a hint: the downstand beams are drawn
  // dashed), the retaining walls of the outside stair and its flight, the door
  const bs = sys && sys.basement;
  if (bs && Array.isArray(bs.elements) && Array.isArray(bs.rooms)) {
    out.cellar = true; const fz = bs.storey ? bs.storey.floorZ : -3.04; out.cols = []; out.beams = [];
    for (const e of bs.elements) {
      const b = e.box, r = { x0: b[0], y0: b[1], x1: b[3], y1: b[4], st: -1 };
      if ((e.kind === 'wall' || e.kind === 'stair-wall') && b[2] < fz + 0.5 && b[5] > fz + 0.5) out.walls.push(r);   // not the lintel over the door, not the sill under it
      else if (e.kind === 'column') out.cols.push(r);
      else if (e.kind === 'beam') out.beams.push(r);
    }
    for (const r of bs.rooms) out.rooms.push({ guid: r.id, label: r.label, st: -1, poly: r.polygon, c: centroid(r.polygon), box: polyBox(r.polygon), z0: r.z0, z1: r.z1 });
    const es = bs.exteriorStair; if (es) { const l = es.landing, hd = es.head; out.cellarStair = { x0: l.x1, x1: hd.x, y0: es.y0, y1: es.y1, n: es.risers, landing: [l.x0, es.y0, l.x1, es.y1] }; }
    if (bs.door && bs.door.opening) { const o = bs.door.opening.rect; out.cellarDoor = { x0: o[0], y0: o[1], x1: o[2], y1: o[3], hinge: bs.door.hinge && bs.door.hinge.axis[0], leaf: bs.door.leaf && bs.door.leaf.box }; }
  }
  // doors and windows
  const ops = sys && Array.isArray(sys.openings) ? sys.openings.filter(o => o.box) : [];
  if (ops.length) for (const o of ops) out.openings.push({ id: o.guid, kind: o.kind, ext: !!o.exterior, st: o.storey, x0: o.box[0][0], y0: o.box[0][1], x1: o.box[1][0], y1: o.box[1][1], hinge: o.hinge, closed: o.closed, swing: o.swing, w: o.leafWidth || o.width || 0.9, op: o.operation, state: o.state, roof: !!o.roof, plan: o.planProjection || null });
  else for (const n of g.nodes) if (n.c === 'IfcDoor' || n.c === 'IfcWindow') { const m = app.meshByGuid.get(n.n), b = m && boxXY(m); if (b) out.openings.push({ id: n.n, kind: n.c === 'IfcDoor' ? 'door' : 'window', st: n.st, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, w: Math.max(b.x1 - b.x0, b.y1 - b.y0) }); }
  // the plot, as the services file says it (the page's own plot is wider: it holds the scenery's fence)
  const pl = sys && sys.site && sys.site.plot;
  out.plot = pl && pl.x1 > pl.x0 ? { x0: pl.x0, y0: pl.y0, x1: pl.x1, y1: pl.y1 } : (app.plot ? { ...app.plot } : { x0: foot.x0 - 14, y0: foot.y0 - 12, x1: foot.x1 + 14, y1: foot.y1 + 12 });
  // the stone path of the scenery (scenery.js layout(): from the front door out, a gentle bend, to the plot edge)
  const doors = out.openings.filter(o => o.kind === 'door' && o.ext);
  const front = doors.find(o => /haus/i.test(app.nodeByGuid.get(o.id) ? app.nodeByGuid.get(o.id).l : '')) || doors[0];
  if (front) {
    const fx = front.hinge ? front.hinge[0] : (front.x0 + front.x1) / 2, fy = front.hinge ? front.hinge[1] : (front.y0 + front.y1) / 2;
    const cx = (foot.x0 + foot.x1) / 2, cy = (foot.y0 + foot.y1) / 2, dx = fx - cx, dy = fy - cy;
    let ox = 0, oy = 0; if (Math.abs(dx) / (foot.x1 - foot.x0) > Math.abs(dy) / (foot.y1 - foot.y0)) ox = Math.sign(dx) || 1; else oy = Math.sign(dy) || 1;
    const P = out.plot, ex = ox < 0 ? P.x0 : ox > 0 ? P.x1 : fx, ey = oy < 0 ? P.y0 : oy > 0 ? P.y1 : fy;
    const p0 = [fx + ox * 0.3, fy + oy * 0.3], p1 = [fx + ox * 7 + oy * 1.8, fy + oy * 7 - ox * 1.8], p2 = [ex + oy * 3, ey - ox * 3];
    out.path = [p0, p1, p2];
  }
  out.stones = null;   // the façade's stones: read on first draw after the façade has started (it starts after the map)
  // outdoor things of the services file: devices that stand outside the walls
  if (sys && Array.isArray(sys.nodes)) {
    const col = new Map((sys.systems || []).map(s => [s.id, s.color]));
    for (const n of sys.nodes) if (n.p && (n.p[0] < foot.x0 - 0.25 || n.p[0] > foot.x1 + 0.25 || n.p[1] < foot.y0 - 0.25 || n.p[1] > foot.y1 + 0.25)) out.outdoor.push({ id: n.id, x: n.p[0], y: n.p[1], system: n.system, color: col.get(n.system) || '#8895aa', label: n.label });
  }
  return out;
}

// ---------------------------------------------------------------- north, the frame (the map's transform)
function north() {
  const s = app.sun ? app.sun.site : null;
  let n = (s && s.trueNorth) || (app.systems && app.systems.site && app.systems.site.trueNorth) || [0, 1];
  const l = Math.hypot(n[0], n[1]) || 1; return { x: n[0] / l, y: n[1] / l };
}
function extent() {
  if (zoom === 'plot') return G.plot;
  const f = G.foot, m = 0.6; return { x0: f.x0 - m, y0: f.y0 - m, x1: f.x1 + m, y1: f.y1 + m };
}
function makeFrame(head) {
  const N = north(), up = headingUp && head ? head : N, right = { x: up.y, y: -up.x };
  const e = extent(), pad = 6, bot = 0;
  const aw = W - 2 * pad, ah = H - 2 * pad - bot;
  const cs = [[e.x0, e.y0], [e.x1, e.y0], [e.x1, e.y1], [e.x0, e.y1]];
  let s;
  const r0 = cs.map(c => c[0] * right.x + c[1] * right.y), u0 = cs.map(c => c[0] * up.x + c[1] * up.y);
  const ex = (e.x0 + e.x1) / 2, ey = (e.y0 + e.y1) / 2;
  if (headingUp && head) {   // fixed scale: the circle round the extent, so the map does not breathe while it turns
    const R = Math.hypot(e.x1 - e.x0, e.y1 - e.y0) / 2; s = Math.min(aw, ah) / (2 * R);
    return { up, right, s, rc: ex * right.x + ey * right.y, uc: ex * up.x + ey * up.y, N, cy: (pad + ah / 2) };
  }
  const rw = Math.max(...r0) - Math.min(...r0), uh = Math.max(...u0) - Math.min(...u0);
  s = Math.min(aw / rw, ah / uh);
  return { up, right, s, rc: (Math.max(...r0) + Math.min(...r0)) / 2, uc: (Math.max(...u0) + Math.min(...u0)) / 2, N, cy: pad + ah / 2 };
}
const P = (x, y) => { const f = frame; return [W / 2 + (x * f.right.x + y * f.right.y - f.rc) * f.s, f.cy - (x * f.up.x + y * f.up.y - f.uc) * f.s]; };
const unP = (px, py) => { const f = frame, r = f.rc + (px - W / 2) / f.s, u = f.uc - (py - f.cy) / f.s; return [r * f.right.x + u * f.up.x, r * f.right.y + u * f.up.y]; };

// ---------------------------------------------------------------- the viewer
function viewer() {
  const c = app.camera, p = c.position;
  c.getWorldDirection(_d);
  let hx = _d.x, hy = _d.y;
  if (Math.hypot(hx, hy) < 0.35) { _u.set(0, 1, 0).applyQuaternion(c.quaternion); hx = _u.x; hy = _u.y; }   // looking steeply down: screen up leads (the compass does the same)
  const l = Math.hypot(hx, hy) || 1; hx /= l; hy /= l;
  const v = { x: p.x, y: p.y, z: p.z, h: { x: hx, y: hy }, mode: 'orbit', storey: manualStorey, roomId: null, room: null, fov: c.fov, aspect: c.aspect };
  const wk = app.mode === 'walk' && app.walk && !app.walk.stub ? app.walk.info() : null;
  if (wk && wk.active) { v.mode = 'walk'; v.storey = wk.storey; v.roomId = wk.roomId || null; v.roomLabel = wk.room; }
  else if (app.mode === 'fly' && app.fly && app.fly.active) { v.mode = 'fly'; v.storey = storeyAtZ(p.z); v.roomId = roomAt(p.x, p.y, p.z, v.storey); }
  else v.roomId = roomAt(p.x, p.y, p.z, storeyAtZ(p.z));
  if (v.roomId) { const r = G.rooms.find(q => q.guid === v.roomId); v.room = r ? roomName(r.guid, r.label) : (v.roomLabel ? roomName(v.roomId, v.roomLabel) : null); }
  return v;
}
function roomAt(x, y, z, st) {
  for (const r of G.rooms) if (r.st === st && x >= r.box.x0 && x <= r.box.x1 && y >= r.box.y0 && y <= r.box.y1 && inPoly(x, y, r.poly) && (r.z0 == null || (z >= r.z0 - 0.2 && z <= r.z1 + 0.2))) return r.guid;
  return null;
}
const azimuth = h => { const N = north(), E = { x: N.y, y: -N.x }; return (deg(Math.atan2(h.x * E.x + h.y * E.y, h.x * N.x + h.y * N.y)) + 360) % 360; };
const dirWord = az => t(DIRS[Math.round(az / 45) % 8]);
const storeyLabel = i => storeyName(i, app.graph.storeys[i] ? app.graph.storeys[i].l : String(i));
function sentence(v, az) {
  const dir = dirWord(az);
  if (v.mode !== 'orbit') return v.room ? t('You are in {room}, {storey}, facing {dir}', { room: v.room, storey: storeyLabel(v.storey), dir }) : t('You are outside the house, facing {dir}', { dir });
  const f = G.foot, d = Math.round(Math.hypot(v.x - (f.x0 + f.x1) / 2, v.y - (f.y0 + f.y1) / 2));
  return t('The camera is {dist} from the house, looking {dir}', { dist: ui.units === 'imperial' ? Math.round(d * 3.28084) + ' ft' : d + ' m', dir });
}

// ---------------------------------------------------------------- drawing
function colours() {
  const key = document.documentElement.dataset.theme || 'dark';
  if (cols && colsKey === key) return cols;
  const cs = getComputedStyle(document.documentElement), tok = (n, d) => (cs.getPropertyValue(n).trim() || d);
  const light = key === 'light';
  colsKey = key;
  cols = { ink: tok('--ink', '#e7ecf3'), ink2: tok('--ink2', '#bac5d4'), dim: tok('--dim', '#94a2b6'), accent: tok('--accent', '#5aa9ff'), line: tok('--line2', '#3d495c'), sel: tok('--c-sel', '#ff6b5b'),
    wall: light ? '#3f4c60' : '#aab6c8', door: light ? '#b5622f' : colOf('IfcDoor'), win: light ? '#1f78b4' : colOf('IfcWindow'), stone: light ? '#a39a88' : '#7d7868', fill: light ? '#1b2a44' : '#c8d6ee', white: light ? '#fff' : '#0d1117', north: '#ff6b5b' };
  return cols;
}
function poly(pts, close = true) { ctx.beginPath(); pts.forEach((q, i) => { const [x, y] = P(q[0], q[1]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); if (close) ctx.closePath(); }
const rectPts = (x0, y0, x1, y1) => rectPoly(x0, y0, x1, y1);
function stateOf(o) { let s; try { s = app.getState ? app.getState(o.id) : undefined; } catch { s = undefined; } return s ?? o.state ?? 'closed'; }
function energyOutdoorOn() {
  if (!app.svc || !app.svc.layerState) return null;
  try { const vis = new Set(app.svc.layerState().filter(l => l.visible).map(l => l.id)); return vis.size ? vis : null; } catch { return null; }
}

function draw(v) {
  const C = colours(), st = shownStorey, f = frame;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
  labels = [];
  // walls and railings, then the gaps of the openings
  ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = C.wall;
  for (const w of G.walls) if (w.st === st) { poly(rectPts(w.x0, w.y0, w.x1, w.y1)); ctx.fill(); }
  ctx.strokeStyle = C.wall; ctx.lineWidth = 1.4; ctx.lineCap = 'butt';
  for (const r of G.rails) if (r.st === st) { const hz = (r.x1 - r.x0) >= (r.y1 - r.y0); const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2; poly(hz ? [[r.x0, cy], [r.x1, cy]] : [[cx, r.y0], [cx, r.y1]], false); ctx.stroke(); }
  ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = '#000';
  const gaps = G.openings.filter(o => o.st === st && !o.roof);   // a roof window is no gap in a wall: drawn below as a dashed rectangle
  for (const o of gaps) { const hz = (o.x1 - o.x0) >= (o.y1 - o.y0), cx = (o.x0 + o.x1) / 2, cy = (o.y0 + o.y1) / 2, a = 0.17; poly(hz ? rectPts(o.x0, cy - a, o.x1, cy + a) : rectPts(cx - a, o.y0, cx + a, o.y1)); ctx.fill(); }
  // behind everything: the plot, the path, the rooms
  ctx.globalCompositeOperation = 'destination-over';
  const cur = v.roomId;
  for (const r of G.rooms) if (r.st === st) { poly(r.poly); ctx.globalAlpha = r.guid === cur ? 0.32 : 0.1; ctx.fillStyle = r.guid === cur ? C.accent : C.fill; ctx.fill(); }
  ctx.globalAlpha = 1;
  if (app.land && app.land.get && app.land.get().contours && app.land.data) {   // the land layer: contour lines of the terrain (every 0.25 m), the lower ones fainter, behind the plot and the path
    for (const ln of app.land.data.terrain.contours.inner.lines) {
      ctx.beginPath(); let pen = false;
      for (let i = 0; i + 1 < ln.pts.length; i += 2) { const x = ln.pts[i] / 100, y = ln.pts[i + 1] / 100, q = P(x, y); const jump = i > 0 && Math.hypot(x - ln.pts[i - 2] / 100, y - ln.pts[i - 1] / 100) > 8; if (!pen || jump) ctx.moveTo(q[0], q[1]); else ctx.lineTo(q[0], q[1]); pen = true; }
      ctx.strokeStyle = ln.z < app.land.terrainZ - 0.01 ? C.accent : C.dim; ctx.globalAlpha = Math.abs(ln.z - app.land.terrainZ) < 0.01 ? 0.9 : 0.5; ctx.lineWidth = 0.8; ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  // the façade's stone path round the house and its stepping stones (facade.js path(): the stones as they lie), on the ground floor
  if (st === 0 && !G.stones && app.facade && app.facade.path) { try { G.stones = app.facade.path().stones.map(s => s.verts); } catch { G.stones = null; } }
  if (st === 0 && G.stones) { ctx.fillStyle = C.stone; ctx.globalAlpha = 0.55; for (const s of G.stones) { poly(s); ctx.fill(); } ctx.globalAlpha = 1; }
  if (G.path) { poly(G.path, false); ctx.strokeStyle = C.stone; ctx.globalAlpha = 0.5; ctx.lineWidth = Math.max(2, 1.3 * f.s); ctx.lineJoin = 'round'; ctx.lineCap = 'round'; ctx.stroke(); ctx.globalAlpha = 1; ctx.lineCap = 'butt'; }
  const pl = G.plot; poly(rectPts(pl.x0, pl.y0, pl.x1, pl.y1)); ctx.setLineDash([3, 3]); ctx.strokeStyle = C.dim; ctx.globalAlpha = 0.55; ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  // the stair
  if (G.cellar && st === -1) {   // the supports (columns solid, the beams dashed) and the door of the cellar
    ctx.fillStyle = C.ink2; ctx.globalAlpha = 0.75; for (const c of G.cols) { poly(rectPts(c.x0, c.y0, c.x1, c.y1)); ctx.fill(); }
    ctx.setLineDash([3, 2]); ctx.strokeStyle = C.ink2; ctx.globalAlpha = 0.6; ctx.lineWidth = 1; for (const b of G.beams) { poly(rectPts(b.x0, b.y0, b.x1, b.y1)); ctx.stroke(); } ctx.setLineDash([]); ctx.globalAlpha = 1;
    if (G.cellarDoor) { const d = G.cellarDoor; ctx.strokeStyle = C.door; ctx.lineWidth = 2; poly([[d.x0, d.y0], [d.x0, d.y1]], false); ctx.stroke(); }
  }
  if (G.cellarStair && (st === -1 || st === 0)) { const s = G.cellarStair; ctx.strokeStyle = C.ink2; ctx.globalAlpha = st === -1 ? 0.9 : 0.5; ctx.lineWidth = 1; poly(rectPts(s.x0, s.y0, s.x1, s.y1)); ctx.stroke(); poly(rectPts(...s.landing)); ctx.stroke(); for (let k = 1; k < s.n - 1; k++) { const x = s.x0 + (s.x1 - s.x0) * k / (s.n - 1); poly([[x, s.y0], [x, s.y1]], false); ctx.stroke(); } ctx.globalAlpha = 1; }   // the outside stair: the landing and the 14 treads (at the ground floor too: it is outside, always there)
  for (const s of G.stairs) { const [x, y] = P(s.cx, s.cy), r = Math.max(3, s.r * f.s); ctx.strokeStyle = C.ink2; ctx.globalAlpha = s.st === st ? 0.9 : 0.4; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke(); for (let k = 0; k < 8; k++) { const a = k * TAU / 8; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(a) * r, y + Math.sin(a) * r); ctx.stroke(); } ctx.globalAlpha = 1; }
  // doors and windows
  for (const o of gaps) {
    const hz = (o.x1 - o.x0) >= (o.y1 - o.y0), cx = (o.x0 + o.x1) / 2, cy = (o.y0 + o.y1) / 2, s = stateOf(o);
    if (o.kind === 'window') {
      ctx.strokeStyle = C.win; ctx.lineWidth = s === 'closed' ? 1.6 : 2.2; if (s !== 'closed') ctx.setLineDash([2.5, 1.5]);
      poly(hz ? [[o.x0, cy], [o.x1, cy]] : [[cx, o.y0], [cx, o.y1]], false); ctx.stroke(); ctx.setLineDash([]); continue;
    }
    ctx.strokeStyle = C.door; ctx.lineWidth = 1.5;
    if (o.op === 'sliding') { const a = 0.07; poly(hz ? [[o.x0, cy - a], [cx + 0.05, cy - a]] : [[cx - a, o.y0], [cx - a, cy + 0.05]], false); ctx.stroke(); poly(hz ? [[cx - 0.05, cy + a], [o.x1, cy + a]] : [[cx + a, cy - 0.05], [cx + a, o.y1]], false); ctx.stroke(); continue; }
    if (o.hinge && o.closed && o.swing) {
      const h = o.hinge, w = o.w, cl = o.closed, sw = o.swing, open = s === 'open';
      const end = open ? [h[0] + sw[0] * w, h[1] + sw[1] * w] : [h[0] + cl[0] * w, h[1] + cl[1] * w];
      poly([[h[0], h[1]], end], false); ctx.stroke();
      const arc = []; for (let k = 0; k <= 8; k++) { const q = k / 8, dx = cl[0] * (1 - q) + sw[0] * q, dy = cl[1] * (1 - q) + sw[1] * q, l = Math.hypot(dx, dy) || 1; arc.push([h[0] + dx / l * w, h[1] + dy / l * w]); }
      ctx.globalAlpha = open ? 0.7 : 0.35; ctx.lineWidth = 0.9; poly(arc, false); ctx.stroke(); ctx.globalAlpha = 1;
    } else { poly(hz ? [[o.x0, cy], [o.x1, cy]] : [[cx, o.y0], [cx, o.y1]], false); ctx.stroke(); }
  }
  // a roof window: its plan footprint (the rough opening) as a dashed rectangle with the sash's axis across it; solid when closed
  for (const o of G.openings.filter(q => q.st === st && q.roof)) {
    const pp = o.plan && o.plan.length ? o.plan : null, xs = pp ? pp.map(p => p[0]) : [o.x0, o.x1], ys = pp ? pp.map(p => p[1]) : [o.y0, o.y1], s = stateOf(o);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys), cy = (y0 + y1) / 2;
    ctx.strokeStyle = C.win; ctx.lineWidth = 1.5; if (s !== 'closed') ctx.setLineDash([3, 2]); else ctx.setLineDash([]);
    poly(rectPts(x0, y0, x1, y1)); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 0.18; ctx.fillStyle = C.win; ctx.fill(); ctx.globalAlpha = 1;
    const rwd = app.systems && app.systems.roofWindow, topHung = !!(rwd && rwd.hingeAxis), upY = o.closed && o.closed[1] > 0 ? y1 : y0;   // plan direction up the slope = the top edge
    if (topHung) { ctx.lineWidth = 1; ctx.setLineDash([2, 2]); poly([[x0, cy], [x1, cy]], false); ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 3; poly([[x0, upY], [x1, upY]], false); ctx.stroke(); ctx.lineWidth = 1; }   // top-hung with a cleaning pivot: the hinge along the top edge (solid, thick), the centre pivot dotted
    else { ctx.lineWidth = 1; poly([[x0, cy], [x1, cy]], false); ctx.stroke(); }
  }
  // outdoor things (only on the ground floor, only while a services layer is shown)
  const lay = st === 0 ? energyOutdoorOn() : null;
  if (lay) for (const d of G.outdoor) { if (!lay.has(d.system)) continue; const [x, y] = P(d.x, d.y); ctx.fillStyle = d.color; ctx.globalAlpha = 0.95; ctx.beginPath(); ctx.arc(x, y, 2.4, 0, TAU); ctx.fill(); ctx.globalAlpha = 1; ctx.strokeStyle = C.white; ctx.lineWidth = 0.8; ctx.stroke(); }
  // the instruments stuck on surfaces (placed-tools.js), on the storey of their height: a small diamond each
  for (const q of placedDots()) { if (q.st !== st) continue; const [x, y] = P(q.x, q.y); ctx.fillStyle = C.accent; ctx.strokeStyle = C.white; ctx.lineWidth = 0.9; ctx.beginPath(); ctx.moveTo(x, y - 3.4); ctx.lineTo(x + 3.4, y); ctx.lineTo(x, y + 3.4); ctx.lineTo(x - 3.4, y); ctx.closePath(); ctx.fill(); ctx.stroke(); }
  // the selection
  if (sel) {
    ctx.strokeStyle = C.sel; ctx.lineWidth = 1.8;
    if (sel.poly && sel.st === st) { poly(sel.poly); ctx.stroke(); ctx.globalAlpha = 0.12; ctx.fillStyle = C.sel; ctx.fill(); ctx.globalAlpha = 1; }
    else if (sel.box && sel.st === st) { const b = sel.box, [x, y] = P((b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2); if (Math.max(b.x1 - b.x0, b.y1 - b.y0) * f.s > 6) { poly(rectPts(b.x0, b.y0, b.x1, b.y1)); ctx.stroke(); } else { ctx.beginPath(); ctx.arc(x, y, 5, 0, TAU); ctx.stroke(); } }
  }
  // room names where they fit
  ctx.font = '600 9px system-ui,-apple-system,"Segoe UI",sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const r of G.rooms.filter(q => q.st === st).sort((a, b) => ((b.box.x1 - b.box.x0) * (b.box.y1 - b.box.y0)) - ((a.box.x1 - a.box.x0) * (a.box.y1 - a.box.y0)))) {
    let name = roomName(r.guid, r.label) || ''; if (!name) continue;
    const dim = Math.min(r.box.x1 - r.box.x0, r.box.y1 - r.box.y0) * f.s; if (dim < 14) continue;
    let [x, y] = P(r.c[0], r.c[1]); const room = { w: dim * 1.6 + 6 };
    { const m = P(v.x, v.y); if (r.guid === cur && Math.hypot(m[0] - x, m[1] - y) < 11) y += 12; }
    let w = ctx.measureText(name).width;
    while (w > room.w && name.length > 4) { name = name.slice(0, -2) + '…'; name = name.replace(/……$/, '…'); w = ctx.measureText(name).width; if (name.length <= 4) break; }
    if (w > room.w + 4 || x - w / 2 < 1 || x + w / 2 > W - 1) continue;
    const box = { x: x - w / 2 - 1, y: y - 6, w: w + 2, h: 12, guid: r.guid };
    if (labels.some(q => box.x < q.x + q.w && box.x + box.w > q.x && box.y < q.y + q.h && box.y + box.h > q.y)) continue;
    labels.push(box);
    ctx.fillStyle = r.guid === cur ? C.accent : C.ink; ctx.globalAlpha = r.guid === cur ? 1 : 0.85; ctx.fillText(name, x, y); ctx.globalAlpha = 1;
  }
  // the viewer
  const mk = P(v.x, v.y), pad = 12, ox = mk[0] < pad || mk[0] > W - pad, oy = mk[1] < pad || mk[1] > f.cy * 2 - pad + 0;
  const out = mk[0] < 4 || mk[0] > W - 4 || mk[1] < 4 || mk[1] > H - 4;
  const hs = P(v.x + v.h.x, v.y + v.h.y), ha = Math.atan2(hs[1] - mk[1], hs[0] - mk[0]);   // screen angle of the heading (canvas: y down)
  const coneDeg = (deg(ha) + 90 + 360) % 360;
  if (!out) {
    const half = Math.max(rad(18), Math.min(rad(65), Math.atan(Math.tan(rad(v.fov) / 2) * (v.aspect || 1.5)))), L = v.mode === 'orbit' ? 28 : 38;
    ctx.fillStyle = C.accent; ctx.globalAlpha = 0.36; ctx.beginPath(); ctx.moveTo(mk[0], mk[1]); ctx.arc(mk[0], mk[1], L, ha - half, ha + half); ctx.closePath(); ctx.fill(); ctx.globalAlpha = 1;
    ctx.strokeStyle = C.accent; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(mk[0] + Math.cos(ha - half) * L, mk[1] + Math.sin(ha - half) * L); ctx.lineTo(mk[0], mk[1]); ctx.lineTo(mk[0] + Math.cos(ha + half) * L, mk[1] + Math.sin(ha + half) * L); ctx.stroke();
    ctx.fillStyle = C.accent; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(mk[0], mk[1], 4.4, 0, TAU); ctx.fill(); ctx.stroke();
  } else {
    // outside the map: an arrow at the edge towards it, and the distance
    const cx = W / 2, cy = f.cy, dx = mk[0] - cx, dy = mk[1] - cy, m = 11, k = Math.min((W / 2 - m) / (Math.abs(dx) || 1e-6), (H / 2 - m - 8) / (Math.abs(dy) || 1e-6));
    const ax = cx + dx * k, ay = cy + dy * k, an = Math.atan2(dy, dx);
    ctx.save(); ctx.translate(ax, ay); ctx.rotate(an); ctx.fillStyle = C.accent; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(8, 0); ctx.lineTo(-4, -5.5); ctx.lineTo(-1.5, 0); ctx.lineTo(-4, 5.5); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
    const e = G.foot, dm = Math.round(Math.hypot(v.x - (e.x0 + e.x1) / 2, v.y - (e.y0 + e.y1) / 2)), txt = ui.units === 'imperial' ? Math.round(dm * 3.28084) + ' ft' : dm + ' m';
    ctx.font = '600 9px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tx = Math.max(16, Math.min(W - 16, ax - Math.cos(an) * 18)), ty = Math.max(8, Math.min(H - 18, ay - Math.sin(an) * 12));
    ctx.lineWidth = 3; ctx.strokeStyle = C.white; ctx.strokeText(txt, tx, ty); ctx.fillStyle = C.accent; ctx.fillText(txt, tx, ty);
  }
  // the orbit target
  if (v.mode === 'orbit' && app.controls) { const T = app.controls.target, [x, y] = P(T.x, T.y); if (x > 2 && x < W - 2 && y > 2 && y < H - 2) { ctx.strokeStyle = C.accent; ctx.globalAlpha = 0.8; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(x, y, 3, 0, TAU); ctx.stroke(); ctx.globalAlpha = 1; } }
  ctx.restore();
  // north arrow (top right) and scale bar (bottom right)
  { const nx = W - 14, ny = 15, a = Math.atan2(-(f.N.x * f.up.x + f.N.y * f.up.y), f.N.x * f.right.x + f.N.y * f.right.y); // screen angle of north (y down)
    ctx.save(); ctx.translate(nx, ny); ctx.fillStyle = C.white; ctx.globalAlpha = 0.75; ctx.beginPath(); ctx.arc(0, 0, 12, 0, TAU); ctx.fill(); ctx.globalAlpha = 1; ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.stroke();
    ctx.rotate(a + Math.PI / 2); ctx.fillStyle = C.north; ctx.beginPath(); ctx.moveTo(0, -10); ctx.lineTo(3.6, 1.5); ctx.lineTo(0, -0.5); ctx.lineTo(-3.6, 1.5); ctx.closePath(); ctx.fill();
    ctx.fillStyle = C.dim; ctx.beginPath(); ctx.moveTo(0, 9); ctx.lineTo(3.2, 1.5); ctx.lineTo(0, -0.5); ctx.lineTo(-3.2, 1.5); ctx.closePath(); ctx.fill(); ctx.restore();
    ctx.font = '700 8px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = C.ink; ctx.fillText(t('N'), nx - 18, ny); }
  { const target = 46 / f.s; let m = NICE[0]; for (const n of NICE) if (n <= target) m = n;
    const len = m * f.s, x1 = W - 8, x0 = x1 - len, y = H - 8, imp = ui.units === 'imperial';
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.4; ctx.beginPath(); ctx.moveTo(x0, y - 3); ctx.lineTo(x0, y); ctx.lineTo(x1, y); ctx.lineTo(x1, y - 3); ctx.stroke();
    ctx.font = '600 9px system-ui,sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom'; ctx.fillStyle = C.ink; ctx.fillText(imp ? Math.round(m * 3.28084) + ' ft' : m + ' m', x1, y - 3.5); }
  return { marker: { x: mk[0], y: mk[1] }, coneDeg, out };
}

// ---------------------------------------------------------------- update (cheap dirty check, never asks for a frame)
function size() {
  const med = isMedium();
  W = med ? 140 : 180; H = med ? 112 : 136; dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = W + 'px'; cv.style.height = H + 'px';
  root.style.setProperty('--mm-w', W + 'px');
}
function sync(force) {
  if (!inited || !G) return;
  const vis = visible();
  document.body.classList.toggle('mm-on', vis);
  if (root.hidden === vis) root.hidden = !vis;
  if (!vis) return;
  if (collapsed) { if (force) { root.classList.add('col'); document.body.style.setProperty('--mm-h', '34px'); } }
  const v = viewer();
  shownStorey = v.mode === 'orbit' ? manualStorey : v.storey;
  const az = azimuth(v.h);
  const key = [v.mode, v.x.toFixed(2), v.y.toFixed(2), Math.round(az * 2), shownStorey, v.roomId, headingUp, zoom, W, dpr, colsKey, collapsed, v.mode === 'orbit' && app.controls ? app.controls.target.x.toFixed(1) + app.controls.target.y.toFixed(1) : ''].join('|');
  if (!force && key === lastKey) return;
  lastKey = key;
  const sentenceText = sentence(v, az);
  if (collapsed) {   // nothing to draw, only the words
    frame = frame || makeFrame(null); last = { v, az, marker: null, coneDeg: 0, out: true, text: sentenceText }; speak(sentenceText); announce(v, az); return;
  }
  frame = makeFrame(headingUp ? v.h : null);
  const r = draw(v);
  last = { v, az, marker: r.marker, coneDeg: r.coneDeg, out: r.out, text: sentenceText };
  head(v);
  speak(sentenceText); announce(v, az);
}
function head(v) {
  root.querySelectorAll('[data-s]').forEach(b => { const i = +b.dataset.s; b.setAttribute('aria-pressed', String(i === shownStorey)); b.setAttribute('aria-disabled', String(v.mode !== 'orbit')); b.hidden = i < 0 ? !G.cellar : i >= (G.storeys || 1); });
  const hb = root.querySelector('[data-a="head"]'); hb.setAttribute('aria-pressed', String(headingUp));
  root.querySelector('[data-a="zoom"]').setAttribute('aria-pressed', String(zoom === 'plot'));
}
// the text alternative: aria-live polite, at most about once a second (a trailing update catches the last words)
function speak(txt) {
  if (txt === lastText) return;
  const now = performance.now();
  clearTimeout(textTimer);
  const put = () => { lastText = txt; textEl.textContent = txt; textAt = performance.now(); root.title = txt; };
  if (now - textAt > 1000) put(); else textTimer = setTimeout(put, 1000 - (now - textAt));
}
function announce(v, az) {
  const ev = [v.mode, v.roomId, shownStorey, Math.round(az / 45) % 8, headingUp, zoom, collapsed, visible()].join('|');
  if (ev === lastEv) return; lastEv = ev;
  app.emit('minimap', info());
}
function info() {
  if (!G) return null;
  const l = last, v = l ? l.v : viewer(), az = l ? l.az : azimuth(v.h);
  return { x: +v.x.toFixed(2), y: +v.y.toFixed(2), storey: shownStorey, room: v.room, roomId: v.roomId || null, headingDeg: Math.round(az * 10) / 10, compass: dirWord(az), mode: v.mode, zoom, headingUp, collapsed, visible: visible(),
    marker: l && l.marker ? { x: l.marker.x, y: l.marker.y } : null, coneDeg: l ? Math.round(l.coneDeg * 10) / 10 : null, mapRotationDeg: frame ? Math.round(deg(Math.atan2(frame.up.x * frame.N.y - frame.up.y * frame.N.x, frame.up.x * frame.N.x + frame.up.y * frame.N.y)) * 10) / 10 : 0,
    edge: !!(l && l.out), text: l ? l.text : '' };
}

// ---------------------------------------------------------------- going there
async function goTo(px, py) {
  if (!frame) return;
  const [x, y] = unP(px, py), v = viewer();
  if (v.mode === 'walk') {
    const w = app.walk; if (!w || w.stub || (w.state && w.state.climbing)) return;
    const p = (await w.findFree(x, y, shownStorey)) || [x, y]; w.teleport(p[0], p[1], { storey: shownStorey }); app.requestRender('3d');
  } else if (v.mode === 'fly') {
    app.fly.enter({ position: [x, y, v.z] });
  } else if (app.controls && app.animateCam) {
    const T = app.controls.target, el = levels()[shownStorey] ?? 0, tz = Math.abs(T.z - el) < 4 ? T.z : el + 1.2;
    const nt = new THREE.Vector3(x, y, storeyAtZ(T.z) === shownStorey ? T.z : tz), shift = nt.clone().sub(T);
    app.animateCam(app.camera.position.clone().add(shift), nt);
  }
}

// ---------------------------------------------------------------- selection
function setSel(e) {
  sel = null;
  if (e && e.id) {
    const r = G.rooms.find(q => q.guid === e.id);
    if (r) sel = { poly: r.poly, st: r.st };
    else {
      const o = e.object || app.meshByGuid.get(e.id), b = o ? boxXY(o) : null;
      if (b) sel = { box: b, st: storeyAtZ((b.z0 + b.z1) / 2) };
      else { const n = app.nodeByGuid.get(e.id); if (n) sel = null; }
    }
    if (sel && app.mode === 'orbit' && sel.st !== manualStorey && sel.st < (G.storeys || 1)) manualStorey = sel.st;
  }
  sync(true);
}

// ---------------------------------------------------------------- start
function mount() {
  const st = document.createElement('style'); st.id = 'minimapCss'; st.textContent = CSS; document.head.appendChild(st);
  root = document.createElement('div'); root.id = 'minimap'; root.tabIndex = 0; root.setAttribute('role', 'region'); root.setAttribute('aria-label', t('Minimap'));
  const stBtn = i => `<button type="button" data-s="${i}" aria-pressed="false" aria-label="${t('Show floor {n}', { n: i })}" title="${t('Show floor {n}', { n: i })}">${i}</button>`;
  root.innerHTML = `<div class="mm-head"><span class="mm-st" role="group" aria-label="${t('Floor')}">${stBtn(-1)}${stBtn(0)}${stBtn(1)}</span><span class="mm-sp"></span>
    <button type="button" data-a="zoom" aria-pressed="false" title="${t('Zoom between the house and the plot')}" aria-label="${t('Zoom between the house and the plot')}">${ICON.zoom}</button>
    <button type="button" data-a="head" aria-pressed="false" title="${t('Heading up: the map turns with the view')}" aria-label="${t('Heading up: the map turns with the view')}">${ICON.head}</button>
    <button type="button" data-a="collapse" title="${t('Collapse the minimap')}" aria-label="${t('Collapse the minimap')}">${ICON.collapse}</button></div>
    <canvas aria-hidden="true" title="${t('Click a point to go there. Scroll to zoom the map.')}"></canvas>
    <button type="button" class="mm-open" data-a="open" title="${t('Open the minimap')}" aria-label="${t('Open the minimap')}">${ICON.map}</button>
    <p class="sr" aria-live="polite"></p>`;
  document.getElementById('stage').appendChild(root);
  cv = root.querySelector('canvas'); ctx = cv.getContext('2d'); textEl = root.querySelector('.sr');
  size();
  // the page's own handlers (orbit, picking, walk) must not see what happens on the map
  for (const ev of ['pointerdown', 'pointerup', 'pointermove', 'click', 'dblclick', 'contextmenu', 'touchstart', 'touchend', 'mousedown']) root.addEventListener(ev, e => e.stopPropagation());
  root.addEventListener('wheel', e => { e.preventDefault(); e.stopPropagation(); if (collapsed) return; setZoom(e.deltaY < 0 ? 'house' : 'plot'); }, { passive: false });
  root.addEventListener('keydown', e => { if (e.target !== root) return; if (e.key === '+' || e.key === '=') { setZoom('house'); e.preventDefault(); } else if (e.key === '-') { setZoom('plot'); e.preventDefault(); } else if (e.key === 'Enter' && collapsed) { setCollapsed(false); e.preventDefault(); } });
  root.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b) {
      if (b.dataset.s != null) { if (b.getAttribute('aria-disabled') !== 'true') setStorey(+b.dataset.s); }
      else if (b.dataset.a === 'zoom') setZoom(zoom === 'house' ? 'plot' : 'house');
      else if (b.dataset.a === 'head') setHeadingUp(!headingUp);
      else if (b.dataset.a === 'collapse') setCollapsed(true);
      else if (b.dataset.a === 'open') setCollapsed(false);
      return;
    }
    if (e.target !== cv) return;
    const r = cv.getBoundingClientRect(), px = (e.clientX - r.left) * (W / r.width), py = (e.clientY - r.top) * (H / r.height);
    const hit = labels.find(q => px >= q.x && px <= q.x + q.w && py >= q.y && py <= q.y + q.h);
    if (hit) { try { app.select(hit.guid); } catch (err) { console.warn('[minimap] select failed', err); } return; }
    goTo(px, py).catch(err => console.warn('[minimap] go failed', err));
  });
  cv.addEventListener('pointermove', e => { const r = cv.getBoundingClientRect(), px = (e.clientX - r.left) * (W / r.width), py = (e.clientY - r.top) * (H / r.height); cv.style.cursor = labels.some(q => px >= q.x && px <= q.x + q.w && py >= q.y && py <= q.y + q.h) ? 'pointer' : 'crosshair'; });
}
function setZoom(z) { z = z === 'plot' ? 'plot' : 'house'; if (z === zoom) return zoom; zoom = z; save(); sync(true); return zoom; }
function setStorey(n) { n = Math.max(G && G.cellar ? -1 : 0, Math.min((G ? G.storeys : 2) - 1, Math.round(+n) || 0)); manualStorey = n; sync(true); return shownStorey; }
function setHeadingUp(b) { headingUp = !!b; save(); sync(true); return headingUp; }
function setCollapsed(b) {
  collapsed = !!b; root.classList.toggle('col', collapsed); save(); lastKey = '';
  if (collapsed) document.body.style.setProperty('--mm-h', '34px');
  sync(true); if (!collapsed) measure();
  const f = collapsed ? root.querySelector('.mm-open') : root.querySelector('[data-a="collapse"]'); if (f && root.contains(document.activeElement)) f.focus({ preventScroll: true });
  return collapsed;
}
function measure() { if (root && visible() && !collapsed) document.body.style.setProperty('--mm-h', root.offsetHeight + 'px'); }
function show(b) { on = !!b; save(); lastKey = ''; sync(true); measure(); app.emit('minimap', info()); return visible(); }

export function initMinimap() {
  if (inited || !document.getElementById('stage')) return app.minimap;
  mount();
  const p = pref();
  on = p.on !== false; headingUp = !!p.headingUp; zoom = p.zoom === 'plot' ? 'plot' : 'house';
  collapsed = p.collapsed != null ? !!p.collapsed : isNarrow();   // a phone starts with the small button: the map would cover the view
  root.classList.toggle('col', collapsed);
  G = build(); inited = true;
  app.minimap = { plan: st => (G ? { rooms: G.rooms.filter(r => r.st === st).map(r => ({ id: r.guid, label: r.label, poly: r.poly.map(p => p.slice()) })), walls: G.walls.filter(w => w.st === st).length, columns: (G.cols || []).length, beams: (G.beams || []).length, stair: G.cellarStair || null, door: G.cellarDoor || null, stones: G.stones ? G.stones.length : null } : null), show, visible, enabled: () => on, collapse: setCollapsed, setHeadingUp, setStorey, setZoom, toPoint: (x, y) => { if (!frame) { frame = makeFrame(null); } const q = P(x, y); return { x: q[0], y: q[1] }; }, info, redraw: () => sync(true), labels: () => labels.map(q => ({ ...q })), get canvas() { return cv; }, get root() { return root; } };
  app.on('render', () => sync(false));
  app.registerReset('view', () => { if (manualStorey === 0) return false; manualStorey = 0; sync(true); return true; }, 'map storey', () => manualStorey);   // on/off, collapse, heading and zoom are the user's preferences: kept
  for (const ev of ['state', 'layout', 'mode', 'site', 'layer', 'theme', 'visibility', 'xray', 'isolate']) app.on(ev, () => { if (ev === 'theme') cols = null; lastKey = ''; sync(true); measure(); });
  app.on('select', setSel);
  app.on('tool', e => { if (e && (e.placed || e.removed)) { lastKey = ''; sync(true); } });   // an instrument stuck on a surface or picked up: its dot
  app.on('land', e => { if (e && e.what === 'mode') { lastKey = ''; sync(true); } });   // the contour lines of the land layer
  const mm = matchMedia('(max-width:900px)'); const re = () => { size(); lastKey = ''; sync(true); measure(); };
  (mm.addEventListener ? mm.addEventListener('change', re) : mm.addListener(re));
  addEventListener('resize', () => { if ((window.devicePixelRatio || 1) !== dpr || W !== (isMedium() ? 140 : 180)) re(); });
  sync(true); measure();
  return app.minimap;
}
