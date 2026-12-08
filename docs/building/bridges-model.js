// Thermal bridges: the 2D sections of the FZK-Haus, cut from the services data, and what is made of a solution (psi, minimum surface temperature, fRsi).
// Pure ESM, no DOM, no page state: it runs in node (tests/gate/checks/check_building_fea_bridges_model.mjs) and in the page (bridges-ui.js). The solver is the
// kernel fea/heat2d.js (steady conduction on a rectilinear grid of cells); this module builds its input, calls a `solve` function it is given (the worker
// in the page, solveSteady in node) and evaluates the answer. SIMULATED: 2D steady conduction, for illustration, not a building physics design check.
//
// SECTIONS (each a plane cut through the house; 2D axes u (x of the kernel) and v (y of the kernel) map to house metres, x east, y north, z up):
//   wall-plain  a plain exterior wall, the build-up bu-wall-ext layer by layer. Its heat flow must equal the layer U-value the page shows.
//   slab-edge   the ground-floor exterior wall (south) standing on the cellar ceiling slab, with the floor build-up, the plinth insulation, the cellar wall and a
//               bounded soil block outside: the wall-floor junction over the unheated cellar.
//   window      a plan section through the jamb of a window (EG-Fenster-4) at mid height: wall, timber frame, glazing as a solid of equivalent conductivity.
//   cellar      the cellar wall meeting the cellar floor slab on its blinding, with a bounded soil block outside and below.
// FORMULAS (README "Thermal bridges"):
//   U of a plain stack      U = 1 / (Rsi + sum d_j / lambda_j + Rse)       a position with several materials (block and mortar joint) takes the area-weighted lambda, as the page does
//   coupling coefficient    L = Phi_ref / (T_in - T_out)                    Phi_ref (W per m of depth): heat flow through the boundaries of the reference reservoir (the room, or the cellar air)
//   linear transmittance    psi = L - sum_i U_i l_i (T_in - T_i) / (T_in - T_out)   i over the plain components of the section; T_i the temperature on their other side; l_i on the inner surface (internal dimensions)
//   temperature factor      fRsi = (T_si,min - T_out) / (T_in - T_out)      T_si,min of a solution with the film resistance of the film table "mould" (0.25 m2K/W); an INDICATOR, not a moisture assessment
import { filmCoefficient, wallUValue, couplingCoefficient, linearTransmittance, temperatureFactor } from './fea/bridges.js';
export const HOUSE_IRI = 'https://w3id.org/rete/cad/fzk-haus/', SYS_IRI = 'https://w3id.org/rete/cad/fzk-haus/sys/';

export const SOLVER = { name: 'heat2d.js', version: '2026-12-07' };
// refinement levels: the largest cell near an interface (m), the fewest cells in any interval between grid lines. Big intervals (soil) are graded, never coarser than 0.25 m
export const LEVELS = [null, { h: 0.04, min: 2 }, { h: 0.02, min: 4 }, { h: 0.01, min: 8 }, { h: 0.005, min: 16 }];
export const FILMS = { inside: 0.13, insideDown: 0.17, insideUp: 0.10, outside: 0.04, mould: 0.25, ground: 0 };   // m2K/W; the page takes them from the film table (fea-materials.js), these are the defaults for node tests
export const FRSI_THRESHOLD = 0.7;   // a typical value of the indicator, a user input; no standard is cited
export const SECTION_IDS = ['wall-plain', 'slab-edge', 'window', 'cellar'];
const EPS = 1e-9;
const near = (a, b) => Math.abs(a - b) < EPS;

// ---------------------------------------------------------------- context: the data and the property sources
// o.lambda(matId) -> number | undefined (an override-aware source), o.ug(matId), o.films (m2K/W numbers)
export function makeContext(data, o = {}) {
  const cat = new Map(data.materials.catalogue.map(m => [m.id, m]));
  const bu = new Map(data.materials.buildUps.map(b => [b.id, b]));
  const catLam = id => { const p = cat.get(id) && cat.get(id).props && cat.get(id).props.lambda; return p && typeof p.value === 'number' ? p.value : undefined; };
  const lam = id => { let v = o.lambda ? o.lambda(id) : undefined; if (!(v > 0)) v = catLam(id); if (!(v > 0)) throw new Error('bridges: no conductivity for the material ' + id); return v; };
  const ug = id => { const p = cat.get(id) && cat.get(id).props && cat.get(id).props.ug; if (o.ug) { const v = o.ug(id); if (v > 0) return v; } if (!p || !(p.value > 0)) throw new Error('bridges: no Ug for ' + id); return p.value; };
  const buildUp = id => { const b = bu.get(id); if (!b) throw new Error('bridges: no build-up ' + id); return b; };
  return { data, cat, lam, ug, buildUp, films: { ...FILMS, ...(o.films || {}) } };
}

