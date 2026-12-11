// JPEG XL image cells. A browser without a JPEG XL decoder (Chromium, Firefox)
// fails on the picture; the page then loads jxl-oxide, which ships beside it in
// docs/vendor/, checks both files' SHA-256, decodes in a worker and shows the
// result. A browser with a decoder (Safari) draws it itself. Covers a .jxl
// address, a data: URI built with CONCAT from an xsd:base64Binary literal, a
// broken file, the decoder loading only when needed and only from the page's
// own folder, and a decoder whose bytes are not the pinned ones (refused, never run).
import assert from "node:assert/strict";
import { launchBrowser } from "./_browser.mjs";

const PORT = process.env.PGPORT || "8090";
const FIX = "https://fixture.test";
const VENDOR = "/vendor/jxl-oxide-wasm-0.12.6/";
// 96×64, left half red (220,40,40), right half blue (40,70,220); cjxl -d 1, 277 bytes.
const JXL_B64 = "/woPBwAUiAIAKAS1nyAAABUqo4wbvJzr+fJDh8W0jesMbbVtYQljs70wSJhgBBIdY7C0YwxWxMW125aM1zwWhQWAAovBQJTZA+bawNFrLotTWIhUASa/vKhwQFyg1oBBcRc9xyT+qOgT8oOAOZXHA6pmV0B/JM4r/9EnBJBTOsIZUa+XgY3jsOwcuJ+bGVFAm5jnoJFZcm0INNIYADqZTWsG0ACCAfAUAEjHaEBJXUUNVVUDMKxCCiRmjP//M///cX4yzv/H/0+uGgBAHTPaxOqK5e9/ukMZExZUWavB3vIlPbEgHHrRL2SqR7pnwwa03A7Am98lIqnFluqBA0x7i1BfZTFbrRZbKmwCogVhfzhw70PtCQ==";
const JXL = Buffer.from(JXL_B64, "base64");

const FIXTURE = `<${FIX}/row/1> <${FIX}/title> "A address" .
<${FIX}/row/1> <${FIX}/image> <${FIX}/media/pic.jxl> .
<${FIX}/row/2> <${FIX}/title> "B inline" .
<${FIX}/row/2> <${FIX}/data> "${JXL_B64}"^^<http://www.w3.org/2001/XMLSchema#base64Binary> .
<${FIX}/row/3> <${FIX}/title> "C broken" .
<${FIX}/row/3> <${FIX}/image> <${FIX}/media/bad.jxl> .`;

const QUERY = `SELECT ?title ?image WHERE {
  ?row <${FIX}/title> ?title .
  { ?row <${FIX}/image> ?image }
  UNION
  { ?row <${FIX}/data> ?d . BIND(CONCAT("data:image/jxl;base64,", STR(?d)) AS ?image) }
} ORDER BY ?title`;

function counter() {
  return { js: 0, wasm: 0, elsewhere: [] };
}

async function routeFixtures(page, fetched, { tamper = false } = {}) {
  // The bundled decoder, as the page's own server serves it; counted, and for the
  // refusal case one byte of the wasm flipped on the way.
  await page.route(`http://localhost:${PORT}${VENDOR}*`, async (route) => {
    const file = route.request().url().split(VENDOR)[1];
    if (file === "jxl_oxide_wasm.js") fetched.js++;
    if (file === "jxl_oxide_wasm_bg.wasm") fetched.wasm++;
    if (!(tamper && file === "jxl_oxide_wasm_bg.wasm")) return route.continue();
    const res = await route.fetch();
    const body = await res.body();
    body[body.length - 1] ^= 0xff;
    return route.fulfill({ response: res, body });
  });
  // Nothing about JPEG XL may come from a third party.
  await page.route(/jxl/i, (route) => {
    const url = route.request().url();
    if (url.startsWith(FIX) || url.startsWith(`http://localhost:${PORT}/`)) return route.fallback();
    fetched.elsewhere.push(url);
    return route.abort();
  });
  await page.route(`${FIX}/**`, (route) => {
    const url = route.request().url();
    const headers = { "access-control-allow-origin": "*" };
    if (url.endsWith("/media/pic.jxl")) return route.fulfill({ contentType: "image/jxl", headers, body: JXL });
    if (url.endsWith("/media/bad.jxl")) return route.fulfill({ contentType: "image/jxl", headers, body: Buffer.from("not a JPEG XL file at all") });
    return route.fulfill({ status: 404, headers, body: "fixture not found" });
  });
}

async function buildFixture(page) {
  await page.click("#buildBtn");
  await page.selectOption("#buildFormat", "nq");
  await page.evaluate((text) => window.PlaygroundEditor.setText("buildText", text), FIXTURE);
  await page.fill("#cardTitle", "JPEG XL fixture");
  await page.fill("#cardKey", "jxl-fixture");
  await page.click("#buildRun");
  await page.waitForFunction(() => /Saved|Built/.test((document.getElementById("buildOut") || {}).textContent || ""), undefined, { timeout: 30000 });
  await page.click("#buildOpen");
  await page.waitForFunction(() => /jpeg xl fixture/i.test((document.getElementById("dsName") || {}).textContent || ""), undefined, { timeout: 15000 });
}

async function runQuery(page) {
  await page.selectOption("#fmt", "table");
  await page.evaluate((q) => {
    const strategy = document.getElementById("strategy");
    if (strategy) { strategy.value = "whole"; strategy.dispatchEvent(new Event("change")); }
    window.PlaygroundEditor.setText("q", q);
    document.getElementById("run").click();
  }, QUERY);
  await page.waitForFunction(() => document.querySelectorAll("#out table tbody tr").length === 3, undefined, { timeout: 30000 });
}

