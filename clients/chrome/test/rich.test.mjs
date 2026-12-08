// What the playground's cells, PMTiles and the page reader do in the extension, checked in a real Chromium:
//   - table cells: images, a IIIF manifest (paged thumbnail), WKT geometries (locator maps), a column shown as
//     Markdown from the column menu;
//   - cards: picture first, fields label over value, the focus view moves with the arrow keys;
//   - column statistics in the table header (histogram, values; a click on a bar filters the column);
//   - the Map view of a result with geometry, over the basemap set in the popup (here the test's own archive; tiles
//     embedded in a .rete exist only in format 0x05 files, written by
//     scripts/embed_tiles.py; they are checked by hand on geoadmin-tiles.rete, see the README);
//   - a .pmtiles URL opens the map viewer with the archive's layers;
//   - "Read this page's data" on a page with JSON-LD, microdata and Open Graph tags: the reader shows the recipe in
//     order, the graph answers a query, the .rete can be downloaded;
//   - a remote file read lazily over a slow host (big.rete, every Range read delayed): the running query shows the bytes
//     and requests read so far, Stop ends it at once, and a query picked while another runs does not wait behind it;
//     a slow query shows its first rows while it runs, after Stop they stay, and the result replaces them;
//   - a remote file opened a second time (new page, same profile) reads from the ranges saved in IndexedDB, with the same
//     rows; a file that changed at the same address (another length) is read from the network again;
//   - a lighter first impression (bigcard.rete): the card's title, description, size and licence show in the running box at
//     once, the file's lightest example starts (not always the first), Esc stops the query (not from a host page's own
//     controls), and what each query cost is remembered per file and shown next to its title in the list;
//   - the Graph menu switches file, in the studio and in an inline box, and an ASK answers without an error.
// Hermetic: every fixture is made in memory (test/fixtures.mjs) and served from 127.0.0.1. The build is copied and
// given host access to 127.0.0.1, which a user grants by choosing "Read this page's data" (activeTab); automation
// cannot click a context menu.
//   node clients/chrome/build.mjs && xvfb-run -a node --test clients/chrome/test/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { png, pmtiles } from "./fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const build = join(here, "..", "build");
const repo = join(here, "..", "..", "..");

let server, base, ctx, profile, extDir, extId, sw;
const files = new Map(); // path -> {body, type}
const errors = [];
const requested = []; // paths the test server was asked for

function serve(req, res) {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Range", "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges", "Accept-Ranges": "bytes" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  requested.push(req.url.split("?")[0]);
  const f = files.get(req.url.split("?")[0]);
  if (!f) { res.writeHead(404, cors); return res.end(); }
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (!m) { res.writeHead(200, { ...cors, "Content-Type": f.type, "Content-Length": f.body.length }); return res.end(f.body); }
  const a = +m[1], b = Math.min(m[2] ? +m[2] : f.body.length - 1, f.body.length - 1);
  if (a >= f.body.length) { res.writeHead(416, { ...cors, "Content-Range": `bytes */${f.body.length}` }); return res.end(); }
  const send = () => {
    res.writeHead(206, { ...cors, "Content-Type": f.type, "Content-Range": `bytes ${a}-${b}/${f.body.length}`, "Content-Length": b - a + 1 });
    res.end(f.body.subarray(a, b + 1));
  };
  // a slow host: every read after the first one waits (the first is the probe that opens the file)
  if (f.delay && a > 0) setTimeout(send, f.delay); else send();
}

before(async () => {
  server = createServer(serve);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const rete = await import(pathToFileURL(join(repo, "clients", "js", "dist", "index.js")).href);
  const pm = pmtiles();
  const ttl = `@prefix ex: <http://example.org/> . @prefix schema: <http://schema.org/> . @prefix geo: <http://www.opengis.net/ont/geosparql#> .
ex:a schema:name "Alpha" ; schema:image <${base}/img/a.png> ; ex:manifest <${base}/iiif/manifest.json> ; geo:asWKT "POINT(6.63 46.52)"^^geo:wktLiteral ; ex:note "**Bold** and a [link](https://example.org/)" ; ex:place "Testland" .
ex:b schema:name "Beta" ; schema:image <${base}/img/b.png> ; geo:asWKT "POLYGON((-10 -10, 10 -10, 10 10, -10 10, -10 -10))"^^geo:wktLiteral ; ex:note "plain" ; ex:place "Elsewhere" .`;
  const built = Buffer.from(await rete.build(ttl, "ttl"));
  files.set("/rich.rete", { body: built, type: "application/octet-stream" });
  const otherNt = [
    '<http://example.org/x> <http://schema.org/name> "Other" .',
    '<http://example.org/y> <http://schema.org/name> "Another" .',
    "<http://example.org/x> <http://example.org/knows> <http://example.org/y> .",
  ].join("\n") + "\n";
  files.set("/other.rete", { body: Buffer.from(await rete.build(otherNt, "nt")), type: "application/octet-stream" });
  files.set("/test.pmtiles", { body: pm, type: "application/octet-stream" });
  // random literals do not compress: 130,000 of them make a file of about 15 MB, past the 8 MB the engine fetches whole at open
  const rnd = (n) => Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 62)]).join("");
  // (a few typed, so the Schema tab has classes to list)
  const bigNt = Array.from({ length: 130000 }, (_, i) => `<http://example.org/n${i}> <http://example.org/v> "${rnd(64)}" .` + (i % 1000 === 0 ? `\n<http://example.org/n${i}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.org/Thing> .` : "")).join("\n") + "\n";
  const big = Buffer.from(await rete.build(bigNt, "nt"));
  assert.ok(big.length > 9 * 1048576, "big.rete is read by Range, not fetched whole (" + big.length + " bytes)");
  files.set("/big.rete", { body: big, type: "application/octet-stream", delay: 250 });
  // the same file at other addresses: the saved ranges are per address, so a test that needs a cold, slow file has its
  // own (one object: a delay set on /big.rete applies to all)
  for (const a of ["/big-stream.rete", "/big-light.rete", "/big-frame.rete"]) files.set(a, files.get("/big.rete"));
  // the same triples with a card: a title, a description, a licence, a source and three example queries. The first two read
  // the whole file in the worst case (a LIMIT that a rare word never reaches), the second one finds its rows at once; the
  // third is an aggregate. Both of the first two look alike from the text.
  const V = "<http://example.org/v>";
  const bigCard = {
    title: "Random strings <b>and</b> nothing else", description: "130,000 random literals, one per subject. A fixture for slow reads.", license: "CC0-1.0", source: "https://example.org/random",
    example_queries: [
      `# Strings with a rare word\nSELECT ?s ?o WHERE { ?s ${V} ?o FILTER(CONTAINS(?o, "zzzzzz")) } LIMIT 5`,
      `# Strings that start with A\nSELECT ?s ?o WHERE { ?s ${V} ?o FILTER(STRSTARTS(?o, "A")) } LIMIT 5`,
      "# How many triples\nSELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }",
    ],
  };
  // the heavy example first: an aggregate over everything, then a sample
  const heavyFirst = { ...bigCard, example_queries: [bigCard.example_queries[2], bigCard.example_queries[1]] };
  files.set("/bigcard-heavy-first.rete", { body: Buffer.from(rete.wasm.build_with_card(bigNt, "nt", JSON.stringify(heavyFirst))), type: "application/octet-stream", delay: 250 });
  files.set("/bigcard.rete", { body: Buffer.from(rete.wasm.build_with_card(bigNt, "nt", JSON.stringify(bigCard))), type: "application/octet-stream", delay: 250 });
  files.set("/img/a.png", { body: png(64, 48, [42, 111, 176]), type: "image/png" });
  files.set("/img/b.png", { body: png(48, 64, [200, 100, 30]), type: "image/png" });
  files.set("/iiif/manifest.json", { type: "application/json", body: Buffer.from(JSON.stringify({
    "@context": "http://iiif.io/api/presentation/3/context.json", id: `${base}/iiif/manifest.json`, type: "Manifest", label: { en: ["A test book"] },
    metadata: [{ label: { en: ["Date"] }, value: { en: ["1450"] } }],
    items: ["a", "b"].map((n, i) => ({ id: `${base}/iiif/canvas/${i}`, type: "Canvas", label: { none: [`p. ${i + 1}`] },
      items: [{ type: "AnnotationPage", items: [{ type: "Annotation", motivation: "painting", body: { id: `${base}/img/${n}.png`, type: "Image", format: "image/png" } }] }] })),
  })) });
  files.set("/page.html", { type: "text/html; charset=utf-8", body: Buffer.from(`<!doctype html><html lang="en"><head><title>Tomato soup | Example kitchen</title>
<meta property="og:title" content="Tomato soup"><meta property="og:image" content="${base}/img/a.png"><meta name="description" content="A soup.">
<script type="application/ld+json">
{"@context":"http://schema.org","@type":["Recipe"],"@id":"#recipe","name":"Tomato soup","description":"A plain tomato soup.",
 "image":{"@type":"ImageObject","url":"${base}/img/a.png"},"author":[{"@type":"Person","name":"A. Cook"}],
 "prepTime":"PT10M","cookTime":"PT45M","totalTime":"PT55M","recipeYield":"4",
 "recipeIngredient":["4 tomatoes","1 onion","2 cups stock","salt"],
 "recipeInstructions":[{"@type":"HowToStep","text":"Chop the onion and the tomatoes."},{"@type":"HowToStep","text":"Simmer in the stock for 40 minutes."},{"@type":"HowToStep","text":"Blend and season."}],
 "aggregateRating":{"@type":"AggregateRating","ratingValue":"4.5","ratingCount":"12"},
 "nutrition":{"@type":"NutritionInformation","calories":"120 kcal","fatContent":"3 g"},
 "publisher":{"@type":"Organization","name":"Example kitchen","url":"https://example.org/"}}
</script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"item":{"@id":"${base}/","name":"Home"}}]}</script>
</head><body><p>A long story about soup, then ads.</p>
<div itemscope itemtype="https://schema.org/Event"><span itemprop="name">Soup festival</span> <time itemprop="startDate" datetime="2026-12-01">1 Dec</time> <a itemprop="url" href="/festival">more</a></div>
</body></html>`) });

  // the build, with host access to the test server (a user's activeTab grant)
  extDir = mkdtempSync(join(tmpdir(), "retelens-ext-"));
  cpSync(build, extDir, { recursive: true });
  const man = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
  man.host_permissions.push("http://127.0.0.1/*");
  writeFileSync(join(extDir, "manifest.json"), JSON.stringify(man, null, 2));
  profile = mkdtempSync(join(tmpdir(), "retelens-"));
  ctx = await chromium.launchPersistentContext(profile, {
    headless: false, viewport: { width: 1280, height: 860 },
    args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 30000 }));
  extId = new URL(sw.url()).host;
});