// ---------------------------------------------------------------- 1D stacks (the plain components)
// positions of a build-up as the page reads them (materials-ui.js thermalOf): layers with samePositionAsPrevious share one position, lambda is the area-weighted mean of the
// layers counted in the U-value, a position with no layer in the U-value is skipped
export function positionsOf(bu, lam) {
  const pos = [];
  for (const l of bu.layers) { if (l.samePositionAsPrevious && pos.length) pos[pos.length - 1].layers.push(l); else pos.push({ layers: [l] }); }
  return pos.map(p => {
    const part = p.layers.filter(l => l.inUValue), d = p.layers[0].thicknessM;
    if (!part.length) return { d, skipped: true, lambda: null, R: 0, mats: p.layers.map(l => ({ id: l.material, fr: l.areaFraction == null ? 1 : l.areaFraction })) };
    let la = 0, f = 0; for (const l of part) { const fr = l.areaFraction == null ? 1 : l.areaFraction; la += fr * lam(l.material); f += fr; }
    const lambda = la / f;
    return { d, skipped: false, lambda, R: d / lambda, mats: part.map(l => ({ id: l.material, fr: (l.areaFraction == null ? 1 : l.areaFraction) / f })) };
  });
}
export const stackR = layers => layers.reduce((a, l) => a + l.d / l.lambda, 0);
export const stackU = (layers, Rsi, Rse) => wallUValue(layers, Rsi, Rse);
// the U-value the page shows for a build-up (thermalOf with its fixed films 0.13 and 0.04): the reference of the plain wall test
export function pageU(ctx, buId, lam) {
  const bu = ctx.buildUp(buId), pos = positionsOf(bu, lam || ctx.lam);
  return 1 / (ctx.films.inside + ctx.films.outside + pos.reduce((a, p) => a + p.R, 0));
}

// ---------------------------------------------------------------- grid
function gradedSizes(L, h, min) {
  if (L <= 6 * h) { const n = Math.max(min, Math.ceil(L / h - 1e-9)); return new Array(n).fill(L / n); }
  const cap = 0.25, half = []; let s = h, sum = 0;
  while (sum + 2 * s <= L - 1e-12 && s < cap + 1e-12) { half.push(s); sum += 2 * s; s = Math.min(s * 1.25, cap); }
  const r = L - 2 * half.reduce((a, b) => a + b, 0), nm = r > 1e-12 ? Math.max(1, Math.ceil(r / cap - 1e-9)) : 0, mid = nm ? new Array(nm).fill(r / nm) : [];
  return [...half, ...mid, ...half.slice().reverse()];
}
function axisLines(vals, level) {
  const lv = LEVELS[level]; if (!lv) throw new Error('bridges: refinement level 1 to 4');
  const v = [...new Set(vals.map(x => +x.toFixed(9)))].sort((a, b) => a - b), out = [v[0]];
  for (let i = 0; i + 1 < v.length; i++) { let x = v[i]; for (const s of gradedSizes(v[i + 1] - v[i], lv.h, lv.min)) { x += s; out.push(x); } out[out.length - 1] = v[i + 1]; }
  return Float64Array.from(out);
}
const lineIndex = (xs, x) => { let lo = 0, hi = xs.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] < x - 1e-7) lo = m + 1; else hi = m; } if (Math.abs(xs[lo] - x) > 1e-7) throw new Error('bridges: no grid line at ' + x); return lo; };

// ---------------------------------------------------------------- the sections
const bbox = (b) => ({ x0: b[0], y0: b[1], z0: b[2], x1: b[3], y1: b[4], z1: b[5] });
const layerOf = (bu, order) => bu.layers.find(l => l.order === order);
const house = guid => HOUSE_IRI + guid, sys = id => SYS_IRI + id, part = (d, id) => { const n = (d.nodes || []).find(x => x.id === id) || ((d.basement && d.basement.elements) || []).find(x => x.id === id); return { iri: sys(id), label: n && n.labels ? n.labels.en : id, labels: n && n.labels ? n.labels : null }; };
const R = (u0, u1, v0, v1, mat, o = {}) => ({ u0, u1, v0, v1, mat, ...o });

// the south exterior wall: its guid, outer plane and a free stretch away from openings and corners
function southWall(ctx) {
  const d = ctx.data, wall = d.structure.elements.find(e => e.name === 'Wand-Ext-ERDG-4');
  if (!wall) throw new Error('bridges: the south wall Wand-Ext-ERDG-4 is not in the data');
  const fp = d.basement.extent.footprint, ops = (d.openings || []).filter(o => o.wall === wall.guid && o.box).map(o => ({ x0: o.box[0][0], x1: o.box[1][0], o }));
  ops.sort((a, b) => a.x0 - b.x0);
  const gaps = []; let x = fp[0] + 0.5;
  for (const o of ops) { if (o.x0 - 0.3 > x) gaps.push([x, o.x0 - 0.3]); x = Math.max(x, o.x1 + 0.3); }
  if (fp[2] - 0.5 > x) gaps.push([x, fp[2] - 0.5]);
  gaps.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]));
  const g = gaps[0] || [fp[0] + 1, fp[2] - 1];
  return { wall, y0: fp[1], thickness: ctx.buildUp('bu-wall-ext').totalThicknessM, xc: (g[0] + g[1]) / 2, gap: g, ops };
}
const wallPlane = (sw, v0, v1, u0, u1, name) => ({ origin: [sw.xc, sw.y0, 0], axisU: [0, 1, 0], axisV: [0, 0, 1], normal: [1, 0, 0], u: [u0, u1], v: [v0, v1], name });

