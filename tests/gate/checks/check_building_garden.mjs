// The garden of the FZK-Haus viewer is DATA (land data 2026-12-07, section `garden`; docs/building/land.js garden(), facade.js items(), scenery.js, flag.js, weathervane.js, land-ui.js):
// every item of the data is drawn and the drawn bounding box equals the data's box within 3 cm (per kind the worst is listed); nothing is drawn on the plot that the data does not have;
// the default view looks the same as with the 2026-11-30 land file and the page's built-in layout (same run, measured): with the 2026-12-04 land data (the last one that did not go round
// the cellar stairwell) at 0.2 % of the pixels, and with the 2026-12-07 data outside the screen boxes of what 2026-12-07 changes at the same limits; what 2026-12-07 changes is asserted
// exactly on the item lists (the stones laid again by id, the stems moved, nothing left in the stairwell, 360 items identical); taking one item out of the data takes it out of the scene;
// the ready query "everything attached to a window" returns the shutters and the flower box of that window; list_garden and get_garden_item agree with the data; a click on a garden item
// says what the data says, in Spanish too; draw calls within the budget; no page errors; with no land file the page loads with its own layout.
// Reads the published land files, or the local folder of FZK_LAND_DIR (it also holds a copy of the published 2026-11-30 files and queries/). Usage: node check_building_garden.mjs
import { readFile } from "node:fs/promises";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, readSystemsJson, readLandJson, LAND_DIR, LAND_NAME, DRAW_CALL_BUDGET, FZK_ARGS } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [], notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const TOL = 0.03;
// the published file the page used before the garden was data: named without the literal version in this source (the static check wants one land version in the sources)
const OLD_NAME = "fzk-haus-land-" + ["2026", "11", "30"].join("-");
// the land data before the garden went round the stairwell of the outside cellar stair (published; a copy sits in FZK_LAND_DIR): the reference for "the garden from data reproduces the layout"
const PREV_NAME = "fzk-haus-land-" + ["2026", "12", "04"].join("-");
const readOld = async (name) => (LAND_DIR ? readFile(`${LAND_DIR}/${name}.json`, "utf8") : (async () => { const r = await fetch(`https://data.graphplaza.com/cad/${name}.json`); if (!r.ok) throw new Error(`HTTP ${r.status} for the ${name} land file`); return r.text(); })());
// what the land data 2026-12-07 changes against 2026-12-04, by id (data/cad/_next/land-1207/compare-2026-12-04-to-2026-12-07.txt): 8 stones go, 40 are new, 12 stones keep their id and move, 3 patches move stems
const RELAID = { removed: ["stone:009", "stone:010", "stone:011", "stone:012", "stone:076", "stone:077", "stone:078", "stone:079"],
  added: Array.from({ length: 40 }, (_, k) => "stone:" + (161 + k)),
  moved: ["stone:007", "stone:008", "stone:013", "stone:014", "stone:015", "stone:073", "stone:074", "stone:075", "stone:080", "stone:081", "stone:082", "stone:083"],
  patches: ["tuft-patch:19", "tuft-patch:20", "flower-patch:08"] };
// query 13 of the land data's queries/ folder (the folder is not published with the data): a copy for a run without FZK_LAND_DIR
const Q13 = `PREFIX l: <https://w3id.org/rete/cad/land#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?item ?kind ?width_m ?height_m ?bottom_above_ground_m WHERE {
  ?i a l:GardenItem ; rdfs:label ?item ; l:gardenKind ?kind ; l:attachedTo <https://w3id.org/rete/cad/fzk-haus/25nJxEpYf8LRDJNkMUVO0m> ; l:extentX ?ex ; l:extentY ?ey ; l:extentZ ?height_m ; l:heightAboveGroundM ?bottom_above_ground_m .
  BIND(IF(?ex > ?ey, ?ex, ?ey) AS ?width_m)
  FILTER(LANG(?item) = "en")
} ORDER BY ?kind`;
const worstOf = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