// Every image cell has settled: drawn (img-done) or marked broken.
async function settled(page) {
  await page.waitForFunction(
    () => [...document.querySelectorAll("#out table tbody td.thumb-cell a.img-wrap")].every((a) => a.classList.contains("img-done")),
    undefined, { timeout: 60000 },
  );
  return page.$$eval("#out table tbody tr", (rows) => rows.map((tr) => {
    const img = tr.querySelector("img.cell-thumb");
    const out = {
      title: tr.querySelector("td").textContent.trim(),
      jxl: img ? img.dataset.jxl || "" : "missing",
      broken: img ? img.classList.contains("cell-thumb-broken") : true,
      alt: img ? img.alt : "",
      w: img ? img.naturalWidth : 0,
      h: img ? img.naturalHeight : 0,
      caption: (tr.querySelector(".media-meta") || {}).textContent || "",
      left: null, right: null,
    };
    if (img && img.naturalWidth) {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      out.left = Array.from(g.getImageData(Math.round(c.width * 0.2), Math.round(c.height / 2), 1, 1).data.slice(0, 3));
      out.right = Array.from(g.getImageData(Math.round(c.width * 0.8), Math.round(c.height / 2), 1, 1).data.slice(0, 3));
    }
    return out;
  }));
}

const near = (got, want) => got && got.every((v, i) => Math.abs(v - want[i]) <= 24);

const browser = await launchBrowser();
const errors = [];
let failure = "";
const report = {};

async function openPage(fetched, opts) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 240)));
  page.on("console", (m) => {
    // The browser reports its own failed attempt on a JPEG XL it cannot decode, and the fixture's broken file.
    if (m.type() === "error" && !/Failed to load resource|bad\.jxl|pic\.jxl/.test(m.text())) errors.push("console: " + m.text().slice(0, 220));
  });
  await routeFixtures(page, fetched, opts);
  await page.goto(`http://localhost:${PORT}/playground.html#dataset=scholar&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.PlaygroundEditor && document.getElementById("buildBtn"), undefined, { timeout: 60000 });
  await buildFixture(page);
  return page;
}

try {
  // 1. The pinned decoder.
  const fetched = counter();
  const page = await openPage(fetched);
  const native = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    try { await createImageBitmap(new Blob([bytes], { type: "image/jxl" })); return true; } catch (_e) { return false; }
  }, JXL_B64);
  assert.equal(fetched.wasm, 0, "jxl-oxide was fetched before any JPEG XL cell needed it");
  await runQuery(page);
  const rows = await settled(page);
  report.native = native;
  report.rows = rows;
  report.fetched = { ...fetched };
  assert.deepEqual(fetched.elsewhere, [], "JPEG XL requests left the page's own server");

  const [addr, inline, broken] = rows;
  for (const r of [addr, inline]) {
    assert.equal(r.broken, false, `${r.title}: not drawn (${r.alt})`);
    assert.equal(r.w, 96, `${r.title}: width ${r.w}`);
    assert.equal(r.h, 64, `${r.title}: height ${r.h}`);
    assert.ok(near(r.left, [220, 40, 40]), `${r.title}: left half is ${r.left}, not red`);
    assert.ok(near(r.right, [40, 70, 220]), `${r.title}: right half is ${r.right}, not blue`);
    assert.equal(r.jxl, native ? "" : "jxl-oxide", `${r.title}: decoder ${r.jxl}`);
    if (!native) assert.match(r.caption, /96×64.*jxl-oxide/, `${r.title}: caption "${r.caption}"`);
  }
  assert.equal(broken.broken, true, "the broken file is not marked broken");
  if (!native) {
    assert.equal(broken.jxl, "failed");
    assert.equal(fetched.js, 1, `glue fetched ${fetched.js} times`);
    assert.equal(fetched.wasm, 1, `wasm fetched ${fetched.wasm} times`);
  }

  // The lightbox shows the decoded picture.
  await page.locator("#out table tbody tr").first().locator("a.img-wrap").click();
  await page.waitForSelector("#imgLightbox:not(.hidden)");
  const big = await page.$eval("#imgLightbox .img-lb-body img", (img) => ({ src: img.src, w: img.naturalWidth }));
  assert.equal(big.w, 96, "lightbox picture not drawn");
  if (!native) assert.match(big.src, /^blob:/);
  await page.close();

  // 2. A decoder whose bytes differ from the pinned ones is refused, never run.
  if (!native) {
    const fetched2 = counter();
    const page2 = await openPage(fetched2, { tamper: true });
    await runQuery(page2);
    const rows2 = await settled(page2);
    report.tampered = rows2.map((r) => ({ title: r.title, jxl: r.jxl, alt: r.alt }));
    for (const r of rows2) {
      assert.equal(r.broken, true, `${r.title}: drawn with a tampered decoder`);
      if (r.title !== "C broken") assert.match(r.alt, /not the pinned file/, `${r.title}: ${r.alt}`);
    }
    await page2.close();
  }
} catch (error) {
  failure = error && error.stack ? error.stack : String(error);
}

if (!failure && errors.length) failure = "page errors: " + errors.join(" | ");
console.log(JSON.stringify({ verdict: failure ? "FAIL" : "PASS", failure: failure.slice(0, 1200), errors: errors.slice(0, 6), report }, null, 2));
await browser.close();
process.exit(failure ? 1 : 0);