function wallRects(ctx, pos, v0, v1, prefix) {   // the layers of an exterior wall as columns, outside to inside; returns {rects, d}
  let u = 0; const rects = [];
  pos.forEach((p, i) => {
    if (p.skipped) return;
    const m = p.mats.slice().sort((a, b) => b.fr - a.fr)[0].id;
    rects.push(R(u, u + p.d, v0, v1, m, { lambda: p.lambda, mats: p.mats, key: prefix + i, wallLayer: i })); u += p.d;
  });
  return { rects, d: u };
}

function secWallPlain(ctx) {
  const sw = southWall(ctx), bu = ctx.buildUp('bu-wall-ext'), pos = positionsOf(bu, ctx.lam), v0 = 0.5, v1 = 1.5;
  const { rects, d } = wallRects(ctx, pos, v0, v1, 'wall.');
  const U = 1 / (ctx.films.inside + ctx.films.outside + pos.reduce((a, p) => a + p.R, 0));
  return {
    id: 'wall-plain', rects, uLines: [], vLines: [],
    boundaries: [{ key: 'out', Rs: 'outside', T: 'Te', role: 'out' }, { key: 'room', Rs: 'inside', T: 'Ti', role: 'room' }],
    classify: f => (f.nu === -1 && near(f.u, 0) ? 'out' : f.nu === 1 && near(f.u, d) ? 'room' : null),
    ref: { role: 'room', tin: 'Ti', tout: 'Te' }, surfaceRole: 'room', fRsi: true,
    plain: [{ id: 'wall', label: 'Exterior wall', U, l: v1 - v0, other: 'Te', stack: pos.filter(p => !p.skipped), Rsi: 'inside', Rse: 'outside' }],
    plane: { ...wallPlane(sw, v0, v1, 0, d, 'wall-plain'), where: { wall: sw.wall.name, x: sw.xc, y0: sw.y0, zFrom: v0, zTo: v1 } },
    idealises: [{ iri: house(sw.wall.guid), label: sw.wall.name }],
    buildUp: 'bu-wall-ext', temps: ['Ti', 'Te'], lengths: [],
    assumptions: ['The exterior wall is the build-up bu-wall-ext layer by layer; the block and its mortar joints are one layer with the area-weighted conductivity, as the page computes the U-value.'],
  };
}