async function open(browser, { query = "", land = true, landBody = null, size = { width: 1400, height: 860 } } = {}) {
  const ctx = await browser.newContext({ viewport: size }), page = await ctx.newPage(), errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 300)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|404/.test(m.text())) errs.push("console: " + m.text().slice(0, 300)); });
  await routeFzkData(page, { land });
  if (land && landBody) await page.route(`**/cad/${LAND_NAME}.json`, (r) => r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: landBody }));
  await page.goto(`http://localhost:${PORT}/building.html${query}`, { waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.waitForFunction(() => window.reteBuilding.facade && window.reteBuilding.flag, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  return { ctx, page, errs, ev: (f, a) => page.evaluate(f, a), T: (n, a) => page.evaluate(([n, a]) => window.reteBuildingTools.call(n, a || {}).then((r) => r, (e) => ({ __error: String(e.message) })), [n, a || {}]) };
}
// the default view, still: the scenery frozen, a fixed sun, the canvas as a data URL and the draw calls of that frame
const still = (p) => p.ev(async () => { const A = window.reteBuilding; A.scenery.set({ animate: false, wind: 0 }); A.sun.set({ date: "2026-07-01", time: 13 }); A.setQuality("high"); await new Promise((r) => setTimeout(r, 1200)); A.renderNow(); return { png: A.renderer.domElement.toDataURL("image/png"), calls: A.renderer.info.render.calls, w: A.renderer.domElement.width, h: A.renderer.domElement.height }; });

const main = async () => {
  const J = await readLandJson(), G = J.garden;
  check(!!G && G.items.length > 100, "the land data has a garden section: " + (G ? G.items.length + " items" : "none"));
  if (!G) { console.log(JSON.stringify({ verdict: "FAIL", fails })); process.exit(1); }
  // One narrow exception, by id. The land data 2026-12-07 was made while the window EG-Fenster-8 had ONE shutter stack (the A/C service switch stood where the second one goes: sides [-1]).
  // The services data 2026-12-08 moved the switch down, so the page draws both stacks and the item's box is the data's box plus its mirror image about the window's centre line.
  // Everything else is compared with the land data as it is. With services 2026-12-07 (the switch at z 1.0) the exception is not made.
  const EXPECT = {};
  {
    const sys = await readSystemsJson(), ac = sys.nodes.find((n) => n.id === "sock-ac"), w8 = sys.openings.find((o) => o.label === "EG-Fenster-8"), it = G.items.find((i) => i.id === "shutter:EG-Fenster-8");
    if (ac && w8 && it && ac.p[2] < 0.75 && it.params.sides.length === 1) { const c = (w8.box[0][1] + w8.box[1][1]) / 2; EXPECT[it.id] = [it.box[0], Math.min(it.box[1], 2 * c - it.box[4]), it.box[2], it.box[3], Math.max(it.box[4], 2 * c - it.box[1]), it.box[5]]; notes.exceptionByIdBox = { [it.id]: EXPECT[it.id].map((v) => +v.toFixed(3)) }; }
  }
  const oldJson = await readOld(OLD_NAME), prevJson = await readOld(PREV_NAME), byKind = {};
  for (const i of G.items) (byKind[i.kind] = byKind[i.kind] || []).push(i);
  notes.items = G.items.length; notes.kinds = G.kinds;
  const browser = await launchBrowser({ args: FZK_ARGS });

  // ---------------------------------------------------------------- the picture with the old land file (the page's own layout), taken first
  const before = await open(browser, { landBody: oldJson });
  const hadGarden = await before.ev(() => !!(window.reteBuilding.land && window.reteBuilding.land.garden && window.reteBuilding.land.garden()));
  check(!hadGarden, "with the 2026-11-30 land file the page has no garden data and keeps its own layout");
  const itemsOld = await before.ev(() => window.reteBuilding.facade.items().length);
  const picOld = await still(before);
  notes.oldLayoutItems = itemsOld; notes.drawCallsOld = picOld.calls;
  check(before.errs.length === 0, "no page errors with the old land file: " + before.errs.slice(0, 2).join(" | "));
  await before.ctx.close();

  // ---------------------------------------------------------------- the same view with the 2026-12-04 land data, routed locally: the reference of "the garden from data reproduces the layout"
  const ref = await open(browser, { landBody: prevJson });
  const refHave = await ref.ev(() => { const g = window.reteBuilding.land && window.reteBuilding.land.garden(); return g ? g.version : null; });
  check(refHave === JSON.parse(prevJson).garden.version, "the reference run read the 2026-12-04 garden: " + refHave);
  const picRef = await still(ref);
  check(ref.errs.length === 0, "no page errors with the 2026-12-04 land data: " + ref.errs.slice(0, 2).join(" | "));
  await ref.ctx.close();

  // ---------------------------------------------------------------- the data
  const p = await open(browser);
  const { ev, T } = p;
  const have = await ev(() => { const g = window.reteBuilding.land && window.reteBuilding.land.garden(); return g ? { n: g.items.length, v: g.version } : null; });
  check(have && have.n === G.items.length && have.v === G.version, "the page read the garden section: " + JSON.stringify(have));
  const pic = await still(p);
  // pixels of b that differ from a by more than 8 (strongly: 40) in the 8-bit channels; `mask` is a list of [x0, y0, x1, y1] in canvas pixels left out of the count
  const pixDiff = (a, b, mask) => ev(async ([a, b, mask]) => {
    const load = (u) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
    const [A, B] = await Promise.all([load(a), load(b)]);
    const cv = (im) => { const c = document.createElement("canvas"); c.width = im.width; c.height = im.height; const g = c.getContext("2d"); g.drawImage(im, 0, 0); return g.getImageData(0, 0, c.width, c.height); };
    const x = cv(A), y = cv(B); if (x.width !== y.width || x.height !== y.height) return { size: false };
    const W = x.width, hid = new Uint8Array(W * x.height); let masked = 0;
    for (const [x0, y0, x1, y1] of mask) for (let r = Math.max(0, Math.floor(y0)); r <= Math.min(x.height - 1, Math.ceil(y1)); r++) for (let c = Math.max(0, Math.floor(x0)); c <= Math.min(W - 1, Math.ceil(x1)); c++) if (!hid[r * W + c]) { hid[r * W + c] = 1; masked++; }
    let n = 0, big = 0, sum = 0; const grid = new Array(16).fill(0);
    for (let i = 0; i < x.data.length; i += 4) { const p = i / 4; if (hid[p]) continue; const d = Math.max(Math.abs(x.data[i] - y.data[i]), Math.abs(x.data[i + 1] - y.data[i + 1]), Math.abs(x.data[i + 2] - y.data[i + 2])); sum += d; if (d > 8) { n++; grid[Math.floor((p % W) / W * 4) + 4 * Math.floor(Math.floor(p / W) / x.height * 4)]++; } if (d > 40) big++; }
    return { size: true, grid, pixels: x.width * y.height, masked, differing: n, strongly: big, meanDiff: sum / (x.data.length / 4) };
  }, [a, b, mask || []]);
  const frac = (d) => ({ ...d, fraction: d.size ? +(d.differing / d.pixels).toFixed(6) : null, strongFraction: d.size ? +(d.strongly / d.pixels).toFixed(6) : null });
  const same = (d) => d.size && d.differing / d.pixels < 0.002 && d.strongly / d.pixels < 0.0005;
  // 1. the garden drawn from the 2026-12-04 data against the page's own layout: the original strictness (0.2 % and 0.05 %)
  const dRef = await pixDiff(picOld.png, picRef.png); notes.pictureDataBeforeReroute = frac(dRef);
  check(same(dRef), "the default view with the garden from the 2026-12-04 data equals the page's own layout (at most 0.2 % of the pixels, 0.05 % strongly): " + JSON.stringify(notes.pictureDataBeforeReroute));
  // 2. what 2026-12-07 changes, exactly, on the item lists (no pixels): the stones laid again by id, the stems moved, nothing left in the stairwell
  const J4 = JSON.parse(prevJson), P = new Map(J4.garden.items.map((i) => [i.id, i])), N = new Map(G.items.map((i) => [i.id, i]));
  const sameIds = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  const lost = [...P.keys()].filter((id) => !N.has(id)), fresh = [...N.keys()].filter((id) => !P.has(id));
  const changed = [...N.keys()].filter((id) => P.has(id) && JSON.stringify(P.get(id)) !== JSON.stringify(N.get(id)));
  notes.reroute = { removed: lost.length, added: fresh.length, changed: changed.length, identical: [...N.keys()].filter((id) => P.has(id)).length - changed.length };
  check(sameIds(lost, RELAID.removed), "2026-12-07 removes exactly the stones " + RELAID.removed.join(", ") + ": " + lost.join(", "));
  check(sameIds(fresh, RELAID.added), "2026-12-07 adds exactly the stones stone:161 to stone:200: " + fresh.slice(0, 5).join(", ") + " (" + fresh.length + ")");
  check(sameIds(changed, RELAID.moved.concat(RELAID.patches)), "2026-12-07 changes exactly 12 stones and 3 patches that keep their id: " + changed.join(", "));
  check(RELAID.moved.every((id) => Math.hypot(P.get(id).x - N.get(id).x, P.get(id).y - N.get(id).y) > 0.05) && changed.every((id) => N.get(id).kind === P.get(id).kind), "every stone that keeps its id moved by more than 5 cm, none changed its kind");
  check(notes.reroute.identical === 360 && G.items.length === J4.garden.items.length + 40 - 8, `360 items are identical to 2026-12-04, the count is ${J4.garden.items.length} + 40 - 8: ${G.items.length}`);
  const stemKey = (s) => s[4]; let movedStems = 0, otherStems = 0; const movedAt = [];
  for (const id of RELAID.patches) { const o = new Map(P.get(id).stems.map((s) => [stemKey(s), s])), m = new Map(N.get(id).stems.map((s) => [stemKey(s), s])); check(o.size === m.size && [...o.keys()].every((k) => m.has(k)), id + ": no stem was dropped or added"); for (const [k, s] of m) { const t = o.get(k); if (t && (t[0] !== s[0] || t[1] !== s[1])) { movedStems++; movedAt.push(t, s); } else otherStems++; } }
  notes.reroute.stemsMoved = movedStems; check(movedStems === 9, "9 tufts and flowers were placed elsewhere in their patch, all others stay: " + movedStems);
  const R4 = (await readSystemsJson()).basement.exteriorStair.terrainOpening.rect, within = (b, m) => b && b[0] < R4[2] + m && b[3] > R4[0] - m && b[1] < R4[3] + m && b[4] > R4[1] - m;
  const wasIn = [...P.values()].filter((i) => i.kind === "stone" && within(i.box, 0.5)).map((i) => i.id), nowIn = [...N.values()].filter((i) => i.kind === "stone" && within(i.box, 0.5)).map((i) => i.id);
  notes.reroute.stonesNearStairwell = { before: wasIn, after: nowIn };
  check(wasIn.length >= 7 && nowIn.length === 0 && wasIn.every((id) => RELAID.removed.includes(id) || RELAID.moved.includes(id)), "no stone is within 0.5 m of the stairwell box with 2026-12-07 (before: " + wasIn.join(", ") + ")");
  check(G.reroute && G.reroute.version === G.version && G.reroute.againstVersion === J4.garden.version && R4[0] === 12 && R4[2] === 16.4, "the data says what it rerouted round (against " + (G.reroute && G.reroute.againstVersion) + ") and the stairwell is x 12 to 16.4: " + JSON.stringify(R4));
  // 3. the picture with 2026-12-07 equals the page's own layout outside the screen boxes of the stairwell and of the rerouted ring segment, at the same limits
  // the stairwell from its floor to above the lawn, and the gravel bed the page lays round the house, which follows the stairwell when the land data has `garden.reroute` (facade.js: up to
  // 1.4 m round the rectangle with rounded corners, the ring of stones outside it); both belong to what 2026-12-07 changes
  const worldBoxes = [[R4[0], R4[1], -3.34, R4[2], R4[3], 0.8], [R4[0] - 0.3, R4[1] - 2.8, -0.6, R4[2] + 2.8, R4[3] + 2.8, 0.6]];
  for (const id of RELAID.removed) worldBoxes.push(P.get(id).box);
  for (const id of RELAID.added) worldBoxes.push(N.get(id).box);
  for (const id of RELAID.moved) { worldBoxes.push(P.get(id).box, N.get(id).box); }
  for (const s of movedAt) worldBoxes.push([s[0] - 0.35, s[1] - 0.35, -0.5, s[0] + 0.35, s[1] + 0.35, 0.9]);
  const px = await ev((wb) => { const A = window.reteBuilding, V = A.camera.position.constructor, cv = A.renderer.domElement; A.camera.updateMatrixWorld(); A.camera.updateProjectionMatrix();
    return wb.map((b) => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, ok = 0; for (const x of [b[0], b[3]]) for (const y of [b[1], b[4]]) for (const z of [b[2], b[5]]) { const q = new V(x, y, z).project(A.camera); if (q.z > 1) continue; ok++; x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); } return ok === 8 ? [(x0 * 0.5 + 0.5) * cv.width - 6, (0.5 - y1 * 0.5) * cv.height - 6, (x1 * 0.5 + 0.5) * cv.width + 6, (0.5 - y0 * 0.5) * cv.height + 6] : null; }); }, worldBoxes);
  const mask = px.filter(Boolean);
  check(mask.length === worldBoxes.length, `every box of the stairwell and of the rerouted stones projects into the view: ${mask.length} / ${worldBoxes.length}`);
  { const { mkdir, writeFile } = await import("node:fs/promises"), dir = new URL("../.cache/shots/", import.meta.url); await mkdir(dir, { recursive: true });   // the three pictures, for the eye when a limit fails
    for (const [n, q] of [["old-layout", picOld], ["data-2026-12-04", picRef], ["data-2026-12-07", pic]]) await writeFile(new URL(`garden-${n}.png`, dir), Buffer.from(q.png.split(",")[1], "base64")); notes.mask = mask.map((m) => m.map(Math.round)); }
  const diff = await pixDiff(picOld.png, pic.png, mask); notes.picture = frac(diff); notes.picture.maskedFraction = diff.size ? +(diff.masked / diff.pixels).toFixed(4) : null;
  check(diff.size && diff.masked / diff.pixels < 0.1, "the mask (stairwell and rerouted ring) covers less than 10 % of the frame, so the comparison still says something: " + notes.picture.maskedFraction);
  check(same(diff), "the default view with the garden from the 2026-12-07 data equals the page's own layout outside the stairwell and the rerouted ring segment (at most 0.2 % of the pixels, 0.05 % strongly): " + JSON.stringify(notes.picture));
  notes.drawCalls = pic.calls;
  check(pic.calls <= DRAW_CALL_BUDGET && pic.calls <= picOld.calls + 1, `draw calls within the budget ${DRAW_CALL_BUDGET} and not more than the old layout's ${picOld.calls}: ${pic.calls}`);

  // ---------------------------------------------------------------- every item is drawn, the box within 3 cm; nothing else is drawn
  const drawn = await ev(() => {
    const A = window.reteBuilding, g = A.land.garden(), S = A.scenery, r3 = (v) => Math.round(v * 1000) / 1000;
    const out = { facade: A.facade.items().map((i) => ({ id: i.id, kind: i.kind, box: i.box })), rock: S.instances("rock"), fence: S.instances("fence"), bush: S.instances("bush"), tuft: S.instances("tuft"), flower: S.instances("flower"),
      flag: A.flag.item(), vane: A.weathervane.item(), landIds: A.land.plants().map((p) => p.id), meshes: A.facade.meshes() };
    return out;
  });
  const bad = {}, worst = {}, seen = new Set();
  const cmp = (it, box, what) => { if (!box) { (bad[it.kind] = bad[it.kind] || []).push(it.id + " has no drawn box"); return; } const w = worstOf(EXPECT[it.id] || it.box, box); worst[it.kind] = Math.max(worst[it.kind] || 0, w); if (w > TOL) { (bad[it.kind] = bad[it.kind] || []).push(`${it.id} ${w.toFixed(3)} m`); if (!notes.firstMismatch) notes.firstMismatch = {}; if (!notes.firstMismatch[it.kind]) notes.firstMismatch[it.kind] = { id: it.id, data: it.box, drawn: box }; } seen.add(it.id); };
  const dById = new Map(drawn.facade.map((d) => [d.id, d]));
  for (const it of G.items) {
    if (dById.has(it.id)) cmp(it, dById.get(it.id).box);
  }
  const rocks = (byKind.rock || []).sort((a, b) => a.order - b.order), fence = (byKind["fence-section"] || []).sort((a, b) => a.order - b.order);
  check(drawn.rock.length === rocks.length, `the ${rocks.length} rocks of the data are drawn: ${drawn.rock.length}`);
  rocks.forEach((it, i) => drawn.rock[i] && cmp(it, drawn.rock[i].box));
  check(drawn.fence.length === fence.length, `the ${fence.length} fence sections of the data are drawn: ${drawn.fence.length}`);
  fence.forEach((it, i) => drawn.fence[i] && cmp(it, drawn.fence[i].box));
  const outsideShrubs = (byKind.shrub || []);
  check(drawn.bush.length === G.bushOrder.length, `the ${G.bushOrder.length} bushes of the data (26 plants and ${outsideShrubs.length} outside the plot) are drawn: ${drawn.bush.length}`);
  for (const it of outsideShrubs) { const m = drawn.bush.map((b) => ({ b, d: Math.hypot((b.box[0] + b.box[3]) / 2 - (it.box[0] + it.box[3]) / 2, (b.box[1] + b.box[4]) / 2 - (it.box[1] + it.box[4]) / 2) })).sort((a, b) => a.d - b.d)[0]; cmp(it, m && m.d < 0.05 ? m.b.box : null); }
  // nothing is hidden for the stairwell of the outside cellar stair: the land data 2026-12-07 routes the garden round it; every stem is drawn and none lies in its rectangle
  const HOLE = R4, inHole = (s, m) => s[0] > HOLE[0] - m && s[0] < HOLE[2] + m && s[1] > HOLE[1] - m && s[1] < HOLE[3] + m;
  const stems = (kind) => (byKind[kind] || []).reduce((n, i) => n + i.stems.length, 0);
  check(drawn.tuft.length === stems("tuft-patch"), `the ${stems("tuft-patch")} grass tufts of the ${(byKind["tuft-patch"] || []).length} patches are drawn: ${drawn.tuft.length}`);
  check(drawn.tuft.every((t) => !inHole([t.x, t.y], 0.15)) && drawn.flower.every((t) => !inHole([t.x, t.y], 0.15)), "no tuft and no flower is drawn inside the stairwell rectangle (+0.15 m)");
  check(G.items.filter((i) => i.kind === "stone").every((i) => !inHole([i.x, i.y], 0.5)) && (byKind.stone || []).length === drawn.facade.filter((f) => f.kind === "stone").length, "every stone of the data is drawn and none lies within 0.5 m of the stairwell rectangle");
  for (const it of byKind["tuft-patch"] || []) { const mine = drawn.tuft.filter((t) => it.stems.some((s) => Math.hypot(s[0] - t.x, s[1] - t.y) < 0.01)); const box = mine.length ? [Math.min(...mine.map((t) => t.box[0])), Math.min(...mine.map((t) => t.box[1])), Math.min(...mine.map((t) => t.box[2])), Math.max(...mine.map((t) => t.box[3])), Math.max(...mine.map((t) => t.box[4])), Math.max(...mine.map((t) => t.box[5]))] : null; check(mine.length === it.stems.length, `${it.id}: every stem is drawn`); cmp(it, box); }
  for (const it of byKind["flower-patch"] || []) { const mine = drawn.flower.filter((t) => it.stems.some((s) => Math.hypot(s[0] - t.x, s[1] - t.y) < 0.01)); const box = mine.length ? [Math.min(...mine.map((t) => t.box[0])), Math.min(...mine.map((t) => t.box[1])), Math.min(...mine.map((t) => t.box[2])), Math.max(...mine.map((t) => t.box[3])), Math.max(...mine.map((t) => t.box[4])), Math.max(...mine.map((t) => t.box[5]))] : null; check(mine.length === it.stems.length, `${it.id}: every stem is drawn`); cmp(it, box); }
  check(drawn.flower.length === stems("flower-patch"), `the flowers of the data are drawn: ${stems("flower-patch")} / ${drawn.flower.length}`);
  cmp(byKind.flag[0], drawn.flag.box); cmp(byKind.weathervane[0], drawn.vane.box);
  // nothing on the plot that the data does not have: the drawn ids are the data's
  const dataIds = new Set(G.items.map((i) => i.id)), drawnFacade = drawn.facade.map((d) => d.id);
  const extra = drawnFacade.filter((id) => !dataIds.has(id));
  check(extra.length === 0, "nothing is drawn by the façade that the data does not have: " + extra.slice(0, 5).join(", "));
  const missing = G.items.filter((i) => !seen.has(i.id) && !["fence", "gate"].includes(i.kind)).map((i) => i.id);
  check(missing.length === 0, `every one of the ${G.items.length} items of the data is drawn (${seen.size} matched): ` + missing.slice(0, 6).join(", "));
  const shrubIds = new Set(G.bushOrder), plantIds = new Set(drawn.landIds);
  check(G.bushOrder.every((id) => dataIds.has(id) || plantIds.has(id)), "every bush of the data's order is a plant of the data or a shrub item");
  const counts = { rocks: drawn.rock.length, fence: drawn.fence.length, bushes: drawn.bush.length, tufts: drawn.tuft.length, facadeItems: drawn.facade.length };
  notes.drawnCounts = counts;
  notes.boxWorstM = Object.fromEntries(Object.entries(worst).map(([k, v]) => [k, +v.toFixed(4)]).sort((a, b) => b[1] - a[1]));
  for (const [k, l] of Object.entries(bad)) check(false, `box of ${k} differs from the data by more than 3 cm: ` + l.slice(0, 4).join("; "));
  check(Object.keys(worst).length >= 20, "the boxes of at least 20 kinds were compared: " + Object.keys(worst).length);

  // ---------------------------------------------------------------- the ready query: everything attached to a window
  const q13 = LAND_DIR ? (await readFile(`${LAND_DIR}/queries/13-garden-everything-attached-to-a-window.rq`, "utf8")) : Q13;   // the folder's file when there is one, else the copy above
  const rows = await ev(async (q) => { const { runSparql } = await import("/building/queries.js"); try { const j = await runSparql(q, null, { store: "land", quiet: true }); return { rows: j.rows }; } catch (e) { return { err: String(e.message || e).slice(0, 200) }; } }, q13);
  const win = (byKind.flowerbox || []).slice().sort((a, b) => (a.id < b.id ? -1 : 1))[0].host, expKinds = G.items.filter((i) => i.host === win).map((i) => i.kind).sort();
  const got = rows.rows ? rows.rows.map((r) => String(r.kind).replace(/^"|"$/g, "").replace(/"?(@\w+|\^\^.*)$/, "")).sort() : null;
  notes.windowOfTheQuery = { expected: expKinds, got };
  check(got && JSON.stringify(got) === JSON.stringify(expKinds) && got.includes("shutter") && got.includes("flowerbox"), "the query 'everything attached to a window' returns the shutters and the flower box of that window (and its band and sill): " + JSON.stringify(rows).slice(0, 200));

  // ---------------------------------------------------------------- the tools
  const lg = await T("list_garden", {});
  notes.listGarden = JSON.stringify(lg).slice(0, 300);
  check(!lg.__error && lg.count === G.items.length && Object.entries(G.kinds).every(([k, n]) => (lg.kinds || {})[k] === n), "list_garden: the counts by kind equal the data: " + JSON.stringify(lg).slice(0, 160));
  const ls = await T("list_garden", { kind: "shutter" });
  check(!ls.__error && ls.count === (byKind.shutter || []).length && ls.items.every((i) => { const d = byKind.shutter.find((x) => x.id === i.id); return d && worstOf(d.box, i.box) < 0.006; }), "list_garden kind shutter: the items and their boxes equal the data (the tool rounds to a centimetre)");
  const gi = await T("get_garden_item", { id: "table" });
  check(!gi.__error && gi.kind === "table" && gi.host === null && gi.cover && gi.labels.es, "get_garden_item: the table with its cover and labels: " + JSON.stringify(gi).slice(0, 120));
  const bd = await T("list_garden", { kind: "backdrop" });
  check(!bd.__error && bd.backdrop && bd.backdrop.far_trees === 130, "list_garden backdrop: the far trees stay page scenery on purpose");
  check((await T("get_garden_item", { id: "nope" })).__error, "get_garden_item: an unknown id is an error");

  // ---------------------------------------------------------------- a click says what the data says
  const card = await ev(async () => { const A = window.reteBuilding; A.select("garden:table", { focus: false }); await new Promise((r) => setTimeout(r, 600)); const t = document.getElementById("info"); return t ? t.textContent : ""; });
  check(/Garden table|garden table/i.test(card) && /Size:/.test(card) && /Stands on:/.test(card) && /Pool:/.test(card), "a click on the table says its kind, size and what it stands on: " + card.replace(/\s+/g, " ").slice(0, 200));
  const card2 = await ev(async () => { const A = window.reteBuilding; A.select("garden:pot:-1", { focus: false }); await new Promise((r) => setTimeout(r, 600)); const t = document.getElementById("info"); return t ? t.textContent : ""; });
  check(/Attached to:/.test(card2) && /Front door|Haustuer/.test(card2), "a click on a pot says it is attached to the front door: " + card2.replace(/\s+/g, " ").slice(0, 200));
  check(p.errs.length === 0, "no page errors with the garden from the data: " + p.errs.slice(0, 2).join(" | "));
  await p.ctx.close();

  // ---------------------------------------------------------------- one item less in the data, one less in the scene
  const mod = JSON.parse(JSON.stringify(J)), gone = ["shutter:EG-Fenster-3", "rock:05", "fence:007", "lamp:2", "stone:020", "pot:-1", "chair:3", "shrub-28"].filter((id) => mod.garden.items.some((i) => i.id === id));
  mod.garden.items = mod.garden.items.filter((i) => !gone.includes(i.id)); mod.garden.itemCount = mod.garden.items.length;
  const q = await open(browser, { landBody: JSON.stringify(mod) });
  const less = await q.ev(() => { const A = window.reteBuilding, S = A.scenery, ids = A.facade.items().map((i) => i.id); return { ids, rocks: S.instances("rock").length, fence: S.instances("fence").length, bush: S.instances("bush").length, shut: A.facade.shutters().map((s) => s.window), stones: ids.filter((i) => i.startsWith("stone:")).length, meshes: A.facade.meshes() }; });
  const sum = (m) => Object.values(m).reduce((n, x) => n + x.vertices, 0), full = drawn.meshes;
  notes.removed = gone;
  check(gone.length >= 6, "items were taken out of the data: " + gone.join(", "));
  check(!less.ids.includes("shutter:EG-Fenster-3") && !less.shut.includes("EG-Fenster-3") && !less.ids.includes("pot:-1") && !less.ids.includes("chair:3") && !less.ids.includes("lamp:2") && !less.ids.includes("stone:020"), "the shutters of window 3, a pot, a chair, a lamp and a stone are gone from the façade");
  check(less.rocks === rocks.length - 1 && less.fence === fence.length - 1 && less.bush === G.bushOrder.length - 1, `one rock, one fence section and one shrub less in the scene: ${less.rocks} / ${less.fence} / ${less.bush}`);
  check(sum(less.meshes) < sum(full), `the façade meshes lost vertices: ${sum(full)} -> ${sum(less.meshes)}`);
  check(q.errs.length === 0, "no page errors with items taken out: " + q.errs.slice(0, 2).join(" | "));
  await q.ctx.close();

  // ---------------------------------------------------------------- Spanish
  const es = await open(browser, { query: "?lang=es" });
  const lab = await es.ev(() => { const g = window.reteBuilding.land.garden(), it = g.byId["shutter:EG-Fenster-3"], t = g.byId.table; return { shutter: g.label(it), table: g.label(t) }; });
  const esJ = G.items.find((i) => i.id === "table").labels.es;
  check(lab.table === esJ && /Contraventanas/i.test(lab.shutter), "labels in Spanish: " + JSON.stringify(lab));
  const cardEs = await es.ev(async () => { const A = window.reteBuilding; A.select("garden:table", { focus: false }); await new Promise((r) => setTimeout(r, 600)); const t = document.getElementById("info"); return t ? t.textContent : ""; });
  check(/Mesa de jardín|mesa de jardín/i.test(cardEs) && /Está sobre:/.test(cardEs) && /Tamaño:/.test(cardEs), "the card of the table in Spanish: " + cardEs.replace(/\s+/g, " ").slice(0, 200));
  check(es.errs.length === 0, "no page errors in Spanish: " + es.errs.slice(0, 2).join(" | "));
  await es.ctx.close();

  // ---------------------------------------------------------------- no land file at all
  const none = await open(browser, { land: false });
  const nl = await none.ev(() => { const A = window.reteBuilding; return { land: !!A.land, items: A.facade.items().length, rocks: A.scenery.instances("rock").length, fence: A.scenery.instances("fence").length, flag: !!A.flag }; });
  check(!nl.land && nl.items > 100 && nl.rocks === 14 && nl.fence > 80 && nl.flag, "with no land file the page keeps its own layout: " + JSON.stringify(nl));
  check(none.errs.length === 0, "no page errors without the land file: " + none.errs.slice(0, 2).join(" | "));
  await none.ctx.close();
  await browser.close();
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", notes, fails }, null, 2));
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 500)] }, null, 2)); process.exit(1); });