after(async () => {
  await ctx?.close();
  server?.close();
  for (const d of [profile, extDir]) if (d) rmSync(d, { recursive: true, force: true });
});

const shots = process.env.RETELENS_SHOTS; // a folder: save screenshots there to look at
const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, name + ".png") }); };

// waitForFunction evaluates a string, which an extension page's policy refuses: poll with evaluate instead
async function until(page, fn, ms = 60000, what = "the page") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await page.evaluate(fn).catch(() => false)) return; await page.waitForTimeout(150); }
  // say what the page shows instead
  const st = await page.evaluate(() => ({ cells: document.querySelectorAll("table td").length, running: !!document.querySelector("[data-rl=running]"), status: (document.querySelector("[data-rl=status]") || {}).textContent || null, text: document.body.innerText.replace(/\s+/g, " ").slice(0, 300) })).catch((e) => String(e));
  throw new Error("timed out waiting for " + what + ": " + JSON.stringify(st));
}
// the query's result is drawn: a table cell and no query running. A table alone is not enough: on a big file the
// first rows of a SELECT show in a table of their own while it still runs.
const resultShown = (page, ms = 60000) => until(page, () => !!document.querySelector("table td") && !document.querySelector("[data-rl=running]"), ms, "the result");
async function openViewer(params) {
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`chrome-extension://${extId}/viewer.html?` + new URLSearchParams(params));
  return page;
}
async function runQuery(page, q) {
  await page.locator('button[data-tab="console"]').click();
  await page.fill('textarea[aria-label="SPARQL query"]', q);
  await page.locator("button", { hasText: "Run" }).first().click();
}

test("table cells: images, IIIF, geometries; a column shown as Markdown", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  await runQuery(page, "PREFIX schema: <http://schema.org/> PREFIX ex: <http://example.org/> PREFIX geo: <http://www.opengis.net/ont/geosparql#>\nSELECT ?name ?image ?manifest ?wkt ?note ?place WHERE { ?s schema:name ?name ; schema:image ?image ; geo:asWKT ?wkt ; ex:place ?place ; ex:note ?note . OPTIONAL { ?s ex:manifest ?manifest } } ORDER BY ?name");
  await page.locator("img.rl-thumb").first().waitFor({ timeout: 30000 });
  // (no waitForFunction: it needs unsafe-eval, which the extension pages' CSP does not allow)
  let loaded = 0;
  for (let i = 0; i < 60 && loaded < 2; i++) {
    loaded = await page.locator("img.rl-thumb").evaluateAll((els) => els.filter((im) => im.complete && im.naturalWidth > 0).length);
    if (loaded < 2) await page.waitForTimeout(250);
  }
  assert.ok(loaded >= 2, `two thumbnails loaded, got ${loaded}`);
  await page.locator(".rl-iiif-frame img").first().waitFor({ timeout: 30000 });
  assert.match(await page.locator(".rl-iiif-nav").first().innerText(), /1 \/ 2/);
  assert.equal(await page.locator(".rl-geo svg").count(), 2);
  assert.match(await page.locator("thead").innerText(), /Name[\s\S]*Image[\s\S]*Manifest/);
  // the column menu: show ?note as Markdown
  await page.locator('[data-rl="colfilter"][data-col="note"]').click();
  await page.locator('[data-rl="colmenu"] select[aria-label="Show as"]').selectOption("markdown");
  await page.locator(".rl-md strong", { hasText: "Bold" }).waitFor({ timeout: 10000 });
  await page.keyboard.press("Escape");
  await shot(page, "table");
  // a IIIF thumbnail opens the paged viewer with the manifest's metadata
  await page.locator(".rl-iiif-frame").first().click();
  await page.locator(".rl-iiif-modal .rl-iiif-title", { hasText: "A test book" }).waitFor({ timeout: 10000 });
  await page.keyboard.press("ArrowRight");
  assert.match(await page.locator(".rl-iiif-modal .rl-iiif-count").innerText(), /page 2 \/ 2/);
  await shot(page, "iiif");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".rl-modal").count(), 0);

  // cards: picture first, fields label over value; the focus view moves with the arrow keys
  await page.locator('button[data-view="cards"]').first().click();
  await page.locator('[data-rl="card"] .rl-card-media img').first().waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-rl="card"]').count(), 2);
  assert.match(await page.locator('[data-rl="card"]').first().innerText(), /Alpha[\s\S]*Place[\s\S]*Testland/);
  await shot(page, "cards");
  await page.locator('[data-rl="card"] [data-rl="card-title"]').first().evaluate((el) => el.closest("[data-rl=card]").querySelector(".rl-fields dt").click());
  await page.locator(".rl-focus .rl-focus-count", { hasText: "1 / 2" }).waitFor({ timeout: 10000 });
  await page.keyboard.press("ArrowRight");
  await page.locator(".rl-focus .rl-focus-count", { hasText: "2 / 2" }).waitFor({ timeout: 10000 });
  await shot(page, "focus");
  await page.keyboard.press("Escape");

  // the Map view: both rows, over the basemap the popup sets (the default, data.graphplaza.com, is not used here)
  await sw.evaluate((u) => chrome.storage.local.set({ basemapUrl: u }), `${base}/test.pmtiles`);
  await page.locator('button[data-view="map"]').first().click();
  await page.locator(".rl-mapbar", { hasText: "2 places" }).waitFor({ timeout: 30000 });
  for (let i = 0; i < 40 && !requested.includes("/test.pmtiles"); i++) await page.waitForTimeout(250);
  assert.ok(requested.includes("/test.pmtiles"), "the basemap archive was read");
  assert.equal(await page.locator(".rl-mapbar .rl-err").count(), 0);
  await page.locator(".rl-map canvas").first().waitFor({ state: "attached", timeout: 30000 });
  await page.waitForTimeout(800);
  await shot(page, "map");
  assert.deepEqual(errors, []);
  await page.close();
});