function secSlabEdge(ctx, p) {
  const d = ctx.data, sw = southWall(ctx), wbu = ctx.buildUp('bu-wall-ext'), fbu = ctx.buildUp('bu-floor-ground-tiles'), wpos = positionsOf(wbu, ctx.lam);
  const el = id => d.basement.elements.find(e => e.id === id) || (() => { throw new Error('bridges: no basement element ' + id); })();
  const cw = bbox(el('cellar-wall-south').box), cs = bbox(el('cellar-ceiling-slab').box);
  const st = id => d.structure.elements.find(e => e.id === id);
  const pins = st('perimeter-insulation-south'), lxps = st('layer-xps'), lmem = st('layer-membrane');
  if (!pins || !lxps || !lmem) throw new Error('bridges: the plinth insulation or floor layers are missing in the data');
  const ext = (p && p.extend) || 0, lw = 1.4 + ext, lf = 1.9 + ext;
  const t = sw.thickness, soilW = 2.0;
  const zCut = cs.z0 - 0.5, terrain = pins.props.terrainZ;
  // floor stack from the top: tile, screed, impact insulation, slab (build-up layers 1 to 4), then the page's layers below it
  const L = o => layerOf(fbu, o), top = L(1).thicknessM + L(2).thicknessM + L(3).thicknessM;   // the slab's top is z 0
  const zs = { top, tile: [top - L(1).thicknessM, top], screed: [top - L(1).thicknessM - L(2).thicknessM, top - L(1).thicknessM], impact: [0, L(3).thicknessM], slab: [-L(4).thicknessM, 0], xps: [lxps.props.zBottom, lxps.props.zTop], membrane: [lmem.props.zBottom, lmem.props.zTop] };
  const leanTop = zs.membrane[0], leanBot = cs.z1, uEnd = t + lf;
  const soil = 'mat-soil-sand-gravel', rc = layerOf(fbu, 4).material, xpsId = layerOf(fbu, 5).material, lean = layerOf(fbu, 7).material;
  const rects = [
    R(-soilW, 0, zCut, terrain, soil, { key: 'soil', lambda: ctx.lam(soil) }),
    ...wallRects(ctx, wpos, leanBot, zs.top + lw, 'wall.').rects,
    R(0, t, zCut, cs.z0, rc, { key: 'cellar-wall', lambda: ctx.lam(rc) }),
    R(0, uEnd, cs.z0, cs.z1, rc, { key: 'ceiling-slab', lambda: ctx.lam(rc) }),
    R(-pins.props.thicknessM, 0, pins.props.zBottom, pins.props.zTop, xpsId, { key: 'plinth', lambda: ctx.lam(xpsId) }),
    R(t, uEnd, leanBot, leanTop, lean, { key: 'blinding', lambda: ctx.lam(lean) }),
    R(t, uEnd, zs.membrane[0], zs.membrane[1], layerOf(fbu, 6).material, { key: 'membrane', lambda: ctx.lam(layerOf(fbu, 6).material) }),
    R(t, uEnd, zs.xps[0], zs.xps[1], xpsId, { key: 'floor-xps', lambda: ctx.lam(xpsId) }),
    R(t, uEnd, zs.slab[0], zs.slab[1], rc, { key: 'floor-slab', lambda: ctx.lam(rc) }),
    R(t, uEnd, zs.impact[0], zs.impact[1], layerOf(fbu, 3).material, { key: 'impact', lambda: ctx.lam(layerOf(fbu, 3).material) }),
    R(t, uEnd, zs.screed[0], zs.screed[1], layerOf(fbu, 2).material, { key: 'screed', lambda: ctx.lam(layerOf(fbu, 2).material) }),
    R(t, uEnd, zs.tile[0], zs.tile[1], layerOf(fbu, 1).material, { key: 'tile', lambda: ctx.lam(layerOf(fbu, 1).material) }),
  ];
  // the plain floor over the cellar: the same layers stacked, between the room (film downwards) and the cellar air (film downwards)
  const fl = [[1, 'tile'], [2, 'screed'], [3, 'impact'], [4, 'slab'], [5, 'floor-xps']].map(([o]) => ({ d: L(o).thicknessM, lambda: ctx.lam(L(o).material), mat: L(o).material }));
  fl.push({ d: zs.membrane[1] - zs.membrane[0], lambda: ctx.lam(layerOf(fbu, 6).material), mat: layerOf(fbu, 6).material }, { d: leanTop - leanBot, lambda: ctx.lam(lean), mat: lean }, { d: cs.z1 - cs.z0, lambda: ctx.lam(rc), mat: rc });
  const Uf = 1 / (ctx.films.insideDown + ctx.films.insideDown + stackR(fl));
  const Uw = 1 / (ctx.films.inside + ctx.films.outside + wpos.reduce((a, q) => a + q.R, 0));
  const slabEl = d.structure.elements.find(e => e.name === 'Bodenplatte');
  return {
    id: 'slab-edge', rects, uLines: [-soilW, 0, uEnd], vLines: [zCut, terrain, zs.top, zs.top + lw],
    boundaries: [
      { key: 'out', Rs: 'outside', T: 'Te', role: 'out' }, { key: 'roomWall', Rs: 'inside', T: 'Ti', role: 'room' }, { key: 'roomFloor', Rs: 'insideDown', T: 'Ti', role: 'room' },
      { key: 'cellarWall', Rs: 'inside', T: 'Tc', role: 'cellar' }, { key: 'cellarCeiling', Rs: 'insideDown', T: 'Tc', role: 'cellar' }, { key: 'ground', kind: 'dirichlet', T: 'Tg', role: 'ground' },
    ],
    classify: f => {
      if (f.nu === -1) return near(f.u, -soilW) ? 'ground' : 'out';
      if (f.nu === 1) { if (near(f.u, uEnd)) return null; if (near(f.u, t)) return f.v > zs.top - 1e-9 ? 'roomWall' : f.v < cs.z0 + 1e-9 ? 'cellarWall' : null; return null; }
      if (f.nv === 1) { if (f.u < 0) return 'out'; if (near(f.v, zs.top)) return f.u > t - 1e-9 ? 'roomFloor' : null; return null; }
      if (f.nv === -1) { if (near(f.v, pins.props.zBottom) && f.u < 0) return 'out'; if (near(f.v, cs.z0) && f.u > t - 1e-9) return 'cellarCeiling'; return null; }
      return null;
    },
    ref: { role: 'room', tin: 'Ti', tout: 'Te' }, surfaceRole: 'room', fRsi: true,
    plain: [
      { id: 'wall', label: 'Exterior wall', U: Uw, l: lw, other: 'Te', stack: wpos.filter(q => !q.skipped), Rsi: 'inside', Rse: 'outside' },
      { id: 'floor', label: 'Floor over the cellar', U: Uf, l: lf, other: 'Tc', stack: fl, Rsi: 'insideDown', Rse: 'insideDown' },
    ],
    plane: { ...wallPlane(sw, zCut, zs.top + lw, -soilW, uEnd, 'slab-edge'), where: { wall: sw.wall.name, x: sw.xc, y0: sw.y0, zFrom: zCut, zTo: zs.top + lw } },
    idealises: [
      { iri: house(sw.wall.guid), label: sw.wall.name }, { iri: house(slabEl.guid), label: slabEl.name },
      part(d, 'cellar-wall-south'), part(d, 'cellar-ceiling-slab'), part(d, 'perimeter-insulation-south'),
      part(d, 'layer-xps'), part(d, 'layer-membrane'),
    ],
    buildUp: 'bu-wall-ext', temps: ['Ti', 'Te', 'Tc', 'Tg'], lengths: [{ key: 'wall', what: 'wall above the floor', v: lw }, { key: 'floor', what: 'floor', v: lf }],
    assumptions: [
      'The cellar below is unheated at an assumed air temperature; the soil outside is a 2 m wide block at an assumed ground temperature, its lower and outer edges at that temperature, the cut through the cellar wall adiabatic.',
      'The plinth insulation ends 0.10 m below the floor slab top as in the data; the 5 mm between the cellar ceiling slab and the membrane is filled with lean concrete so that the stack is closed.',
      'psi is the heat flow from the room air only, with internal dimensions: the wall counts from the floor surface upwards and the floor from the wall inside to the end of the section.',
    ],
  };
}

