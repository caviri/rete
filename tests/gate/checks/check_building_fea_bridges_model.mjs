// Thermal bridges model (docs/building/bridges-model.js), no browser: the plain wall against the U-value of the page, flux conservation, psi
// independent of the length of the plain parts, psi at three refinements, the homogeneous wall without a bridge, plausible values, a line of the grid at every
// interface, the direction of a conductivity change. Reads the services data from FZK_SYSTEMS_DIR, or fetches the published file when that is not set.
// Prints a table and a final JSON verdict, exit code 0 on PASS. Node 18 safe.
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { makeContext, defaultParams, buildSection, buildInput, runSection, psiLevels, pageU, SECTION_IDS, LEVELS } from "../../../docs/building/bridges-model.js";
import { solveSteady } from "../../../docs/building/fea/heat2d.js";
import { wallUValue, interfaceTemperatures, filmCoefficient, temperatureFactor } from "../../../docs/building/fea/bridges.js";

void pathToFileURL;
const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = process.env.FZK_SYSTEMS_DIR || "", FILE = "fzk-haus-systems-2026-12-08.json";
const data = DIR ? JSON.parse(await readFile(join(DIR, FILE), "utf8")) : await (await fetch("https://data.graphplaza.com/cad/" + FILE)).json();
const rows = [], fails = [], notes = {};
const fmt = (v) => (typeof v === "number" ? (v === 0 ? "0" : Math.abs(v) < 1e-3 || Math.abs(v) >= 1e6 ? v.toExponential(4) : v.toPrecision(7)) : String(v));
function check(name, c, e, tol, scale = 0) {
  const err = Math.abs(c - e) / Math.max(Math.abs(e), scale, 1e-300), pass = Number.isFinite(err) && err <= tol;
  rows.push({ name, c, e, err, tol, pass }); if (!pass) fails.push(`${name}: computed ${fmt(c)} expected ${fmt(e)} error ${err.toExponential(2)} > ${tol}`);
}
function ok(name, cond, info = "") { rows.push({ name, c: info, e: "", err: "", tol: "", pass: !!cond }); if (!cond) fails.push(`${name} ${info}`); }

const ctx = makeContext(data), P = defaultParams(data), solve = async (inp) => solveSteady(inp);
notes.defaults = P;