test("column statistics: a histogram, the values, a click filters", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  const colors = ["red", "green", "blue"];
  const values = Array.from({ length: 30 }, (_, i) => `(${i * i} "${colors[i % 3]}")`).join(" ");
  await runQuery(page, `SELECT ?n ?colour WHERE { VALUES (?n ?colour) { ${values} } }`);
  await page.locator('[data-rl="stat"][data-kind="number"]').waitFor({ timeout: 30000 });
  const num = page.locator('[data-rl="stat"][data-kind="number"]');
  assert.ok((await num.locator(".rl-stat-g").count()) >= 5, "a histogram of several bins");
  assert.match(await num.locator(".rl-stat-cap").innerText(), /^0\s+841$/);
  const cls = page.locator('[data-rl="stat"][data-kind="classes"]');
  assert.match(await cls.locator(".rl-stat-cap").innerText(), /3 values/);
  await cls.locator(".rl-stat-g").first().hover();
  assert.match(await cls.locator(".rl-stat-cap").innerText(), /(red|green|blue)\s+10 · 33%/);
  await shot(page, "stats");
  await cls.locator(".rl-stat-g").first().click();
  await page.getByText("10 of 30 rows").first().waitFor({ timeout: 10000 });
  assert.equal(await page.locator('[data-rl="stat"][data-kind="classes"] .rl-on').count(), 1, "the chosen value is marked");
  await page.locator('[data-rl="stat"][data-kind="classes"] .rl-on').click();
  await page.getByText("30 of 30 rows").first().waitFor({ timeout: 10000 });
  assert.deepEqual(errors, []);
  await page.close();
});

test("query hints pick the view and name the columns; a .pmtiles column is a map layer", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  await runQuery(page, `PREFIX schema: <http://schema.org/> PREFIX geo: <http://www.opengis.net/ont/geosparql#>
# Places with a layer
# view: map
# column ?name: Nombre — the place's name
# column ?layer: Capa — vector tiles drawn under the places
SELECT ?name ?shape ?layer WHERE { ?s schema:name ?name ; geo:asWKT ?shape . BIND(<${base}/test.pmtiles> AS ?layer) }`);
  // the hint chose the Map view, and the layer column is drawn under the result
  await page.locator('[data-rl="seg-item"][data-view="map"][aria-pressed="true"]').waitFor({ timeout: 30000 });
  await page.locator(".rl-mapbar", { hasText: "Layer: Test shapes" }).waitFor({ timeout: 30000 });
  assert.match(await page.locator('[data-rl="qcols"]').innerText(), /Nombre[\s\S]*the place's name[\s\S]*Capa/);
  // the table names the columns as the hints say, and shows the layer as a button
  await page.locator('button[data-view="table"]').first().click();
  await page.locator("thead", { hasText: "Nombre" }).waitFor({ timeout: 10000 });
  assert.ok(await page.locator("td .rl-btnlink", { hasText: "Map layer" }).count(), "a Map layer button in the table");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a .pmtiles URL opens the map viewer with its layers", async () => {
  const page = await openViewer({ src: `${base}/test.pmtiles`, name: "test.pmtiles", host: "url" });
  await page.locator(".rl-pmside", { hasText: "Test shapes" }).waitFor({ timeout: 30000 });
  const side = await page.locator(".rl-pmside").innerText();
  assert.match(side, /vector \(MVT\)/);
  assert.match(side, /shapes/);
  assert.match(side, /test fixture/);
  await page.locator(".rl-map canvas").first().waitFor({ state: "attached", timeout: 30000 });
  await page.waitForTimeout(800);
  // a click on the square lists its properties
  const box = await page.locator(".rl-map").boundingBox();
  await page.mouse.click(box.x + box.width / 2 + 40, box.y + box.height / 2 - 30);
  await page.locator(".rl-popup", { hasText: "Testland" }).waitFor({ timeout: 10000 });
  await shot(page, "pmtiles");
  assert.deepEqual(errors, []);
  await page.close();
});