function secWindow(ctx, p) {
  const d = ctx.data, sw = southWall(ctx), wbu = ctx.buildUp('bu-wall-ext'), wpos = positionsOf(wbu, ctx.lam);
  const op = (d.openings || []).find(o => o.label === 'EG-Fenster-4' && o.wall === sw.wall.guid); if (!op) throw new Error('bridges: the window EG-Fenster-4 is not in the data');
  const wbuild = ctx.buildUp(op.buildUp), glz = (d.thermal.glazings || []).find(g => g.id === 'win-std');
  const gl = wbuild.layers.find(l => l.function === 'glazing' || /glass/.test(l.material)), fr = wbuild.layers.find(l => /timber/.test(l.material));
  if (!gl || !fr) throw new Error('bridges: the window build-up has no glazing or frame layer');
  const Ug = ctx.ug(gl.material), W = op.width, H = op.height, ff = (glz && glz.frameFraction) || 0.25;
  const bw = ((W + H) - Math.sqrt((W + H) ** 2 - 4 * ff * W * H)) / 4;   // frame width from the frame's share of the area
  const ext = (p && p.extend) || 0, lw = 0.8 + ext, lg = 0.5 + ext, t = sw.thickness;
  const front = wpos[0].d + wpos[1].d, fd = fr.thicknessM, gd = gl.thicknessM, uMid = front + fd / 2;
  const Rg = 1 / Ug - ctx.films.inside - ctx.films.outside;   // the glazing unit as a solid of the glazing's thickness
  if (!(Rg > 0)) throw new Error('bridges: Ug is too high for the film resistances');
  const lamG = gd / Rg, lamF = ctx.lam(fr.material);
  const wr = wallRects(ctx, wpos, -lw, 0, 'wall.').rects;
  const rects = [
    ...wr,
    R(front, front + fd, 0, bw, fr.material, { key: 'frame', lambda: lamF }),
    R(uMid - gd / 2, uMid + gd / 2, bw, bw + lg, gl.material, { key: 'glazing', lambda: lamG, derived: 'ug', ug: Ug }),
  ];
  const Uw = 1 / (ctx.films.inside + ctx.films.outside + wpos.reduce((a, q) => a + q.R, 0)), Uf = 1 / (ctx.films.inside + ctx.films.outside + fd / lamF);
  const zc = op.sill + H / 2, x0 = op.box[0][0];
  return {
    id: 'window', rects, uLines: [0, t], vLines: [-lw, 0, bw, bw + lg],
    boundaries: [{ key: 'out', Rs: 'outside', T: 'Te', role: 'out' }, { key: 'room', Rs: 'inside', T: 'Ti', role: 'room' }],
    classify: f => { if (f.nv !== 0 && (near(f.v, -lw) || near(f.v, bw + lg))) return null; return f.u < uMid ? 'out' : 'room'; },
    ref: { role: 'room', tin: 'Ti', tout: 'Te' }, surfaceRole: 'room', fRsi: true,
    plain: [
      { id: 'wall', label: 'Exterior wall', U: Uw, l: lw, other: 'Te', stack: wpos.filter(q => !q.skipped), Rsi: 'inside', Rse: 'outside' },
      { id: 'frame', label: 'Window frame', U: Uf, l: bw, other: 'Te', stack: [{ d: fd, lambda: lamF, mat: fr.material }], Rsi: 'inside', Rse: 'outside' },
      { id: 'glazing', label: 'Glazing', U: Ug, l: lg, other: 'Te', stack: [{ d: gd, lambda: lamG, mat: gl.material }], Rsi: 'inside', Rse: 'outside' },
    ],
    plane: { origin: [x0, sw.y0, zc], axisU: [0, 1, 0], axisV: [1, 0, 0], normal: [0, 0, 1], u: [0, t], v: [-lw, bw + lg], name: 'window', where: { wall: sw.wall.name, window: op.label, x: x0, y0: sw.y0, z: zc } },
    idealises: [{ iri: house(sw.wall.guid), label: sw.wall.name }, { iri: house(op.guid), label: op.label }],
    buildUp: 'bu-wall-ext', temps: ['Ti', 'Te'], lengths: [{ key: 'wall', what: 'wall', v: lw }, { key: 'glazing', what: 'glazing', v: lg }], frameWidth: bw,
    assumptions: [
      'The data has no frame position: the timber frame sits in the outer part of the block layer, its outer face level with the insulation inside face, with no insulation return on the reveal.',
      'The glazing is a solid of the glazing thickness whose conductivity gives the glazing U-value Ug (an assumption of the data) with the standard films; no spacer, no frame cavities, no radiation in the rebate.',
      'The aluminium share of the frame layer (1 % of the area) is left out. The frame width follows from the frame share of the window area (0.25) and the opening 2.0 x 1.2 m.',
      'psi is the installation value of this section: wall, frame and glazing edge together, with internal dimensions.',
    ],
  };
}

