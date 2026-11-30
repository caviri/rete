// The Materials TAB of the FZK-Haus viewer (bottom panel, right after Scenarios): all materials of the data in one sortable, filterable table (or cards) with the SPARQL of the
// current filters. Checks: the tab is the only panel shown and fetches nothing before it opens, one row and one sample per material, the totals row, sorting, a range filter, the text
// filter, cards, every preset question's rows equal the result of the SPARQL shown with it, Show these in 3D, the CSV, Open in SPARQL, 390 px.
// Split from check_building_materials.mjs to keep each check well under the gate's time on a slow runner. Usage: FZK_SYSTEMS_DIR as in check_building_materials.mjs. node check_building_materials_tab.mjs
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
  // the services file: the local folder, else the published file (the check used to require FZK_SYSTEMS_DIR, from before the upload)
  const D = await readSystemsJson(), M = D.materials;
  const mat = Object.fromEntries(M.catalogue.map((m) => [m.id, m]));
  const T0 = Date.now(); notes.times = {}; const mark = (k) => { notes.times[k] = Math.round((Date.now() - T0) / 1000); };
  const browser = await launchBrowser({ args: FZK_ARGS });
  const P = await open(browser, { width: 1400, height: 860 });
  const { page, ev } = P; mark("loaded");
  check(P.reqs.length === 0, "nothing of the Materials section is fetched before the tab opens: " + P.reqs.join(","));
  const rail = await ev(() => ({ tabs: window.reteBuilding.shell.TABS.map((r) => r[0]) }));
  check(rail.tabs.indexOf("materials") === rail.tabs.indexOf("scenarios") + 1, "the tab Materials follows Scenarios: " + rail.tabs.join(","));
  const cmd = await ev(() => { const c = window.reteBuilding.commands && window.reteBuilding.commands.get ? window.reteBuilding.commands.get("tab.materials") : null; return !!c; }).catch(() => false);
  notes.command = cmd;
  // ---- the Materials tab: all materials in one table, the filters and their SPARQL
  await ev(() => window.reteBuilding.shell.closeBottom());
  await page.click("#tab-materials");
  await page.waitForSelector("#mtaTbl", { timeout: 30000 });
  const one = await ev(() => [...document.querySelectorAll("#btBody .tp")].filter((e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return c.display !== "none" && r.width > 0 && r.height > 0; }).map((e) => e.dataset.tab));
  check(one.length === 1 && one[0] === "materials", "the Materials tab shows alone: " + JSON.stringify(one));
  const nrows = await ev(() => document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]").length);
  check(nrows === M.catalogue.length, "the table lists every material of the data (" + nrows + " of " + M.catalogue.length + ")");
  const swN = await ev(() => [...document.querySelectorAll("#mtaTbl .mta-sw canvas, #mtaTbl canvas")].length);
  check(swN === M.catalogue.length, "a sample in every row: " + swN);
  const tot = await ev(() => parseFloat(document.querySelector("[data-total-mass]").textContent.replace(/,/g, "")));
  check(near(tot, M.catalogue.reduce((a, m) => a + (m.totals.massKg || 0), 0), 1), "the totals row adds up the mass: " + tot);
  // at the default panel height the questions and filters are one collapsible bar and the table gets the room; the count, Show in 3D and CSV stay visible
  const room = await ev(() => { const b = document.querySelector("#mtsBody"), tb = document.querySelector("#mtaTable"), bar = document.querySelector("#mtaBar"), vis = (s) => { const e = document.querySelector(s); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    return { body: Math.round(b.getBoundingClientRect().height), table: Math.round(tb.getBoundingClientRect().height), bar: !!bar, open: bar && bar.open, acts: vis("#mtaCount") && vis("[data-show3dset]") && vis("[data-csvm]") }; });
  notes.tabRoom = room;
  check(room.bar && room.acts && (room.open || room.table >= 0.6 * room.body), "the questions and filters are one collapsible bar; closed, the table takes most of the tab (" + JSON.stringify(room) + ")");
  if (!room.open) await page.click("#mtaBar > summary");   // the filters below are in the bar
  await page.click('th[data-sort2="lambda"]');
  const lam = await ev(() => [...document.querySelectorAll('#mtaTbl tbody td[data-k="lambda"]')].map((c) => parseFloat(c.textContent)).filter((v) => !isNaN(v)));
  check(lam.length > 10 && lam.every((v, i) => i === 0 || v >= lam[i - 1]), "sorting by conductivity orders the column");
  await page.fill('[data-rng="lambda:max"]', "0.05");
  const lo = await ev(() => [...document.querySelectorAll('#mtaTbl tbody td[data-k="lambda"]')].map((c) => parseFloat(c.textContent)));
  const wantLo = M.catalogue.filter((m) => m.props.lambda && m.props.lambda.value <= 0.05).length;
  check(lo.length === wantLo && lo.every((v) => v <= 0.05), "a conductivity range filter keeps what the data says (" + lo.length + " of " + wantLo + ")");
  await page.click("[data-clear2]");
  await page.fill("#mtaQ", "tile");
  const tiles = await ev(() => [...document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]")].map((r) => r.dataset.matRow));
  check(tiles.length > 0 && tiles.every((id) => /tile/i.test(Object.values(mat[id].labels).join(" "))), "the text filter finds by name");
  await page.click("[data-clear2]");
  await page.click('[data-mode="cards"]');
  const cardsN = await ev(() => document.querySelectorAll("#mtaTable .mt-card").length);
  await page.click('[data-mode="table"]');
  check(cardsN === M.catalogue.length, "the cards view lists every material: " + cardsN);
  await page.uncheck('[data-col="mu"]').catch(() => {});
  // every preset question: the rows equal the SPARQL result of the SPARQL the page shows
  const presets = await ev(() => window.reteBuilding.materialsUi.presetIds());
  check(presets.length >= 6, "the preset questions are there: " + presets.join(","));
  mark("filters"); const bad = [];
  for (const id of presets) {
    await page.click('[data-preset="' + id + '"]');
    const st = await ev(() => { const s = window.reteBuilding.materialsUi.tableState(), box = document.getElementById("mtaSparql"); return { ids: s.ids, sparql: box.dataset.q, shown: [...document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]")].map((r) => r.dataset.matRow) }; });
    const got = await ev(async (q) => { const X = await import("/building/examples.js"), r = await window.reteBuildingTools.call("run_sparql", { query: X.withPrefixes(q), limit: 500, show: false }); return (r.rows || []).map((x) => String(x.m).replace(/^<.*\/(mat-[^/>]+)>$/, "$1")); }, st.sparql);
    const a1 = [...new Set(st.shown)].sort().join(","), b1 = [...new Set(got)].sort().join(",");
    if (a1 !== b1 || !a1) bad.push(id + ": table " + st.shown.length + " vs sparql " + got.length);
  }
  check(bad.length === 0, "each preset's table rows equal the result of the SPARQL shown with it: " + bad.join(" | "));
  mark("presets");
  await page.click('[data-preset="heaviest"]');
  const hv = await ev(() => document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]").length);
  check(hv === 10, "the ten heaviest preset lists ten: " + hv);
  await page.click('[data-preset="timber"]');
  await page.click("[data-show3dset]");
  await page.waitForFunction(() => window.reteBuilding.results && window.reteBuilding.results.get() && /materials listed/.test(window.reteBuilding.results.get().label), null, { timeout: 15000 });
  const set3 = await ev(() => window.reteBuilding.results.get().rows.length);
  const timberIds = new Set(); for (const m of M.catalogue.filter((x) => x.category === "timber" && x.totals.volumeM3 >= 0.0001)) for (const [el, v] of Object.entries(M.byElement)) if ((v.materials || []).includes(m.id)) timberIds.add(el);
  const sel3 = await ev((ids) => ids.filter((id) => window.reteBuilding.nodeByGuid.has(id) || (window.reteBuilding.svc && window.reteBuilding.svc.has(id))).length, [...timberIds]);
  check(set3 === sel3 && set3 > 0, "Show these in 3D lights up the elements of the listed materials (" + set3 + " of " + timberIds.size + ")");
  const dlm = page.waitForEvent("download", { timeout: 15000 });
  await page.click("[data-csvm]");
  const csvm = await readFile(await (await dlm).path(), "utf8");
  const nTimber = await ev(() => document.querySelectorAll("#mtaTbl tbody tr[data-mat-row]").length);
  check(csvm.trim().split("\n").length - 1 === nTimber && /^id,material/.test(csvm), "the CSV has the visible rows (" + nTimber + ")");
  await page.click('[data-sparqlopen]');
  await page.waitForFunction(() => window.reteBuilding.shell.state().bottom === "console", null, { timeout: 8000 });
  const ctext2 = await ev(() => (document.querySelector("#tp-console .ed-ta") || {}).value || "");
  check(/sys:Material/.test(ctext2) && /PREFIX/.test(ctext2), "Open in SPARQL sends the view's query to the SPARQL tab");
  await ev(() => window.reteBuilding.shell.openTab("materials"));
  await page.click("[data-clear2]");
  const ov0 = await ev(() => document.documentElement.scrollWidth);
  check(ov0 <= 1401, "the page does not scroll sideways with the table open: " + ov0);


  mark("3d+csv");
  // (Spanish and German: check_building_materials.mjs opens this tab in both languages on pages it loads anyway)
  // ---- a phone
  const S = await open(browser, { width: 390, height: 800 });
  await S.page.click("#tab-materials").catch(async () => { await S.ev(() => window.reteBuilding.shell.openTab("materials")); });
  await S.page.waitForSelector("#mtaTbl", { timeout: 30000 });
  await S.ev(() => window.reteBuilding.materialsUi.openSheet("all"));
  await S.page.waitForSelector("#mtaTbl");
  const ovT = await S.ev(() => ({ doc: document.documentElement.scrollWidth, body: document.querySelector(".mts-body").scrollWidth - document.querySelector(".mts-body").clientWidth }));
  check(ovT.doc <= 391, "390 px: the page does not scroll sideways with the materials table open (the table scrolls in its box): " + JSON.stringify(ovT));
  check(S.errs.length === 0, "390 px: no page errors: " + S.errs.join(" | "));
  await S.ctx.close();
  P.errs.length === 0 || fails.push("no page errors: " + P.errs.join(" | "));
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", ...notes, fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main().catch((e) => { console.log(JSON.stringify({ verdict: "FAIL", fails: [...fails, "exception: " + String(e && e.stack || e).slice(0, 600)] }, null, 2)); process.exit(1); });