test("dark mode on a host whose colours are oklch (Tailwind v4, Hugging Face): the graph labels stay light", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  // what HF computes now: Tailwind v4 colours as oklch()
  await page.addStyleTag({ content: ".dark .dark\\:text-gray-100{color:oklch(0.967 0.003 264.542)!important}.dark .dark\\:bg-gray-950{background-color:oklch(0.13 0.028 261.692)!important}.text-gray-900{color:oklch(0.21 0.034 264.665)!important}" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  assert.match(await page.evaluate(() => window.RetelensTheme.toRgb("oklch(0.967 0.003 264.542)")), /^rgb\(2[34]\d, 2[34]\d, 2[34]\d\)$/, "oklch read as rgb");
  // the probe classes compute to oklch now, as on HF: the tokens the graph gets are rgb all the same
  assert.match(await page.evaluate(() => window.RetelensTheme.tokens(document.body).text), /^rgb\(/);
  await page.locator('[data-rl="seg-item"][data-view="graph"]').first().click();
  await until(page, () => !!(window.__retelensKit && window.__retelensKit.cy && window.__retelensKit.cy.nodes().length), 60000, "the graph");
  await page.waitForTimeout(800);
  const c = await page.evaluate(() => window.__retelensKit.cy.nodes()[0].style("color"));
  const m = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(c);
  assert.ok(m, "a colour cytoscape reads: " + c);
  const lum = (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255;
  assert.ok(lum > 0.7, `light labels in dark mode (${c})`);
  await page.close();
});

test("the query list filters by words and by view", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  const ex = await page.evaluate(() => window.__retelens.session.examples.map((e) => ({ title: e.title, view: e.view })));
  // the Query pill opens the list
  await page.locator('button[aria-haspopup="listbox"]', { hasText: /Query|Starter queries/ }).first().click();
  const list = page.locator("#rl-qlist");
  await list.waitFor({ timeout: 10000 });
  const opts = () => page.locator("#rl-qlist [role=option]").count();
  assert.equal(await opts(), ex.length);
  // the view buttons: All, then the views the queries suit, each with its count
  const views = await page.locator("[data-rl=qviews] button").allTextContents();
  assert.match(views[0], new RegExp("^All " + ex.length));
  const word = ex[0].title.split(/s+/)[0];
  await page.fill("input[aria-label=\"Filter queries\"]", word);
  assert.equal(await opts(), ex.filter((e) => e.title.toLowerCase().includes(word.toLowerCase())).length || 0);
  await page.fill("input[aria-label=\"Filter queries\"]", "");
  const v = ex[ex.length - 1].view;
  await page.locator(`[data-rl=qviews] button[data-view="${v}"]`).click();
  assert.equal(await opts(), ex.filter((e) => e.view === v).length);
  await page.close();
});

test("the query list opens in an inline box too (a Hugging Face or Zenodo page has no side panel)", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  await resultShown(page, 90000);
  // the Dataset Viewer box of a Hugging Face page: an Explorer in box mode over the same open file
  await page.evaluate(() => {
    const { Explorer } = window.RetelensExplorer;
    const box = new Explorer({ session: window.__retelens.session, mode: "box", urlKeys: [] });
    const host = document.createElement("div");
    host.id = "boxhost"; host.setAttribute("data-retelens", "");
    host.append(box.el);
    document.body.prepend(host);
    box.start();
  });
  await until(page, () => !!document.querySelector("#boxhost table td"), 60000, "the box's table");
  await page.locator('#boxhost button[aria-haspopup="listbox"]', { hasText: /Query|Starter queries/ }).first().click();
  await until(page, () => document.querySelectorAll("#rl-qlist [role=option]").length > 0, 10000, "the query list");
  const r = await page.evaluate(() => { const b = document.getElementById("rl-qlist").closest("[role=dialog]").getBoundingClientRect(); return { w: b.width, h: b.height, top: b.top }; });
  assert.ok(r.w > 100 && r.h > 50, `the list is placed on screen (${JSON.stringify(r)})`);
  // pick one: the box runs it
  await page.locator("#rl-qlist [role=option]").last().click();
  assert.equal(await page.locator("#rl-qlist").count(), 0, "the list closes");
  assert.deepEqual(mine, [], "no error in the page");
  await page.close();
});

test("the SPARQL console colours the query and numbers its lines", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 90000);
  await page.locator('button[data-tab="console"]').click();
  const q = "PREFIX schema: <http://schema.org/>\n# names\nSELECT ?s ?name WHERE {\n  ?s schema:name ?name .\n  FILTER(?name != \"x\")\n}\nLIMIT 5";
  await page.fill('textarea[aria-label="SPARQL query"]', q);
  const ed = page.locator("[data-rl=editor]");
  assert.equal((await ed.locator(".rl-ed-gutter").textContent()).split("\n").length, 7, "one number per line");
  const spans = await ed.locator(".rl-ed-hl span").evaluateAll((els) => els.map((e) => [e.textContent, e.className]));
  const cls = (t) => (spans.find(([x]) => x === t) || [])[1] || "";
  assert.match(cls("SELECT"), /text-purple-700/, "a keyword");
  assert.match(cls("<http://schema.org/>"), /text-green-700/, "an IRI");
  assert.match(cls("?name"), /text-blue-700/, "a variable");
  assert.match(cls("# names"), /text-gray-400/, "a comment");
  assert.match(cls('"x"'), /text-amber-700/, "a literal");
  // the copy under the textarea is exactly its text, so the colours sit under the right characters
  assert.equal(await ed.locator(".rl-ed-hl code").evaluate((c) => c.textContent), q + "\n");
  // a value set from code (here an example chosen) redraws the copy and the numbers
  await page.evaluate(() => { const t = document.querySelector('textarea[aria-label="SPARQL query"]'); t.value = "ASK { ?s ?p ?o }"; });
  assert.equal(await ed.locator(".rl-ed-gutter").textContent(), "1");
  assert.equal(await ed.locator(".rl-ed-hl code").evaluate((c) => c.textContent), "ASK { ?s ?p ?o }\n");
  await shot(page, "console");
  await page.close();
});

test("several files: nothing opens until the user picks one; About reads a file's card", async () => {
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  const q = new URLSearchParams([["src", `${base}/rich.rete`], ["name", "rich.rete"], ["src", `${base}/other.rete`], ["name", "other.rete"], ["host", "url"]]);
  await page.goto(`chrome-extension://${extId}/viewer.html?` + q);
  await page.waitForSelector("[data-rl=chooser]", { timeout: 60000 });
  assert.match(await page.locator(".rl-choose-q").textContent(), /has 2 graphs. Which one do you want to open?/);
  assert.equal(await page.locator("[data-rl=choice]").count(), 2);
  assert.deepEqual(await page.evaluate(() => [window.__retelens.session.idx, window.__retelens.session.meta]), [-1, null], "no file opened");
  // About reads only the card: the second file has 3 statements
  await page.locator("[data-rl=choice][data-name='other.rete']").locator("[data-rl=about]").click();
  await page.locator("[data-rl=choice][data-name='other.rete']").locator("[data-rl=choice-info]", { hasText: "statements" }).waitFor({ timeout: 30000 });
  assert.match(await page.locator("[data-rl=choice][data-name='other.rete']").locator("[data-rl=choice-info]").textContent(), /3 statements/);
  assert.deepEqual(await page.evaluate(() => [window.__retelens.session.idx, window.__retelens.session.meta]), [-1, null], "still nothing opened");
  await shot(page, "chooser");
  // Open: that file, its first rows
  await page.locator("[data-rl=choice][data-name='other.rete']").locator("[data-rl=open-choice]").click();
  await until(page, () => window.__retelens.session.idx === 1 && !!window.__retelens.session.meta, 60000, "the chosen file");
  await resultShown(page, 60000);
  assert.equal(await page.locator("[data-rl=chooser]").count(), 0);
  assert.match(await page.locator("body").textContent(), /other.rete/);
  await page.close();
});