function secCellar(ctx, p) {
  const d = ctx.data, el = id => d.basement.elements.find(e => e.id === id) || (() => { throw new Error('bridges: no basement element ' + id); })();
  const cw = bbox(el('cellar-wall-south').box), cf = bbox(el('cellar-floor-slab').box), bl = bbox(el('cellar-blinding').box);
  const rc = 'mat-concrete-rc-c25-30', leanId = 'mat-concrete-c8-10-lean', soil = 'mat-soil-sand-gravel';
  const ext = (p && p.extend) || 0, sw = southWall(ctx), t = cw.y1 - cw.y0, W = 1.5, D = 1.5, lw = 1.84 + ext, lf = 2.2 + ext, uEnd = t + lf;
  const zFloor = cf.z1, zTop = zFloor + lw, zBlind0 = bl.z0, zBlind1 = bl.z1, zDeep = zBlind0 - D;
  const rects = [
    R(-W, 0, zDeep, zTop, soil, { key: 'soil-side', lambda: ctx.lam(soil) }),
    R(0, uEnd, zDeep, zBlind0, soil, { key: 'soil-below', lambda: ctx.lam(soil) }),
    R(0, uEnd, zBlind0, zBlind1, leanId, { key: 'blinding', lambda: ctx.lam(leanId) }),
    R(0, t, zBlind1, zTop, rc, { key: 'cellar-wall', lambda: ctx.lam(rc) }),
    R(t, uEnd, cf.z0, cf.z1, rc, { key: 'floor-slab', lambda: ctx.lam(rc) }),
  ];
  const ls = ctx.lam(soil), Uw = 1 / (ctx.films.inside + t / ctx.lam(rc) + W / ls), dB = zBlind1 - zBlind0, dS = cf.z1 - cf.z0;
  const fl = [{ d: dS, lambda: ctx.lam(rc), mat: rc }, { d: dB, lambda: ctx.lam(leanId), mat: leanId }, { d: D, lambda: ls, mat: soil }];
  const Uf = 1 / (ctx.films.insideDown + stackR(fl));
  return {
    id: 'cellar', rects, uLines: [-W, 0, t, uEnd], vLines: [zDeep, zBlind0, zBlind1, zFloor, zTop],
    boundaries: [{ key: 'cellarWall', Rs: 'inside', T: 'Tc', role: 'cellar' }, { key: 'cellarFloor', Rs: 'insideDown', T: 'Tc', role: 'cellar' }, { key: 'ground', kind: 'dirichlet', T: 'Tg', role: 'ground' }],
    classify: f => {
      if (f.nu === -1) return near(f.u, -W) ? 'ground' : null;
      if (f.nu === 1) return near(f.u, t) && f.v > zFloor - 1e-9 ? 'cellarWall' : null;
      if (f.nv === 1) return near(f.v, zFloor) && f.u > t - 1e-9 ? 'cellarFloor' : null;
      if (f.nv === -1) return near(f.v, zDeep) ? 'ground' : null;
      return null;
    },
    ref: { role: 'cellar', tin: 'Tc', tout: 'Tg' }, surfaceRole: 'cellar', fRsi: false,
    plain: [
      { id: 'wall', label: 'Cellar wall against the soil', U: Uw, l: lw, other: 'Tg', stack: [{ d: t, lambda: ctx.lam(rc), mat: rc }, { d: W, lambda: ls, mat: soil }], Rsi: 'inside', Rse: null },
      { id: 'floor', label: 'Cellar floor on the soil', U: Uf, l: lf, other: 'Tg', stack: fl, Rsi: 'insideDown', Rse: null },
    ],
    plane: { origin: [sw.xc, sw.y0, 0], axisU: [0, 1, 0], axisV: [0, 0, 1], normal: [1, 0, 0], u: [-W, uEnd], v: [zDeep, zTop], name: 'cellar', where: { wall: 'cellar-wall-south', wallLabels: el('cellar-wall-south').labels, x: sw.xc, y0: sw.y0, zFrom: zDeep, zTo: zTop } },
    idealises: [part(d, 'cellar-wall-south'), part(d, 'cellar-floor-slab'), part(d, 'cellar-blinding')],
    buildUp: null, temps: ['Tc', 'Tg'], lengths: [{ key: 'wall', what: 'wall above the floor', v: lw }, { key: 'floor', what: 'floor', v: lf }],
    assumptions: [
      'The cellar air is at an assumed temperature and the ground at an assumed temperature (the formula of thermal.js); the soil is a block 1.5 m beside and 1.5 m below the structure with those temperatures on its outer and lower faces, the cuts adiabatic.',
      'The data has no insulation or tanking on the cellar walls and floor, so none is modelled; the soil is a gravelly sand with an assumed conductivity.',
      'psi depends on the size of the soil block: it is a value of this model, not of the building. The temperature factor is not given for the cellar (it is not a heated room).',
    ],
  };
}