// ---- the plain wall equals the U-value of the page (materials-ui.js thermalOf: 1 / (0.13 + 0.04 + sum d / lambda_eff), lambda_eff the area-weighted mean)
const bu = data.materials.buildUps.find((b) => b.id === "bu-wall-ext"), lam = (id) => data.materials.catalogue.find((m) => m.id === id).props.lambda.value;
let Rsum = 0, pos = [];
for (const l of bu.layers) { if (l.samePositionAsPrevious && pos.length) pos[pos.length - 1].push(l); else pos.push([l]); }
for (const p of pos) { let a = 0, f = 0; for (const l of p) if (l.inUValue) { const fr = l.areaFraction == null ? 1 : l.areaFraction; a += fr * lam(l.material); f += fr; } Rsum += p[0].thicknessM / (a / f); }
const Upage = 1 / (0.13 + 0.04 + Rsum);
notes.pageU = Upage; notes.dataComputedU = bu.uValue.computed;
ok(`the page's U-value of bu-wall-ext (${Upage.toFixed(5)}) is within 0.5 % of the data's computed ${bu.uValue.computed}`, Math.abs(Upage - bu.uValue.computed) / bu.uValue.computed < 0.005);
check("pageU() of the model equals the independent re-computation", pageU(ctx, "bu-wall-ext"), Upage, 1e-12);
const results = {};
for (const id of SECTION_IDS) results[id] = await runSection(ctx, id, P, solve);
const wp = results["wall-plain"];
check("plain wall section: U from the heat flow Phi / (l (Ti - Te)) equals the page's U", wp.plainCheck.uFlow, Upage, 1e-6);
check("plain wall section: the same, tightly (the 1D field is exact on the grid)", wp.plainCheck.uFlow, Upage, 1e-10);
for (const id of SECTION_IDS) check(`${id}: the plain wall run at the same inputs equals the page's U`, results[id].plainCheck.uFlow, Upage, 1e-6);
check("plain wall: psi of a homogeneous wall without a bridge is 0 (absolute, W/(m K))", wp.psi, 0, 1e-9, 1);
for (const lv of [1, 2, 3, 4]) { const r = await runSection(ctx, "wall-plain", { ...P, level: lv }, solve); check(`plain wall at refinement ${lv}: psi = 0`, r.psi, 0, 1e-9, 1); }
// the interface temperatures of the closed form against the solution (inner surface)
{
  const layers = bu.layers.filter((l) => !l.samePositionAsPrevious).map((l) => ({ d: l.thicknessM, lambda: 0, ...l })); void layers;
  const pr = pos.map((p) => { let a = 0, f = 0; for (const l of p) { const fr = l.areaFraction == null ? 1 : l.areaFraction; a += fr * lam(l.material); f += fr; } return { d: p[0].thicknessM, lambda: a / f }; }).reverse();
  const T = interfaceTemperatures(pr, 0.13, 0.04, P.Ti, P.Te), Rs = filmCoefficient(0.13);
  check("closed form: wallUValue equals the page's U", wallUValue(pr, 0.13, 0.04), Upage, 1e-12);
  check("closed form: inner surface temperature Ti - q Rsi", T[0], P.Ti - Upage * (P.Ti - P.Te) * 0.13, 1e-12);
  ok("film coefficient is 1 / R", Math.abs(Rs - 1 / 0.13) < 1e-12);
  check("temperature factor of the plain wall run (film 0.25) equals the closed form", wp.fRsi, temperatureFactor(P.Ti - (wallUValue(pr, 0.25, 0.04)) * (P.Ti - P.Te) * 0.25, P.Te, P.Ti), 1e-9);
}

// ---- conservation, values
for (const id of SECTION_IDS) {
  const r = results[id];
  ok(`${id}: flux conservation error ${r.conservationError.toExponential(2)} < 1e-9`, r.conservationError < 1e-9);
  ok(`${id}: status verified (conservation and the plain wall)`, r.verified === true);
}
const rg = { "slab-edge": [0.0, 0.6], window: [0.0, 0.4], cellar: [0.2, 2.0] };
for (const id of Object.keys(rg)) ok(`${id}: psi ${results[id].psi.toFixed(4)} W/(m K) is plausible (${rg[id][0]} to ${rg[id][1]})`, results[id].psi > rg[id][0] && results[id].psi < rg[id][1]);
for (const id of ["wall-plain", "slab-edge", "window"]) { const r = results[id]; ok(`${id}: minimum inner surface temperature ${r.tsiMin.T.toFixed(2)} C lies between outdoor and indoor`, r.tsiMin.T > P.Te && r.tsiMin.T < P.Ti); ok(`${id}: fRsi ${r.fRsi.toFixed(3)} lies between 0 and 1`, r.fRsi > 0 && r.fRsi < 1); }
ok("the window's coldest inner point is colder than the slab edge's, which is colder than the plain wall's", results.window.tsiMin.T < results["slab-edge"].tsiMin.T && results["slab-edge"].tsiMin.T < wp.tsiMin.T);
ok("cellar: the temperature factor is not given (not a heated room)", results.cellar.fRsi === null);
ok("the window's frame width from the frame share is 0.10 m", Math.abs(buildSection(ctx, "window", P).frameWidth - 0.1) < 1e-9);
notes.values = Object.fromEntries(SECTION_IDS.map((id) => [id, { psi: +results[id].psi.toFixed(5), L2D: +results[id].L2D.toFixed(5), TsiMin: results[id].tsiMin && +results[id].tsiMin.T.toFixed(2), fRsi: results[id].fRsi && +results[id].fRsi.toFixed(3), PhiW_per_m: +results[id].Phi.toFixed(3), cells: results[id].grid.cells, ms: results[id].ms }]));