test("a slow remote file: the bytes read show while a query runs, Stop ends it, the next query does not wait", async () => {
  // no example queries in this file: the lightest starter (a LIMIT) runs first; its hint would draw a graph, the table is asked for
  const page = await openViewer({ src: `${base}/big.rete`, name: "big.rete", host: "url", view: "table" });
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  await resultShown(page, 120000);
  assert.equal(await page.evaluate(() => window.__retelens.session.meta.mode), "lazy", "read by Range, not whole");
  // every literal is looked at: the engine reads the file block by block, each read 250 ms late
  const slow = 'SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }';
  await runQuery(page, slow);
  await page.locator("[data-rl=running] [data-rl=progress]").waitFor({ timeout: 10000 });
  const READ = /read [\d.,]+ (kB|MB|B) in \d+ requests?/;
  let live = "", seen = [];
  for (let i = 0; i < 130 && !READ.test(live); i++) {
    live = (await page.locator("[data-rl=running] [data-rl=progress]").textContent({ timeout: 1000 }).catch(() => "")) || "";
    if (live && seen[seen.length - 1] !== live) seen.push(live);
    if (!READ.test(live)) await page.waitForTimeout(150);
  }
  assert.match(live, READ, "the bytes read, live; the box said: " + JSON.stringify(seen.slice(-6)));
  assert.match(await page.locator("[data-rl=status-live]").first().textContent(), /reading: [\d.,]+ (kB|MB|B) in \d+ request/, "the status line too: " + live);
  await shot(page, "running");
  // Stop: at once, with what was read
  const t0 = Date.now();
  await page.locator("[data-rl=stop]").click();
  await page.locator("[data-rl=stopped]").waitFor({ timeout: 3000 });
  assert.ok(Date.now() - t0 < 3000, "Stop answered in " + (Date.now() - t0) + " ms");
  assert.match(await page.locator("[data-rl=stopped]").textContent(), /Stopped after [\d.]+ s, having read [\d.,]+ (kB|MB|B) in \d+ requests?\./);
  await shot(page, "stopped");
  // the slow one again, then another query while it runs: the other one answers without waiting for the first
  await page.locator("[data-rl=run-again]").click();
  await page.locator("[data-rl=running]").waitFor({ timeout: 10000 });
  await page.waitForTimeout(1200);
  const t1 = Date.now();
  await page.fill('textarea[aria-label="SPARQL query"]', "SELECT ?s WHERE { ?s <http://example.org/v> ?o } LIMIT 3");
  await page.locator("button", { hasText: "Run" }).first().click();
  await until(page, () => document.querySelectorAll("table tbody tr").length === 3 && !document.querySelector("[data-rl=running]"), 30000, "the second query's rows");
  const waited = Date.now() - t1;
  assert.ok(waited < 15000, "the second query answered in " + waited + " ms");
  assert.equal(await page.locator("[data-rl=stopped], .border-red-200").count(), 0, "no error or stop box left");
  assert.deepEqual(mine, [], "no error in the page");
  await page.close();
});

test("a slow query shows its first rows while it runs; after Stop they stay; the result replaces them", async () => {
  const page = await openViewer({ src: `${base}/big-stream.rete`, name: "big.rete", host: "url" });
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  await resultShown(page, 120000);
  // about one literal in 60 has "ab" (or "zz"): the matches come all along a scan that reads the whole file, each
  // read 250 ms late. Each part starts on a cold engine: a Stop starts a new one.
  const scan = (w) => `SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "${w}")) }`;
  await runQuery(page, scan("ab"));
  await until(page, () => document.querySelectorAll('[data-rl="stream"] tbody tr').length >= 20 && !!document.querySelector("[data-rl=running]"), 30000, "streamed rows");
  assert.match(await page.locator("[data-rl=running] [data-rl=progress]").textContent(), /[\d,]+ rows? so far/);
  await shot(page, "streaming");
  // Stop while rows come: they stay, as what the query had found
  await page.locator("[data-rl=stop]").click();
  await page.locator("[data-rl=stopped-rows] table td").first().waitFor({ timeout: 5000 });
  assert.match(await page.locator("[data-rl=stopped-rows]").textContent(), /The first [\d,]+ rows the query found before it was stopped/);
  assert.ok(await page.locator("[data-rl=stopped-rows] tbody tr").count() >= 20);
  await shot(page, "stopped-rows");
  // run to the end: the result has the same first rows, the exact count, and the streamed table is gone
  await runQuery(page, scan("zz"));
  await page.locator('[data-rl="stream"] table td').first().waitFor({ timeout: 20000 });
  assert.equal(await page.locator("[data-rl=running]").count(), 1, "the rows show while the query still runs");
  const early = await page.locator('[data-rl="stream"] tbody tr').count();
  assert.ok(early > 0 && early <= 100, early + " rows shown early");
  const firstEarly = await page.locator('[data-rl="stream"] tbody tr td').first().textContent();
  await until(page, () => !document.querySelector("[data-rl=running]") && !!document.querySelector("table td"), 120000, "the result");
  assert.equal(await page.locator('[data-rl="stream"]').count(), 0, "the result replaced the streamed rows");
  assert.equal(await page.locator("table tbody tr td").first().textContent(), firstEarly, "the streamed rows were the result's first rows");
  // an aggregate has no row before its end: its answer comes as usual
  await runQuery(page, "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }");
  await until(page, () => !document.querySelector("[data-rl=running]") && !!document.querySelector("table td"), 60000, "the count");
  assert.equal(await page.locator('[data-rl="stream"]').count(), 0);
  assert.match(await page.locator("table tbody").first().textContent(), /130,?130/);
  assert.deepEqual(mine, [], "no error in the page");
  await page.close();
});

test("a slow query runs: the Schema tab, a file's About and a search answer on the light engine without stopping it", async () => {
  const page = await openViewer({ src: `${base}/big-light.rete`, name: "big.rete", host: "url" });
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  await resultShown(page, 120000);
  const file = files.get("/big.rete"), delay = file.delay;
  file.delay = 1500; // a query of about 26 reads: well over 30 s
  const lightSeen = () => page.evaluate(() => !!window.__retelens.engine.light);
  assert.equal(await lightSeen(), false, "no light engine until it is needed");
  await runQuery(page, 'SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }');
  await page.locator("[data-rl=running] [data-rl=progress]").waitFor({ timeout: 10000 });
  await page.waitForTimeout(600);
  const restarts = await page.evaluate(() => window.__retelens.engine.restarts);
  // Schema: the main worker is on the query; the light worker opens the file and answers
  const t0 = Date.now();
  await page.locator('button[data-tab="schema"]').click();
  await page.locator("text=Classes · click to list instances").waitFor({ timeout: 20000 });
  const took = Date.now() - t0;
  assert.ok(took < 15000, "the Schema tab answered in " + took + " ms");
  assert.equal(await page.locator("[data-rl=running]").count(), 1, "the query is still running");
  assert.equal(await page.evaluate(() => window.__retelens.engine.restarts), restarts, "the main worker was not restarted");
  assert.equal(await lightSeen(), true, "the light engine is open");
  // the card of another file and the engine's own meta, on the light engine too
  const other = await page.evaluate(async (u) => { const r = await window.__retelens.engine.peekCard(u); return r.info && r.info.quads; }, `${base}/other.rete`);
  assert.equal(other, 3, "peekCard answered");
  assert.equal(await page.locator("[data-rl=running]").count(), 1, "the query is still running after peekCard");
  const meta = await page.evaluate(async () => { const m = await window.__retelens.engine.meta(); return m.info && m.info.quads; });
  assert.equal(meta, 130130, "meta answered from the light engine");
  assert.equal(await page.evaluate(() => window.__retelens.engine.busy().op), "run", "the main worker is still on the query");
  await shot(page, "light-schema");
  // Stop still ends the query, and the file still answers after it
  const t1 = Date.now();
  await page.locator("[data-rl=stop]").click();
  await page.locator("[data-rl=stopped]").waitFor({ timeout: 3000 });
  assert.ok(Date.now() - t1 < 3000, "Stop answered in " + (Date.now() - t1) + " ms");
  assert.equal(await page.evaluate(() => window.__retelens.engine.restarts), restarts + 1);
  assert.equal(await lightSeen(), true, "Stop reopens the same file: the light engine stays");
  await page.locator("[data-rl=run-again]").click();
  await page.locator("[data-rl=running]").waitFor({ timeout: 10000 });
  file.delay = delay;
  await runQuery(page, "SELECT ?s WHERE { ?s <http://example.org/v> ?o } LIMIT 3");
  await until(page, () => document.querySelectorAll("table tbody tr").length === 3 && !document.querySelector("[data-rl=running]"), 30000, "the next query's rows");
  // another file: the light engine is closed, and opens again for it only when needed
  await page.evaluate((u) => window.__retelens.engine.open(u), `${base}/other.rete`);
  assert.equal(await lightSeen(), false, "the light engine ended with the file it was opened on");
  assert.deepEqual(mine, [], "no error in the page");
  file.delay = delay;
  await page.close();
});