export function buildSection(ctx, id, params) {
  const p = params || {};
  const def = id === 'wall-plain' ? secWallPlain(ctx, p) : id === 'slab-edge' ? secSlabEdge(ctx, p) : id === 'window' ? secWindow(ctx, p) : id === 'cellar' ? secCellar(ctx, p) : null;
  if (!def) throw new Error('bridges: unknown section ' + id + '. Sections: ' + SECTION_IDS.join(', ') + '.');
  // the materials of the section with where they appear
  const m = new Map();
  for (const r of def.rects) for (const x of (r.mats || [{ id: r.mat }])) { const e = m.get(x.id) || { id: x.id, rects: [], derived: null }; e.rects.push(r.key); if (r.derived) e.derived = r.derived; m.set(x.id, e); }
  def.materials = [...m.values()];
  def.uLines = [...new Set([...def.rects.flatMap(r => [r.u0, r.u1]), ...def.uLines])];
  def.vLines = [...new Set([...def.rects.flatMap(r => [r.v0, r.v1]), ...def.vLines])];
  return def;
}

// ---------------------------------------------------------------- parameters
// defaults: indoor 20 C (the page's typical room), outdoor the design temperature of the data (the page's fallback), cellar air 12 C (assumed typical, data text),
// ground temperature by the formula of thermal.js (10.5 + 0.3 (annual mean - 10.5)).
export function defaultParams(data) {
  const clim = data.energy && data.energy.climate, mons = clim && clim.monthly || [], mean = mons.length ? mons.reduce((a, m) => a + m.tempMeanC, 0) / mons.length : 10.5;
  const designC = data.thermal && data.thermal.weather && data.thermal.weather.designOutdoorC;
  return { Ti: 20, Te: designC != null ? designC : -12, Tc: 12, Tg: +(10.5 + 0.3 * (mean - 10.5)).toFixed(2), level: 3, extend: 0, threshold: FRSI_THRESHOLD };
}

// ---------------------------------------------------------------- input of the kernel
export function buildInput(ctx, def, params, level, opts = {}) {
  const xs = axisLines(def.uLines, level), ys = axisLines(def.vLines, level), nx = xs.length, ny = ys.length, ncx = nx - 1, ncy = ny - 1, nc = ncx * ncy;
  const k = new Float64Array(nc), ridx = new Int16Array(nc);
  def.rects.forEach((r, ri) => {
    const i0 = lineIndex(xs, r.u0), i1 = lineIndex(xs, r.u1), j0 = lineIndex(ys, r.v0), j1 = lineIndex(ys, r.v1);
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) { k[j * ncx + i] = r.lambda; ridx[j * ncx + i] = ri + 1; }
  });
  const bi = new Map(), boundaries = def.boundaries.map((b, n) => {
    bi.set(b.key, n + 1);
    if (b.kind === 'dirichlet') return { id: b.key, kind: 'dirichlet', T: params[b.T] };
    const rs = opts.mould && b.role === 'room' ? ctx.films.mould : ctx.films[b.Rs];
    return { id: b.key, kind: 'robin', h: filmCoefficient(rs), T: params[b.T] };
  });
  const edges = new Int16Array(4 * nc), solid = (i, j) => i >= 0 && j >= 0 && i < ncx && j < ncy && k[j * ncx + i] > 0;
  let missing = 0;
  for (let j = 0; j < ncy; j++) for (let i = 0; i < ncx; i++) {
    const c = j * ncx + i; if (!(k[c] > 0)) continue;
    const um = (xs[i] + xs[i + 1]) / 2, vm = (ys[j] + ys[j + 1]) / 2;
    const faces = [[solid(i, j - 1), { u: um, v: ys[j], nu: 0, nv: -1 }], [solid(i + 1, j), { u: xs[i + 1], v: vm, nu: 1, nv: 0 }], [solid(i, j + 1), { u: um, v: ys[j + 1], nu: 0, nv: 1 }], [solid(i - 1, j), { u: xs[i], v: vm, nu: -1, nv: 0 }]];
    for (let s = 0; s < 4; s++) { if (faces[s][0]) continue; const key = def.classify(faces[s][1]); if (key) { const b = bi.get(key); if (!b) { missing++; continue; } edges[4 * c + s] = b; } }
  }
  if (missing) throw new Error('bridges: a face got an unknown boundary');
  return { input: { xs, ys, k, boundaries, edges }, ridx, nc };
}

// ---------------------------------------------------------------- evaluation
function hash16(s) {
  let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x85ebca6b) >>> 0; b ^= b >>> 13; }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
export function inputHash(ctx, def, params, level) {
  const used = def.materials.map(m => m.id + '=' + (def.rects.filter(r => r.mat === m.id || (r.mats || []).some(x => x.id === m.id)).map(r => r.lambda.toPrecision(10)).join(',')));
  return hash16(JSON.stringify({ s: def.id, T: def.temps.map(k => [k, params[k]]), level, ext: params.extend || 0, used, films: ctx.films, thr: params.threshold }));
}