// ---- psi independent of the length of the plain parts
for (const id of ["slab-edge", "window", "cellar"]) {
  const a = results[id], b = await runSection(ctx, id, { ...P, extend: 0.5 }, solve), c = await runSection(ctx, id, { ...P, extend: 1.0 }, solve);
  check(`${id}: psi with the plain parts 0.5 m longer changes by < 1e-3 (relative)`, b.psi, a.psi, 1e-3);
  check(`${id}: psi with the plain parts 1.0 m longer changes by < 1e-3 (relative)`, c.psi, a.psi, 1e-3);
  notes[`extend-${id}`] = { psi: +a.psi.toFixed(6), plus05: +b.psi.toFixed(6), plus10: +c.psi.toFixed(6) };
}
// ---- psi at refinements 1 to 3 (and 4): the change shrinks
for (const id of ["slab-edge", "window", "cellar"]) {
  const lv = await psiLevels(ctx, id, P, solve, [1, 2, 3, 4]);
  notes[`levels-${id}`] = lv.map((o) => ({ level: o.level, psi: +o.psi.toFixed(5), cells: o.cells, changePct: o.change == null ? null : +(100 * o.change).toFixed(2), ms: o.ms }));
  ok(`${id}: psi at levels 1, 2, 3: ${lv.slice(0, 3).map((o) => o.psi.toFixed(4)).join(", ")}; the change shrinks (${Math.abs(lv[1].diff).toExponential(2)} then ${Math.abs(lv[2].diff).toExponential(2)})`, Math.abs(lv[2].diff) < Math.abs(lv[1].diff));
  ok(`${id}: level 4 (${lv[3].psi.toFixed(4)}) is closer to level 3 than level 3 is to level 2`, Math.abs(lv[3].diff) < Math.abs(lv[2].diff));
  for (const o of lv) ok(`${id}: level ${o.level}: ${o.cells} cells`, o.cells > 100);
}
ok("the window section changes by under 10 % between levels 3 and 4 (a corner singularity converges slowly) and the slab edge and cellar by under 1 %", Math.abs(notes["levels-window"][3].changePct) < 10 && Math.abs(notes["levels-slab-edge"][3].changePct) < 1 && Math.abs(notes["levels-cellar"][3].changePct) < 1);

// ---- the grid has a line at every interface, and a cell has the conductivity of the rectangle it is in
for (const id of SECTION_IDS) {
  const def = buildSection(ctx, id, P);
  for (const lv of [1, 3]) {
    const { input, ridx } = buildInput(ctx, def, P, lv), has = (a, x) => { for (const y of a) if (Math.abs(y - x) < 1e-7) return true; return false; };
    const miss = [];
    for (const r of def.rects) for (const [a, x] of [[input.xs, r.u0], [input.xs, r.u1], [input.ys, r.v0], [input.ys, r.v1]]) if (!has(a, x)) miss.push(x);
    ok(`${id} at level ${lv}: a grid line at all ${def.rects.length * 4} rectangle edges (${input.xs.length} x ${input.ys.length} lines)`, miss.length === 0, miss.join(","));
    let bad = 0; for (let c = 0; c < ridx.length; c++) if (ridx[c] && Math.abs(input.k[c] - def.rects[ridx[c] - 1].lambda) > 0) bad++;
    ok(`${id} at level ${lv}: every cell has the conductivity of its rectangle`, bad === 0);
    let e = 0; for (let c = 0; c < input.edges.length; c++) if (input.edges[c] > 0) e++;
    ok(`${id} at level ${lv}: exposed sides carry a boundary (${e})`, e > 10);
  }
}
ok("the refinement levels are coarse to fine", LEVELS[1].h > LEVELS[2].h && LEVELS[2].h > LEVELS[3].h && LEVELS[3].h > LEVELS[4].h);

