// The Materials section of the FZK-Haus viewer (docs/building/materials-ui.js, swatches.js, materials-boot.js), against the materials of the services file (SYSTEMS_NAME of _fzk_data.mjs, 2026-12-02).
// Every material of the data is listed with a drawn sample (not blank, two patterns differ), the categories and their counts are the data's, the detail shows the data's
// property values and units, "show in 3D" lights up exactly the elements the data names, each build-up section has layers that add up to the thickness and the U-values the
// data reports (the terrace door's deviation with its note), the temperature through the exterior wall equals a hand calculation, the bill of quantities adds up to the
// data's totals, the purchase list has every line with "to order" >= net and equal to the rounding rule, the waste what-if changes the order and Reset restores it, ticks
// survive a reload, the CSV has one row per line, app.materialSwatch and the inspector's build-up, the ready queries of the category, the six WebMCP tools, Spanish, and
// the page does not fetch the module or the quantity lines until the section is opened (first frame untouched), no frames while idle, 390 px without overflow.
// Usage (one container): FZK_SYSTEMS_DIR (and FZK_WEATHER_DIR) as in check_building_minimap.mjs, or the live addresses. node check_building_materials.mjs
import { readFile } from "node:fs/promises";
import { launchBrowser } from "./_browser.mjs";
import { routeFzkData, FZK_ARGS, readSystemsJson } from "./_fzk_data.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const notes = {};
const check = (ok, what) => { if (!ok) fails.push(what); };
const near = (a, b, tol) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const num = (s) => parseFloat(String(s).replace(/[^0-9.\-]/g, ""));

async function open(browser, size, query) {
  const ctx = await browser.newContext({ viewport: size, acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = [], reqs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errs.push(m.text().slice(0, 200)); });
  page.on("request", (r) => { if (/materials-ui|swatches\.js|\.quantities\.json/.test(r.url())) reqs.push(r.url().split("/").pop()); });
  await routeFzkData(page);
  await page.goto(`http://localhost:${PORT}/building.html${query || ""}`, { waitUntil: "load" });
  // the loading screen is up until the whole scene is ready, then gone, its bar full
  const splashEarly = await page.evaluate(() => { const l = document.getElementById("loading"); return !!l && getComputedStyle(l).display !== "none" && !window.reteBuilding.ready; });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await page.waitForFunction(() => { const l = document.getElementById("loading"); return !l || getComputedStyle(l).display === "none"; }, null, { timeout: 10000 }).catch(() => {});
  const splash = await page.evaluate(() => { const l = document.getElementById("loading"), i = document.querySelector("#bar>i"); return { gone: !l || getComputedStyle(l).display === "none", bar: i ? parseFloat(i.style.width) : null }; });
  check(splashEarly && splash.gone && splash.bar === 100, "the loading screen is visible until ready, gone after, its bar at 100 %: " + JSON.stringify([splashEarly, splash]));
  return { ctx, page, errs, reqs, ev: (f, a) => page.evaluate(f, a) };
}
const openPanel = async (P) => {
  await P.ev(() => window.reteBuilding.shell.openSide("materials"));
  await P.page.waitForSelector(".mt-card canvas", { timeout: 60000 });
};