function evaluate(def, params, sol, mould) {
  const roleFlow = {}, surf = {};
  def.boundaries.forEach((b, n) => { roleFlow[b.role] = (roleFlow[b.role] || 0) + sol.flow[n]; });
  const { role, tin, tout } = def.ref, dT = params[tin] - params[tout], Phi = -roleFlow[role], L2D = couplingCoefficient(Phi, params[tin], params[tout]);
  const sr = def.boundaries.map((b, n) => ({ b, s: sol.surface[n] })).filter(x => x.b.role === def.surfaceRole && x.s.minAt);
  let min = null; for (const x of sr) if (!min || x.s.minT < min.T) min = { T: x.s.minT, at: x.s.minAt, boundary: x.b.key };
  const comps = def.plain.map(c => { const dTc = params[tin] - params[c.other]; return { id: c.id, label: c.label, U: c.U, l: c.l, other: c.other, dT: dTc, flow: c.U * c.l * dTc }; });
  void mould;
  return { Phi, L2D, psi: linearTransmittance(L2D, comps.map(c => c.U), comps.map(c => c.l), comps.map(c => c.dT / dT)), tsiMin: min, comps, flows: Object.fromEntries(def.boundaries.map((b, n) => [b.key, sol.flow[n]])), roleFlow, conservationError: sol.conservationError, dT };
}

// run one section; `solve(input, onProgress?)` -> kernel result (promise or value). Returns everything the page and the graph need.
export async function runSection(ctx, id, params, solve, opts = {}) {
  const t0 = Date.now(), p = { ...params }, level = p.level || 2, def = buildSection(ctx, id, p), hash = inputHash(ctx, def, p, level);
  const step = (f, s) => { if (opts.onProgress) opts.onProgress(f, s); if (opts.shouldCancel && opts.shouldCancel()) { const e = new Error('cancelled'); e.cancelled = true; throw e; } };
  step(0, 'mesh');
  const b1 = buildInput(ctx, def, p, level), sol = await solve(b1.input, f => step(0.05 + 0.6 * f, 'solve'));
  const ev = evaluate(def, p, sol);
  let fRsi = null, mouldMin = null;
  if (def.fRsi) {
    step(0.7, 'surface');
    const b2 = buildInput(ctx, def, p, level, { mould: true }), s2 = await solve(b2.input, f => step(0.7 + 0.25 * f, 'surface')), e2 = evaluate(def, p, s2);
    mouldMin = e2.tsiMin; const dT = p[def.ref.tin] - p[def.ref.tout];
    if (mouldMin && Math.abs(dT) >= 5) fRsi = temperatureFactor(mouldMin.T, p[def.ref.tout], p[def.ref.tin]);
  }
  // the plain wall check: the plain wall section at the same inputs gives the U-value the page shows
  let plainCheck = null;
  if (id === 'wall-plain') plainCheck = plainWallCheck(ctx, def, p, ev);
  else {
    const wdef = buildSection(ctx, 'wall-plain', p), wb = buildInput(ctx, wdef, p, level), ws = await solve(wb.input), we = evaluate(wdef, p, ws);
    plainCheck = plainWallCheck(ctx, wdef, p, we);
  }
  step(1, 'done');
  const verified = ev.conservationError < 1e-9 && plainCheck.relError < 1e-9;
  return {
    section: id, def, params: p, level, hash, ...ev, tsiMinMould: mouldMin, fRsi, fRsiApplies: def.fRsi, plainCheck, verified,
    grid: { nx: b1.input.xs.length, ny: b1.input.ys.length, cells: b1.nc, nodes: sol.stats ? sol.stats.nodes : null },
    field: { xs: b1.input.xs, ys: b1.input.ys, T: sol.T, qx: sol.qx, qy: sol.qy, ridx: b1.ridx },
    ms: Date.now() - t0, solveMs: sol.stats ? sol.stats.ms : null, simulated: true,
  };
}
function plainWallCheck(ctx, wdef, p, ev) {
  const c = wdef.plain[0], uFlow = ev.Phi / (c.l * ev.dT), uPage = pageU(ctx, 'bu-wall-ext');
  return { uFlow, uPage, relError: Math.abs(uFlow - uPage) / uPage };
}

// psi at several refinement levels, with the change from one to the next
export async function psiLevels(ctx, id, params, solve, levels = [1, 2, 3]) {
  const out = [];
  for (const level of levels) { const r = await runSection(ctx, id, { ...params, level }, solve); out.push({ level, psi: r.psi, L2D: r.L2D, cells: r.grid.cells, ms: r.ms, tsiMin: r.tsiMin && r.tsiMin.T }); }
  out.forEach((o, i) => { o.change = i ? (o.psi - out[i - 1].psi) / Math.max(Math.abs(out[i - 1].psi), 1e-12) : null; o.diff = i ? o.psi - out[i - 1].psi : null; });
  return out;
}