// ---- a change of conductivity moves the result in the expected direction, and the hash follows
{
  const rc = "mat-concrete-rc-c25-30", up = makeContext(data, { lambda: (id) => (id === rc ? 3.45 : undefined) });
  const a = results["slab-edge"], b = await runSection(up, "slab-edge", P, solve);
  ok(`slab edge: lambda of the reinforced concrete 2.3 -> 3.45 raises the heat flow (L2D ${a.L2D.toFixed(4)} -> ${b.L2D.toFixed(4)}) and psi (${a.psi.toFixed(4)} -> ${b.psi.toFixed(4)})`, b.L2D > a.L2D && b.psi > a.psi);
  ok("the input hash changes with the conductivity and not with a repeat", a.hash !== b.hash && a.hash === (await runSection(ctx, "slab-edge", P, solve)).hash);
  const eps = "mat-insulation-eps-wall", w2 = makeContext(data, { lambda: (id) => (id === eps ? 0.07 : undefined) }), c = await runSection(w2, "wall-plain", P, solve);
  ok(`plain wall: lambda of the EPS doubled raises the wall's U (${wp.plainCheck.uFlow.toFixed(4)} -> ${c.plainCheck.uFlow.toFixed(4)}) and the run follows the new page U (${c.plainCheck.relError.toExponential(1)})`, c.Phi > wp.Phi && c.plainCheck.relError < 1e-9);
  const xps = "mat-insulation-xps", x2 = makeContext(data, { lambda: (id) => (id === xps ? 0.07 : undefined) }), d = await runSection(x2, "slab-edge", P, solve);
  ok(`slab edge: lambda of the XPS doubled raises the heat flow (${a.L2D.toFixed(4)} -> ${d.L2D.toFixed(4)})`, d.L2D > a.L2D);
}
// ---- where the sections are cut and what they idealise
{
  const fp = data.basement.extent.footprint, guids = new Set([...data.structure.elements.map((e) => e.guid).filter(Boolean), ...data.openings.map((o) => o.guid)]);
  const ids = new Set([...data.structure.elements.map((e) => e.id).filter(Boolean), ...data.basement.elements.map((e) => e.id)]);
  for (const id of SECTION_IDS) {
    const def = buildSection(ctx, id, P), pl = def.plane;
    ok(`${id}: the plane is inside the footprint in x (${pl.origin[0].toFixed(2)})`, pl.origin[0] >= fp[0] && pl.origin[0] <= fp[2]);
    const bad = def.idealises.filter((x) => { const k = x.iri.replace("https://w3id.org/rete/cad/fzk-haus/sys/", "").replace("https://w3id.org/rete/cad/fzk-haus/", ""); return !(guids.has(k) || ids.has(k)); });
    ok(`${id}: ${def.idealises.length} idealised elements all exist in the data`, bad.length === 0, bad.map((x) => x.iri).join(","));
  }
  const wp2 = buildSection(ctx, "wall-plain", P), sw = data.openings.filter((o) => o.wall === "16DNNqzfP2thtfaOflvsKA");
  ok("the plain wall is cut away from every opening of that wall", sw.every((o) => wp2.plane.origin[0] < o.box[0][0] - 0.2 || wp2.plane.origin[0] > o.box[1][0] + 0.2));
}
const w = (s, n) => String(s).padEnd(n).slice(0, n);
console.log(w("check", 150) + w("computed", 14) + w("expected", 14) + w("rel.err", 10) + w("tol", 9) + "pass");
for (const r of rows) console.log(w(r.name, 150) + w(typeof r.c === "number" ? fmt(r.c) : "", 14) + w(typeof r.e === "number" ? fmt(r.e) : "", 14) + w(typeof r.err === "number" ? r.err.toExponential(2) : "", 10) + w(typeof r.tol === "number" ? r.tol : "", 9) + (r.pass ? "ok" : "FAIL"));
const pass = fails.length === 0;
console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", checks: rows.length, passed: rows.filter((r) => r.pass).length, notes, fails }, null, 2));
process.exit(pass ? 0 : 1);
void HERE;