test("the engine frame of a host page runs the light engine too: Schema and the other file's card answer while a query runs", async () => {
  const page = await openViewer({ src: `${base}/rich.rete`, name: "rich.rete", host: "url" });
  await resultShown(page, 60000);
  const file = files.get("/big.rete"), delay = file.delay;
  file.delay = 1500;
  try {
    const r = await page.evaluate(async (u) => {
      const e = window.RetelensEngine.viaIframe(); // what a content script does: a hidden frame owns the workers
      await e.open(u.big);
      const t0 = performance.now(); let qAt = null;
      const q = e.run('SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }').then((v) => { qAt = Math.round(performance.now() - t0); return "done:" + JSON.stringify(v).slice(0, 300); }, (x) => { qAt = Math.round(performance.now() - t0); return x.code || String(x); });
      await new Promise((r) => setTimeout(r, 700));
      const out = { busy: e.busy() && e.busy().op, qAt, early: qAt != null ? await q : null };
      let t = performance.now();
      const sc = await e.schema();
      out.schemaMs = Math.round(performance.now() - t); out.classes = sc.classes.length;
      t = performance.now();
      const pk = await e.peekCard(u.other);
      out.peekMs = Math.round(performance.now() - t); out.quads = pk.info && pk.info.quads;
      out.busyAfter = e.busy() && e.busy().op;
      out.light = !!e.light;
      e.restart({ reopen: false }); // another file is wanted: the query ends, the light engine too
      out.run = await q;
      out.lightAfter = !!e.light;
      e.frame.remove();
      return out;
    }, { big: `${base}/big-frame.rete`, other: `${base}/other.rete` });
    assert.equal(r.busy, "run", JSON.stringify(r));
    assert.equal(r.busyAfter, "run", "the query was not stopped: " + JSON.stringify(r));
    assert.equal(r.classes, 1);
    assert.equal(r.quads, 3);
    assert.ok(r.schemaMs < 15000 && r.peekMs < 15000, JSON.stringify(r));
    assert.equal(r.light, true);
    assert.equal(r.run, "cancelled");
    assert.equal(r.lightAfter, false);
  } finally { file.delay = delay; }
  await page.close();
});

test("the Graph menu switches file (studio and inline box); an ASK answers", async () => {
  const page = await ctx.newPage();
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  const q = new URLSearchParams([["src", `${base}/rich.rete`], ["name", "rich.rete"], ["src", `${base}/other.rete`], ["name", "other.rete"], ["host", "url"], ["file", "other.rete"]]);
  await page.goto(`chrome-extension://${extId}/viewer.html?` + q);
  await resultShown(page, 60000);
  assert.equal(await page.evaluate(() => window.__retelens.session.idx), 1);
  // the studio's Graph menu: other.rete -> rich.rete
  await page.locator('select[aria-label="Graph (2)"]').first().selectOption("0");
  await until(page, () => window.__retelens.session.idx === 0 && !!window.__retelens.session.meta && !!document.querySelector("table td") && !document.querySelector("[data-rl=loading],[data-rl=running]"), 60000, "rich.rete open");
  assert.match(await page.locator("label", { hasText: "Graph (2)" }).first().textContent(), /rich\.rete/);
  // an ASK: no rows to filter, the bar goes away instead of failing
  await runQuery(page, "ASK { ?s ?p ?o }");
  await page.locator("text=true").first().waitFor({ timeout: 30000 });
  assert.equal(await page.locator("[data-rl=fbar]").first().isVisible(), false, "no filter bar for an ASK");
  // back to other.rete from there
  await page.locator('select[aria-label="Graph (2)"]').first().selectOption("1");
  await until(page, () => window.__retelens.session.idx === 1 && !!window.__retelens.session.meta && !!document.querySelector("table td"), 60000, "other.rete open again");
  // an inline box (a Hugging Face dataset page) over two files: its Graph menu switches too
  await page.evaluate(() => {
    const { Explorer, Session } = window.RetelensExplorer;
    const s = window.__retelens.session;
    const box = new Explorer({ session: new Session(window.__retelens.engine, s.files), mode: "box", urlKeys: [] });
    const host = document.createElement("div");
    host.id = "boxhost"; host.setAttribute("data-retelens", "");
    host.append(box.el);
    document.body.prepend(host);
    box.start(0);
  });
  await until(page, () => !!document.querySelector("#boxhost table td"), 60000, "the box's table");
  await page.locator('#boxhost select[aria-label="Graph (2)"]').selectOption("1");
  await until(page, () => /other\.rete/.test(document.querySelector("#boxhost label")?.textContent || "") && !!document.querySelector("#boxhost table td") && !document.querySelector("#boxhost [data-rl=loading],#boxhost [data-rl=running]"), 60000, "the box on other.rete");
  assert.match(await page.locator("#boxhost").textContent(), /3 quads/);
  await shot(page, "switched");
  assert.deepEqual(mine, [], "no error in the page");
  await page.close();
});

test("Read this page's data: the reader, the graph, the .rete", async () => {
  const page = await ctx.newPage();
  await page.goto(`${base}/page.html`);
  const opened = ctx.waitForEvent("page", { timeout: 30000 });
  await sw.evaluate(async (url) => { const [t] = await chrome.tabs.query({ url }); await globalThis.retelensReadPage(t); }, `${base}/page.html`);
  const viewer = await opened;
  viewer.on("pageerror", (e) => errors.push(String(e)));
  await viewer.locator(".rl-r-title", { hasText: "Tomato soup" }).first().waitFor({ timeout: 60000 });
  const reader = await viewer.locator(".rl-reader").innerText();
  assert.match(reader, /Ingredients[\s\S]*4 tomatoes[\s\S]*1 onion[\s\S]*2 cups stock[\s\S]*salt/, "ingredients, in the page's order");
  assert.match(reader, /Chop the onion[\s\S]*Simmer[\s\S]*Blend/, "steps, in order");
  assert.match(reader, /Cook time\s*45 min/);
  assert.match(reader, /4\.5 ★ · 12 ratings/);
  assert.match(reader, /Soup festival/, "the microdata event");
  assert.equal(await viewer.locator(".rl-r-steps li").count(), 3);
  const report = await viewer.locator(".rl-r-report").innerText();
  assert.match(report, /JSON-LD block 1: 1 thing/);
  assert.match(report, /microdata: 1 thing/);
  assert.match(report, /meta tags/);
  await viewer.locator(".rl-tabs", { hasText: "Explore" }).waitFor();
  assert.ok(await viewer.locator('[data-rl="download-rete"]').count(), "a Download .rete link");
  await viewer.locator("[data-retelens-topbar]", { hasText: "statements" }).waitFor({ timeout: 30000 });
  await shot(viewer, "reader");
  // the graph built from the page answers the first starter query
  await viewer.locator('.rl-tab[data-tab="explore"]').click();
  await viewer.waitForSelector("table td", { timeout: 60000 });
  const cells = await viewer.locator("table td").allInnerTexts();
  assert.ok(cells.some((c) => /Recipe/.test(c)), `a Recipe row in ${JSON.stringify(cells.slice(0, 12))}`);
  assert.ok(cells.some((c) => /Tomato soup/.test(c)));
  await shot(viewer, "explore");
  assert.deepEqual(errors, []);
  await viewer.close();
  await page.close();
});