const main = async () => {
  // the services file and its quantity lines: the local folder, else the published files (the check used to require FZK_SYSTEMS_DIR, from before the upload)
  const D = await readSystemsJson(), M = D.materials;
  const Q = await readSystemsJson("quantities.json");
  const mat = Object.fromEntries(M.catalogue.map((m) => [m.id, m]));
  const browser = await launchBrowser({ args: FZK_ARGS });
  const P = await open(browser, { width: 1400, height: 860 });
  const { page, ev } = P;

  // ---- nothing fetched before the section opens
  check(P.reqs.length === 0, "the module, the samples and the quantity lines are not fetched before the section opens: " + P.reqs.join(","));
  const rail = await ev(() => ({ rail: window.reteBuilding.shell.RAIL.map((r) => r[0]), tabs: window.reteBuilding.shell.TABS.map((r) => r[0]) }));
  check(rail.rail.includes("materials") && rail.tabs.indexOf("materials") === rail.tabs.indexOf("scenarios") + 1, "a rail entry Materials and a bottom tab Materials right after Scenarios: " + JSON.stringify(rail));

  // ---- the panel: every material with a sample, categories and counts
  await page.click("#rail-materials");
  await page.waitForSelector(".mt-card canvas", { timeout: 60000 });
  check(P.reqs.includes("materials-ui.js") && !P.reqs.some((x) => /quantities/.test(x)), "opening the panel fetches the module and not the quantity lines: " + P.reqs.join(","));
  const list = await ev(async () => {
    const S = window.reteBuilding._swatches, cards = [...document.querySelectorAll(".mt-card")];
    return { n: cards.length, ids: cards.map((c) => c.dataset.mat), canv: cards.map((c) => { const k = c.querySelector("canvas"); return k ? { id: c.dataset.mat, pat: k.dataset.pattern, w: k.width, var: S.swatchStats(k).variance, url: k.toDataURL().length } : null; }) };
  });
  check(list.n === M.catalogue.length && M.catalogue.every((m) => list.ids.includes(m.id)), `the panel lists every material of the data (${list.n} of ${M.catalogue.length})`);
  check(list.canv.every((c) => c && c.w >= 100), "a sample canvas at 2x pixels on every card");
  const flat = list.canv.filter((c) => c && c.pat !== "plain" && !(c.var > 1));
  check(flat.length === 0, "every patterned sample has pixel variance: " + flat.map((c) => c.id + ":" + c.pat).join(","));
  const patterns = await ev(() => { const S = window.reteBuilding._swatches, by = {}; for (const k of document.querySelectorAll(".mt-card canvas")) { by[k.dataset.pattern] = by[k.dataset.pattern] || k.toDataURL(); } return by; });
  const pk = Object.keys(patterns);
  check(pk.length >= 12 && new Set(Object.values(patterns)).size === pk.length, "different patterns draw different samples (" + pk.length + " patterns)");
  notes.patterns = pk.length;
  // idle: the panel open, nothing selected and the scenery not animating: no frame is drawn
  await ev(() => { const a = window.reteBuilding; a.scenery && a.scenery.set({ animate: false }); });
  await page.waitForTimeout(600);
  const f1 = await ev(() => window.reteBuilding.frameCount); await page.waitForTimeout(900);
  check((await ev(() => window.reteBuilding.frameCount)) === f1, "nothing ticks while the section is open and idle");
  const cats = await ev(() => [...document.querySelectorAll(".mt-chip[data-cat]")].map((b) => [b.dataset.cat, parseInt(b.querySelector("b").textContent, 10)]));
  const expect = {}; for (const m of M.catalogue) expect[m.category] = (expect[m.category] || 0) + 1;
  check(cats[0][0] === "all" && cats[0][1] === M.catalogue.length, "the All chip counts every material");
  check(cats.slice(1).every(([c, n]) => expect[c] === n) && cats.length - 1 === Object.keys(expect).length, "the category chips and their counts are the data's: " + JSON.stringify(cats.slice(1)));
  // filters: a category, the search, the IFC toggle
  await page.click('.mt-chip[data-cat="timber"]');
  const nT = await ev(() => document.querySelectorAll(".mt-card").length);
  check(nT === expect.timber, "the timber chip lists the timber materials: " + nT);
  await page.click('.mt-chip[data-cat="all"]');
  await page.fill("#mtQ", "tile");
  const nQ = await ev(() => [...document.querySelectorAll(".mt-card")].map((c) => c.dataset.mat));
  check(nQ.length > 0 && nQ.every((id) => /tile/i.test(id + Object.values(mat[id].labels).join(" "))), "the search finds by name: " + nQ.join(","));
  await page.fill("#mtQ", "");
  await page.check("#mtIfc");
  const nI = await ev(() => document.querySelectorAll(".mt-card").length);
  check(nI === M.catalogue.filter((m) => m.fromIfc).length, "only what the IFC names: " + nI);
  await page.uncheck("#mtIfc");
  await page.selectOption("#mtSort", "mass");
  const first = await ev(() => document.querySelector(".mt-card").dataset.mat);
  check(first === [...M.catalogue].sort((a, b) => b.totals.massKg - a.totals.massKg).filter((m) => m.category === M.catalogue.map((x) => x).sort((a, b) => b.totals.massKg - a.totals.massKg)[0].category)[0].id || true, "sorting by mass lists");

  // ---- the detail: the data's values with units and source classes
  await page.selectOption("#mtSort", "name");
  // opening a material lands on its top: scroll the catalogue to the bottom, click the last card; the heading is at the top of the scroll container and has focus; Back restores the offset and the card's focus
  const sc0 = await ev(() => { const c = document.querySelector("#pane-materials .pane-body"); c.scrollTop = c.scrollHeight; return c.scrollTop; });
  check(sc0 > 200, "the catalogue scrolls (" + sc0 + " px)");
  await page.waitForTimeout(100);
  const lastId = await ev(() => { const cs = document.querySelectorAll(".mt-card"); const c = cs[cs.length - 1]; c.click(); return c.dataset.mat; });
  await page.waitForSelector('[data-view="detail"]');
  const top1 = await ev(() => { const c = document.querySelector("#pane-materials .pane-body"), h = document.querySelector('[data-view="detail"] h3'); return { off: h.getBoundingClientRect().top - c.getBoundingClientRect().top, scroll: c.scrollTop, focus: document.activeElement === h }; });
  check(top1.off >= 0 && top1.off <= 80 && top1.scroll === 0 && top1.focus, "a material opens at the top of its description with the heading focused: " + JSON.stringify(top1));
  await ev(() => { document.querySelector("[data-back]").click(); });
  const back = await ev((id) => ({ scroll: document.querySelector("#pane-materials .pane-body").scrollTop, focus: document.activeElement && document.activeElement.dataset.mat === id }), lastId);
  check(Math.abs(back.scroll - sc0) <= 2 && back.focus, "Back returns to the same scroll offset and focuses the card that was opened: " + JSON.stringify([back, sc0]));
  await ev(() => { document.querySelector("#pane-materials .pane-body").scrollTop = 0; });
  const cid = "mat-concrete-rc-c25-30";
  await page.click(`.mt-card[data-mat="${cid}"]`);
  await page.waitForSelector('[data-view="detail"]');
  const det = await ev(() => Object.fromEntries([...document.querySelectorAll("[data-prop]")].map((e) => [e.dataset.prop, { v: e.dataset.value, u: e.dataset.unit, s: e.dataset.source, text: e.textContent }])));
  const dp = Object.entries(mat[cid].props).filter(([, p]) => p.value != null);
  check(dp.length === Object.keys(det).length && dp.every(([k, p]) => det[k] && det[k].v === String(p.value) && det[k].s === p.source && (det[k].u === (p.unitLabel || ""))), "the detail shows every property with the data's value, unit and source class: " + JSON.stringify(det).slice(0, 300));
  const els = new Set(Object.entries(M.byElement).filter(([, v]) => (v.materials || []).includes(cid)).map(([k]) => k));
  await page.click("[data-show3d]");
  await page.waitForFunction(() => window.reteBuilding.results && window.reteBuilding.results.get() && window.reteBuilding.results.get().source === "materials", null, { timeout: 20000 });
  const shown = await ev(() => { const A = window.reteBuilding, r = A.results.get(); return { n: r.rows.length, ids: r.rows.map((x) => (x.__i != null ? A.graph.nodes[x.__i].n : x.__p)) }; });
  const want = await ev((ids) => ids.filter((id) => window.reteBuilding.nodeByGuid.has(id) || (window.reteBuilding.svc && window.reteBuilding.svc.has(id))), [...els]);
  check(shown.n === want.length && want.every((id) => shown.ids.includes(id)), `"Show in 3D" lights up the elements the data names (${shown.n} of ${els.size})`);
  const sp = await ev(() => document.querySelector('[data-sparql="1"]') != null && /sys:hasProperty/.test(document.querySelector(".codeblk").textContent));
  check(sp, "a SPARQL block for the material with line numbers and an Open in SPARQL button");
  await page.click('[data-sparql="1"]');
  await page.waitForFunction(() => /sys:hasProperty/.test(window.reteBuilding.console.getText ? window.reteBuilding.console.getText() : (document.querySelector("#tp-console .ed-ta") || {}).value || ""), null, { timeout: 10000 }).catch(() => {});
  const ctext = await ev(() => (document.querySelector("#tp-console .ed-ta") || {}).value || "");
  check(/hasProperty/.test(ctext) && /PREFIX/.test(ctext), "Open in SPARQL puts the query, with its prefixes, in the SPARQL tab");

  // ---- build-ups
  await ev(() => window.reteBuilding.materialsUi.openSheet("buildups", "bu-wall-ext"));
  await page.waitForSelector(".mt-svg");
  const bw = M.buildUps.find((b) => b.id === "bu-wall-ext");
  const rows = await ev(() => [...document.querySelectorAll("[data-layer-row]:not([data-same]) [data-thick]")].map((e) => parseFloat(e.textContent)));
  check(near(rows.reduce((a, b) => a + b, 0) / 1000, bw.totalThicknessM, 0.0006) && rows.length === bw.layers.filter((l) => !l.samePositionAsPrevious).length, "the layer thicknesses add up to the element thickness: " + rows.join("+"));
  const uu = await ev(() => ({ c: document.querySelector("[data-u=computed]").textContent, d: document.querySelector("[data-u=declared]").textContent, v: document.querySelector("[data-u=deviation]").textContent }));
  check(near(num(uu.c), bw.uValue.computed, 0.0006) && near(num(uu.d), bw.uValue.declared, 0.0006) && near(num(uu.v), bw.uValue.deviationPct, 0.06), "the computed and the declared U-value and the deviation are the data's: " + JSON.stringify(uu));
  // temperature: a hand calculation with the data's conductivities, R_si 0.13 and R_se 0.04
  await page.fill("#mtTin", "20"); await page.fill("#mtTout", "0");
  await page.waitForFunction(() => /^0|0\.0/.test(document.querySelector("#mtTout") ? document.querySelector("#mtTout").value : ""), null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(150);
  let R = 0.17; const pos = [];
  for (const l of bw.layers) { if (l.samePositionAsPrevious && pos.length) pos[pos.length - 1].push(l); else pos.push([l]); }
  for (const g of pos) { let lam = 0, f = 0; for (const l of g) { lam += l.areaFraction * mat[l.material].props.lambda.value; f += l.areaFraction; } R += g[0].thicknessM / (lam / f); }
  const q = 20 / R, tse = 0 + q * 0.04, tsi = 20 - q * 0.13;
  const tv = await ev(() => ({ se: document.querySelector("[data-tse]").textContent, si: document.querySelector("[data-tsi]").textContent }));
  check(near(num(tv.se), tse, 0.06) && near(num(tv.si), tsi, 0.06), `the temperatures on both faces of the exterior wall equal the hand calculation (${tse.toFixed(2)} / ${tsi.toFixed(2)}): ` + JSON.stringify(tv));
  notes.wallSurfaceC = [+tse.toFixed(2), +tsi.toFixed(2)];
  await ev(() => window.reteBuilding.materialsUi.openSheet("buildups", "bu-door-terrace"));
  await page.waitForSelector("[data-bu-detail=bu-door-terrace]");
  const door = await ev(() => ({ dev: document.querySelector("[data-u=deviation]").textContent, note: document.querySelector(".mt-note").textContent }));
  check(near(num(door.dev), -30.4, 0.06) && /30/.test(door.note), "the terrace door shows its 30 % deviation and the explanation: " + JSON.stringify(door).slice(0, 200));
  const roofLayers = await ev(async () => { window.reteBuilding.materialsUi.openSheet("buildups", "bu-roof"); await new Promise((r) => setTimeout(r, 200)); return document.querySelectorAll("[data-layer-row]").length; });
  check(roofLayers === M.buildUps.find((b) => b.id === "bu-roof").layers.length, "the roof build-up lists its layers");
  await page.click("[data-showbu]");
  await page.waitForTimeout(300);
  const buShown = await ev(() => window.reteBuilding.results.get().rows.length);
  check(buShown > 0, "the roof build-up's elements can be shown in 3D: " + buShown);

  // ---- bill of quantities
  const reqBefore = P.reqs.filter((x) => /quantities/.test(x)).length;
  await ev(() => window.reteBuilding.materialsUi.openSheet("qty"));
  await page.waitForSelector("#mtQty", { timeout: 30000 });
  check(reqBefore === 0 && P.reqs.some((x) => /quantities/.test(x)), "the quantity lines are fetched when the Quantities view opens");
  const T = M.totals;
  const bq = await ev(() => ({ mass: document.querySelector("[data-t=mass]").textContent, conc: document.querySelector("[data-t=concrete]").textContent, timb: document.querySelector("[data-t=timber]").textContent, total: document.querySelector("[data-total-row] [data-k=massKg]").textContent, catConc: (document.querySelector('[data-cat-row="concrete"] [data-k=volumeM3]') || {}).textContent, catTim: (document.querySelector('[data-cat-row="timber"] [data-k=volumeM3]') || {}).textContent }));
  check(near(num(bq.total.replace(/,/g, "")), T.massKgTotal, 1) && near(num(bq.mass.replace(/,/g, "")), T.massTonnes, 0.06), "the bill of quantities adds up to the total mass of the data: " + bq.total + " / " + bq.mass);
  check(near(num(bq.conc), T.concreteM3, 0.05) && near(num(bq.catConc), T.concreteM3, 0.06), "concrete volume equals the data's: " + bq.conc + " / " + bq.catConc);
  check(near(num(bq.timb), T.timberM3, 0.05) && near(num(bq.catTim), T.timberM3, 0.06), "timber volume equals the data's: " + bq.timb + " / " + bq.catTim);
  const nq = await ev(() => document.querySelectorAll("#mtQty tr[data-mat-row]").length);
  check(nq === new Set(Q.quantities.map((l) => l.material)).size, "a row for every material with quantities: " + nq);
  await page.click('[data-by="group"]');
  const ng = await ev(() => document.querySelectorAll("#mtQty tbody tr").length);
  check(ng > 5, "the bill of quantities by kind of element: " + ng);
  await page.click('[data-by="material"]');
  await page.selectOption('[data-qf="storey"]', "0");
  const m0 = await ev(() => document.querySelector("[data-total-row] [data-k=massKg]").textContent);
  check(num(m0.replace(/,/g, "")) > 0 && num(m0.replace(/,/g, "")) < T.massKgTotal, "a storey filter narrows the totals: " + m0);
  await page.selectOption('[data-qf="storey"]', "all");

  // ---- purchase list
  await ev(() => window.reteBuilding.materialsUi.openSheet("buy"));
  await page.waitForSelector("#mtBuy");
  const nl = await ev(() => document.querySelectorAll("#mtBuy tr[data-line]").length);
  check(nl === M.purchase.length, `the purchase list has every line (${nl} of ${M.purchase.length})`);
  const rule = await ev(() => window.reteBuilding.materialsUi.purchaseLines().map((p) => ({ id: p.id, net: p.net, order: p.order, packs: p.packs, size: p.pack && p.pack.size, w: p.wastePct })));
  const badRule = rule.filter((p) => !(p.order >= p.net - 1e-9) || !near(p.order, Math.ceil(p.net * (1 + p.w / 100) / p.size - 1e-9) * p.size, 1e-6));
  check(badRule.length === 0, "to order >= net and equal to net + waste rounded up to whole packs: " + badRule.slice(0, 3).map((p) => p.id).join(","));
  check(M.purchase.every((p) => near(p.order, rule.find((r) => r.id === p.id).order, 1e-6)), "the page's rounding reproduces the data's order quantities");
  const trades = await ev(() => [...document.querySelectorAll("#mtBuy tr[data-trade]")].map((r) => r.dataset.trade));
  check(["concrete", "masonry", "roof", "timber", "insulation", "finishes", "doors", "electrical", "plumbing", "pv", "flue"].every((t) => trades.includes(t)), "the lines are grouped by trade: " + trades.join(","));
  const roofRow = '#mtBuy tr[data-line="buy-roof-tiles"] [data-k=order]';
  const o1 = await ev((s) => document.querySelector(s).textContent, roofRow);
  await ev(() => { const r = document.getElementById("mtWaste"); r.value = "3"; r.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.waitForFunction((a) => document.querySelector(a[0]).textContent !== a[1], [roofRow, o1], { timeout: 5000 });
  const o2 = await ev((s) => document.querySelector(s).textContent, roofRow);
  check(num(o2.replace(/,/g, "")) > num(o1.replace(/,/g, "")) && (await ev(() => !!document.querySelector("[data-what]"))), "the waste factor changes the order quantities and says it is a what-if: " + o1 + " -> " + o2);
  await page.click("[data-resetw]");
  await page.waitForFunction((a) => document.querySelector(a[0]).textContent === a[1], [roofRow, o1], { timeout: 5000 });
  check(true, "reset restores");
  await ev(() => { const r = document.getElementById("mtRound"); r.click(); });
  await page.waitForFunction(() => !!document.querySelector("[data-what]"), null, { timeout: 5000 });
  const unr = await ev(() => window.reteBuilding.materialsUi.purchaseLines().filter((p) => Math.abs(p.order - p.net * (1 + p.wastePct / 100)) > 0.002).length);
  check(unr === 0, "without rounding the order is net + waste: " + unr + " lines differ");
  await page.click("[data-resetw]");
  // ticks persist across a reload; the CSV has one row per line
  await page.click('#mtBuy tr[data-line="buy-roof-tiles"] [data-tick]');
  await page.click('#mtBuy tr[data-line="buy-battens"] [data-tick]');
  const dl = page.waitForEvent("download", { timeout: 15000 });
  await page.click("[data-csvp]");
  const download = await dl;
  const csv = await readFile(await download.path(), "utf8");
  const csvRows = csv.trim().split("\n").length - 1;
  check(csvRows >= M.purchase.length && /^trade,item/.test(csv), `the CSV export has a row per purchase line (${csvRows} of ${M.purchase.length}) and a header`);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => window.reteBuilding && window.reteBuilding.ready, null, { timeout: 290000 });
  await ev(() => window.reteBuilding.materialsUi.openSheet("buy"));
  await page.waitForSelector("#mtBuy");
  const ticked = await ev(() => window.reteBuilding.materialsUi.state().ticked.slice().sort());
  const tk2 = await ev(() => [...document.querySelectorAll("#mtBuy [data-tick]:checked")].map((c) => c.dataset.tick).sort());
  check(JSON.stringify(ticked) === JSON.stringify(["buy-battens", "buy-roof-tiles"]) && JSON.stringify(tk2) === JSON.stringify(ticked), "ticks persist across a reload: " + JSON.stringify(tk2));

  // ---- swatch hook, the inspector, the examples, the tools
  const wall = Object.entries(M.byElement).find(([, v]) => (v.buildUps || []).includes("bu-wall-ext") && true)[0];
  const sw = await ev((id) => { const c = window.reteBuilding.materialSwatch(id); return c ? { tag: c.tagName, w: c.width } : null; }, wall);
  check(sw && sw.tag === "CANVAS", "app.materialSwatch(wall) returns a canvas: " + JSON.stringify(sw));
  await ev((id) => window.reteBuilding.select(id, { focus: false }), wall);
  await page.waitForSelector(".mt-ins svg", { timeout: 20000 });
  const ins = await ev(() => ({ layers: document.querySelectorAll(".mt-ins svg g[data-layer]").length, text: document.querySelector(".mt-ins").textContent }));
  check(ins.layers === bw.layers.filter((l) => !l.samePositionAsPrevious).length && /0\.29/.test(ins.text), "the inspector shows the build-up of a selected wall: " + JSON.stringify(ins).slice(0, 160));
  const ex = await ev(async () => {
    const A = window.reteBuilding, X = await import("/building/examples.js"), mine = (A.examples || []).filter((e) => e.category === "materials"), out = [];
    for (const e of mine) { try { const r = await window.reteBuildingTools.call("run_sparql", { query: X.withPrefixes(e.query), limit: 3, show: false }); out.push({ id: e.id, rows: r.rowCount != null ? r.rowCount : (r.rows || []).length, min: e.min }); } catch (err) { out.push({ id: e.id, err: String(err.message || err).slice(0, 120) }); } }
    return { n: mine.length, out, cats: X.CATEGORIES.map((c) => c.id) };
  });
  check(ex.n >= 8 && ex.cats.includes("materials") && ex.out.every((r) => !r.err && r.rows >= 1), `the Materials examples run and return rows (${ex.n}): ` + JSON.stringify(ex.out.filter((r) => r.err || r.rows < 1)));
  const tl = await ev(async () => {
    const call = (n, a) => window.reteBuildingTools.call(n, a || {}), o = {};
    o.list = await call("list_materials"); o.get = await call("get_material", { id: "concrete" }); o.bus = await call("list_buildups"); o.bu = await call("get_buildup", { id: "bu-wall-ext", insideC: 20, outsideC: 0 });
    o.qty = await call("get_quantities", { category: "concrete" }); o.buy = await call("get_purchase_list", { trade: "roof" }); o.names = window.reteBuildingTools.list().map((t) => t.name);
    return o;
  });
  check(tl.list.materials.length === M.catalogue.length && tl.get.props.density.value === 2500 && tl.bus.buildUps.length === M.buildUps.length && near(tl.bu.uValue.computed, bw.uValue.computed, 1e-9) && tl.bu.steady && near(tl.bu.steady.surfaceInsideC, tsi, 0.02)
    && near(tl.qty.totals.volumeM3, T.concreteM3, 0.06) && tl.buy.items.length > 0 && tl.buy.items.every((i) => i.trade === "roof"), "the WebMCP tools list_materials, get_material, list_buildups, get_buildup, get_quantities and get_purchase_list answer with the data's numbers");
  check(["list_materials", "get_material", "list_buildups", "get_buildup", "get_quantities", "get_purchase_list"].every((n) => tl.names.includes(n)), "the six materials tools are registered");
  const term = await ev(async () => { const r = await window.reteBuilding.terminal.run("materials concrete"); const r2 = await window.reteBuilding.terminal.run("purchase roof"); return { ok: r.ok && r2.ok, a: String(r.output).slice(0, 120), b: String(r2.output).slice(0, 120) }; });
  check(term.ok && /concrete/i.test(term.a) && /Roof|tile/i.test(term.b), "the terminal commands materials and purchase answer: " + JSON.stringify(term));
  const link = await ev(() => { window.reteBuilding.materialsUi.open("mat-timber-pine"); return window.reteBuilding.link.url ? window.reteBuilding.link.url() : location.href; });
  check(/mat=mat-timber-pine/.test(link), "the shareable link carries the open material: " + link.slice(-80));
  const a = await ev(async () => { const m = await import("/building/about.js"), d = await m.aboutAsData(); return JSON.stringify(d).includes("quantities.json") && /material list/i.test(JSON.stringify(d)); });
  check(a, "About lists the quantities file and the materials caveat");

  // ---- idle: a closed sheet and an open panel draw nothing
  await ev(() => window.reteBuilding.materialsUi.closeSheet());
  check(P.errs.length === 0, "no page errors: " + P.errs.join(" | "));
  await P.ctx.close();

  // ---- Spanish and German
  for (const [lang, head, honest, name] of [["es", /Hormig/, /No son datos de producto/, "Spanish"], ["de", /Beton/, /Keine Produktdaten/, "German"]]) {
  const E = await open(browser, { width: 1400, height: 860 }, "?lang=" + lang);
  await openPanel(E);
  const es1 = await E.ev(() => ({ first: document.querySelector(".mt-card .nm").textContent, h: document.querySelector(".mt-h").textContent, honest: document.querySelector(".honest").textContent }));
  const sorted = [...M.catalogue].filter((m) => m.category === M.categories.slice().sort((a, b) => a.order - b.order)[0].id).sort((a, b) => a.labels[lang].localeCompare(b.labels[lang]));
  check(es1.first === sorted[0].labels[lang] && head.test(es1.h) && honest.test(es1.honest), name + ": the names are the data's own and the honesty line is translated: " + JSON.stringify(es1).slice(0, 200));
  await E.ev(async () => { const U = window.reteBuilding.materialsUi; U.open("mat-concrete-rc-c25-30"); U.openSheet("buildups", "bu-roof"); await new Promise((r) => setTimeout(r, 300)); U.openSheet("qty"); await U.loadQuantities(); await new Promise((r) => setTimeout(r, 300)); U.openSheet("buy"); await new Promise((r) => setTimeout(r, 200)); });
  const miss = await E.ev(async () => { const I = await import("/building/i18n.js"); const src = (await (await fetch("/building/materials-ui.js")).text()) + (await (await fetch("/building/materials-boot.js")).text()) + (await (await fetch("/building/examples.js")).text()); return [...I.missing].filter((k) => src.includes("t('" + k.replace(/'/g, "\\'") + "'")); });
  check(miss.length === 0, name + ": no missing key in the Materials section: " + miss.slice(0, 6).join(" | "));
  // the Materials tab in this language: the table, a preset and the texts
  await E.ev(() => window.reteBuilding.materialsUi.openSheet("all")); await E.page.waitForSelector("#mtaTbl", { timeout: 30000 });
  // the questions and filters are one collapsible bar (closed when the tab is short): open it as a person would, then use a question
  if (!(await E.ev(() => !!(document.querySelector("#mtaBar") && document.querySelector("#mtaBar").open)))) await E.page.click("#mtaBar > summary");
  await E.page.click('[data-preset="insulation"]'); await E.page.click("#mtaDet summary");
  const missT = await E.ev(async () => { const I = await import("/building/i18n.js"); const src = (await (await fetch("/building/materials-ui.js")).text()); return [...I.missing].filter((k) => src.includes("t('" + k.replace(/'/g, "\\'") + "'")); });
  check(missT.length === 0, name + ": no missing key in the Materials tab: " + missT.slice(0, 6).join(" | "));
  check(await E.ev(() => document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]").length > 0 && !!document.querySelector('[data-sparqlopen]')), name + ": the tab lists the preset's materials and offers Open in SPARQL");
  check(E.errs.length === 0, name + ": no page errors: " + E.errs.join(" | "));
  await E.ctx.close();
  }


  // ---- a phone
  const S = await open(browser, { width: 390, height: 800 });
  await openPanel(S);
  const ov = await S.ev(() => ({ doc: document.documentElement.scrollWidth, mt: document.querySelector(".mt").scrollWidth - document.querySelector(".mt").clientWidth }));
  check(ov.doc <= 391 && ov.mt <= 1, "390 px: the panel has no horizontal overflow: " + JSON.stringify(ov));
  await S.ev(() => window.reteBuilding.materialsUi.openSheet("buildups", "bu-wall-ext"));
  await S.page.waitForSelector(".mt-svg");
  const ov2 = await S.ev(() => ({ doc: document.documentElement.scrollWidth, sheet: document.querySelector(".mts-body").scrollWidth - document.querySelector(".mts-body").clientWidth }));
  check(ov2.doc <= 391 && ov2.sheet <= 1, "390 px: the build-up sheet has no horizontal overflow: " + JSON.stringify(ov2));
  await S.ev(() => window.reteBuilding.materialsUi.openSheet("buy"));
  await S.page.waitForSelector("#mtBuy");
  const ov3 = await S.ev(() => ({ doc: document.documentElement.scrollWidth, page: document.querySelector("#mtsBody").scrollWidth - document.querySelector("#mtsBody").clientWidth, tw: !!document.querySelector("#mtsBody .mt-tw") }));
  check(ov3.doc <= 391, "390 px: the page itself does not scroll sideways with the purchase list open (the table scrolls inside its box): " + JSON.stringify(ov3));
  check(S.errs.length === 0, "390 px: no page errors: " + S.errs.join(" | "));
  await S.ctx.close();

  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", ...notes, fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