test("a remote file opened a second time reads from the saved bytes; a changed file is not served from them", async () => {
  const reads = (path) => requested.filter((p) => p === path).length;
  const visit = async (path) => {
    const before = reads(path), t0 = Date.now();
    // the table view: the starter's hint would draw a graph, and the rows compared are the result's
    const page = await openViewer({ src: base + path, name: path.slice(1), host: "url", view: "table" });
    await resultShown(page, 120000);
    assert.equal(await page.evaluate(() => window.__retelens.session.meta.mode), "lazy");
    await until(page, () => /fetched/.test(document.body.innerText), 30000, "the status line");
    const rows = await page.locator("table tbody tr").allTextContents();
    const status = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").match(/fetched [^·]*/)[0]);
    await page.close();
    return { n: reads(path) - before, rows, status, ms: Date.now() - t0 };
  };
  files.set("/again.rete", { ...files.get("/big.rete") });
  const cold = await visit("/again.rete");
  const warm = await visit("/again.rete");
  assert.ok(cold.rows.length > 0, "the query has rows");
  assert.deepEqual(warm.rows, cold.rows, "same rows from the saved bytes");
  assert.ok(cold.n >= 4, "a cold open reads by Range: " + cold.n);
  assert.ok(warm.n <= 2, `a second open: ${warm.n} requests against ${cold.n} (${warm.ms} ms against ${cold.ms} ms)`);
  assert.match(warm.status, /reads from the saved copy/, "the status line says so: " + warm.status);
  assert.doesNotMatch(cold.status, /saved copy/);
  // the file changes at the same address (another length): nothing of the old bytes may be used
  const rete = await import(pathToFileURL(join(repo, "clients", "js", "dist", "index.js")).href);
  const rnd = (n) => Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 62)]).join("");
  const nt = Array.from({ length: 130500 }, (_, i) => `<http://example.org/m${i}> <http://example.org/v> "${rnd(64)}" .`).join("\n") + "\n";
  const other = Buffer.from(await rete.build(nt, "nt"));
  assert.notEqual(other.length, files.get("/again.rete").body.length);
  files.set("/again.rete", { body: other, type: "application/octet-stream", delay: 250 });
  const changed = await visit("/again.rete");
  // whichever query the visit starts with: the new file's subjects are m…, the old one's n… (a count: 130,500 against 130,130)
  const fromNew = (rows) => rows.some((r) => r.includes("130,500") || /example\.org\/m\d/.test(r));
  const fromOld = (rows) => rows.some((r) => r.includes("130,130") || /example\.org\/n\d/.test(r));
  assert.ok(fromNew(changed.rows) && !fromOld(changed.rows) && fromOld(cold.rows) && !fromNew(cold.rows), "the rows come from the new file: " + changed.rows[0] + " against " + cold.rows[0]);
  assert.ok(changed.n >= 4, "the new file is read from the network: " + changed.n);
  assert.doesNotMatch(changed.status, /saved copy/);
});

test("the card shows while the first query runs; Esc stops it; what a query cost is remembered and shown, and the next visit starts lighter", async () => {
  const url = { src: `${base}/bigcard.rete`, name: "bigcard.rete", host: "url" };
  let page = await openViewer(url);
  const mine = [];
  page.on("pageerror", (e) => mine.push(String(e)));
  // the card, in the running box, from what the open already read: the running box (live bytes, Stop) is still there
  await page.locator("[data-rl=running] [data-rl=dataset-about]").waitFor({ timeout: 120000 });
  const about = await page.locator("[data-rl=dataset-about]").textContent();
  assert.match(about, /Random strings <b>and<\/b> nothing else/, "the title, as text");
  assert.match(about, /130,000 random literals, one per subject/);
  assert.match(about, /130,130 statements/); // 130,000 literals and 130 types
  assert.match(about, /licence CC0-1\.0/);
  assert.equal(await page.locator("[data-rl=dataset-about] b").count(), 0, "card text is text, not markup");
  assert.equal(await page.locator("[data-rl=dataset-about] a").getAttribute("href"), "https://example.org/random");
  assert.equal(await page.locator("[data-rl=running] [data-rl=progress]").count(), 1);
  assert.equal(await page.locator("[data-rl=running] [data-rl=stop]").count(), 1);
  assert.equal(await page.evaluate(() => window.__retelens.ex.q), 0, "the two scans look alike from the text: the first one starts");
  await shot(page, "first-impression");
  // a card's classes and a source that is not http(s)
  const odd = await page.evaluate(() => {
    const ex = window.__retelens.ex, c = ex.s.meta.card;
    const keep = [c.classes, c.source];
    c.classes = [["http://example.org/Painting", 120], ["http://example.org/ns#Artist", 30]];
    c.source = "javascript:alert(1)";
    const n = ex.aboutNode();
    c.classes = keep[0]; c.source = keep[1];
    return { text: n.textContent, links: n.querySelectorAll("a").length };
  });
  assert.match(odd.text, /mostly\s*Painting 120\s*Artist 30/);
  assert.equal(odd.links, 0, "no link for a javascript: source");
  await page.waitForTimeout(1500); // some bytes read before the key
  // Esc while the focus is in a control of the host page: not ours
  await page.evaluate(() => { const i = document.createElement("input"); i.id = "outside"; document.body.append(i); i.focus(); });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  assert.equal(await page.locator("[data-rl=running] [data-rl=stop]").count(), 1, "Esc from a control outside Retelens does not stop");
  // Esc with nothing focused on the extension's own page: stops, like the button
  await page.evaluate(() => document.activeElement && document.activeElement.blur());
  const t0 = Date.now();
  await page.keyboard.press("Escape");
  await page.locator("[data-rl=stopped]").waitFor({ timeout: 3000 });
  assert.ok(Date.now() - t0 < 3000);
  assert.match(await page.locator("[data-rl=stopped]").textContent(), /Stopped after [\d.]+ s, having read/);
  assert.equal(await page.locator("[data-rl=stopped] ~ [data-rl=dataset-about], [data-rl=dataset-about]").count() > 0, true, "the card stays under the stop note");
  // the list shows it
  const COST0 = /^stopped after [\d.]+ s · [\d.]+ (B|kB|MB)$/;
  assert.match(await page.locator('[data-rl=qcost][data-qi="0"]').first().textContent(), COST0);
  await shot(page, "stopped-cost");
  assert.deepEqual(mine, []);
  await page.close();
  // the next visit: the stopped query is remembered as heavy, the other scan starts
  page = await openViewer(url);
  await resultShown(page, 120000);
  assert.equal(await page.evaluate(() => window.__retelens.ex.q), 1, "starts with the query that did not get stopped");
  assert.match(await page.locator('[data-rl=qcost][data-qi="0"]').first().textContent(), COST0, "kept across visits");
  assert.match(await page.locator('[data-rl=qcost][data-qi="1"]').first().textContent(), /^[\d.]+ (ms|s) · [\d.]+ (B|kB|MB)$/, "the cost of the one that ran");
  assert.equal(await page.locator('[data-rl=qcost][data-qi="2"]').first().textContent(), "", "nothing for a query never run");
  // the query popover shows the same
  await page.locator('button[aria-haspopup="listbox"]').first().click();
  assert.match(await page.locator('#rl-qlist [data-rl=qcost][data-qi="0"]').textContent(), COST0);
  await shot(page, "cost-list");
  await page.keyboard.press("Escape");
  await page.close();
  // a query named in the URL is the user's choice
  page = await openViewer({ ...url, q: "0" });
  await page.locator("[data-rl=running] [data-rl=dataset-about]").waitFor({ timeout: 120000 });
  assert.equal(await page.evaluate(() => window.__retelens.ex.q), 0, "q=0 in the URL is kept");
  await page.close();
});

test("query costs: the guess from the text, the pick, the labels, a bounded store", async () => {
  const page = await openViewer({});
  await page.waitForSelector("#rl-drop", { timeout: 30000 });
  const r = await page.evaluate(async () => {
    const C = window.RetelensCosts;
    const lim = "SELECT ?s WHERE { ?s ?p ?o } LIMIT 10", agg = "SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p", ord = "SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s", all = "SELECT ?s WHERE { ?s ?p ?o }";
    const out = {};
    out.order = [C.guess(lim), C.guess(all), C.guess(ord), C.guess(agg)];
    out.orderLimit = C.guess(ord + " LIMIT 5") < C.guess(ord);
    out.text = C.guess('SELECT ?s WHERE { ?s ?p "ORDER BY GROUP BY COUNT(" } # GROUP BY\nLIMIT 3') === C.guess('SELECT ?s WHERE { ?s ?p "" } LIMIT 3');
    const ex = [{ sparql: agg }, { sparql: lim }];
    out.cheapGuess = C.pick(ex, () => null);
    out.tie = C.pick([{ sparql: lim }, { sparql: "SELECT ?s WHERE { ?s a ?c } LIMIT 20" }], () => null);
    out.measured = C.pick(ex, (e) => (e.sparql === lim ? { ms: 9000, stopped: true } : { ms: 300, stopped: false }));
    out.slowDone = C.pick([{ sparql: lim }, { sparql: all }], (e) => (e.sparql === lim ? { ms: 30000 } : { ms: 800 }));
    // a quick run that ended starts again, though the text guesses another one lighter (its reads are saved)
    out.again = C.pick([{ sparql: lim }, { sparql: all }], (e) => (e.sparql === all ? { ms: 2500 } : null));
    // a slow one does not: the guesses decide
    out.slowAgain = C.pick([{ sparql: lim }, { sparql: all }], (e) => (e.sparql === all ? { ms: C.QUICK + 1000 } : null));
    out.labels = [C.label({ ms: 1700, bytes: 10e6 }), C.label({ ms: 8000, bytes: 8.3e6, stopped: true }), C.label({ ms: 420, bytes: 900 }), C.label({ ms: 61000, bytes: 2.5e9 })];
    // the store: bounded, least recently used out, kept in chrome.storage.local
    const st = C.store(), fid = "http://x.example/f.rete|abc";
    await st.ready;
    for (let i = 0; i < C.MAX + 25; i++) st.note(fid, "SELECT " + i, { ms: i, bytes: 1, requests: 1, rows: i });
    await st.chain;
    const stored = (await chrome.storage.local.get(C.KEY))[C.KEY];
    out.size = [st.map.size, stored.length];
    out.oldGone = st.get(fid, "SELECT 0") === null;
    out.newestKept = !!st.get(fid, "SELECT " + (C.MAX + 24)) && stored.some(([, v]) => v.ms === C.MAX + 24);
    out.otherFile = C.fileId({ src: "http://x.example/f.rete?download=1" }, { contentHash: "abc" }) === fid && C.fileId({ src: "http://x.example/f.rete" }, { contentHash: "def" }) !== fid && C.fileId({ label: "local" }, {}) === null;
    return out;
  });
  const [a, b, c, d] = r.order;
  assert.ok(a < b && b < c && b < d, "LIMIT < nothing < ORDER BY, aggregate: " + r.order);
  assert.ok(r.orderLimit && r.text, "a LIMIT helps an ORDER BY; strings and comments do not count");
  assert.equal(r.cheapGuess, 1, "the LIMIT beats the aggregate");
  assert.equal(r.tie, 0, "alike: the first");
  assert.equal(r.measured, 0, "a stopped LIMIT query counts as heavy, whatever the text says; the aggregate that ran fast wins");
  assert.equal(r.slowDone, 1, "what was measured wins over the guess");
  assert.equal(r.again, 1, "a quick run that ended starts the next visit");
  assert.equal(r.slowAgain, 0, "after a slow run the guess picks the LIMIT");
  assert.deepEqual(r.labels, ["1.7 s · 10 MB", "stopped after 8 s · 8.3 MB", "420 ms · 900 B", "61 s · 2.5 GB"]);
  assert.deepEqual(r.size, [300, 300]);
  assert.ok(r.oldGone && r.newestKept && r.otherFile);
  await page.close();
});

test("a file whose first example is heavy: the lighter one starts, the heavy one stays first in the list and one click away", async () => {
  const page = await openViewer({ src: `${base}/bigcard-heavy-first.rete`, name: "bigcard-heavy-first.rete", host: "url" });
  await page.locator("[data-rl=running] [data-rl=dataset-about]").waitFor({ timeout: 120000 });
  assert.match(await page.locator("[data-rl=running]").textContent(), /Started with “Strings that start with A”, the lightest of this file's 2 queries/);
  await resultShown(page, 120000);
  const st = await page.evaluate(() => ({ q: window.__retelens.ex.q, first: window.__retelens.session.examples[0].title, url: location.search }));
  assert.equal(st.q, 1);
  assert.equal(st.first, "How many triples", "the list keeps the card's order and the query text");
  assert.match(st.url, /[?&]q=1(&|$)/, "the pick is in the URL like any other");
  assert.match(await page.locator("[data-rl=qcost][data-qi=\"1\"]").first().textContent(), /^[\d.]+ (ms|s) · /);
  assert.equal(await page.locator("[data-rl=qcost][data-qi=\"0\"]").first().textContent(), "");
  // one click on the heavy one, from the Query list, runs it unchanged; the focus stays on the pill, so Esc reaches the box
  await page.locator('button[aria-haspopup="listbox"]').first().click();
  await page.locator("#rl-qlist [role=option]", { hasText: "How many triples" }).click();
  await page.locator("[data-rl=running]").waitFor({ timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__retelens.ex.lastRun), "# How many triples\nSELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }");
  assert.equal(await page.evaluate(() => window.__retelens.ex.pills.contains(document.activeElement)), true, "the focus is on the Query pill");
  await page.keyboard.press("Escape");
  await page.locator("[data-rl=stopped]").waitFor({ timeout: 3000 });
  await page.close();
});
