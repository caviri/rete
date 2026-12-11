// A photo or a 3D mesh stored INSIDE the .rete (xsd:base64Binary + its MIME type,
// turned into a data: URI with CONCAT) renders like a linked one: the photo is
// painted, the GLB opens in the 3D viewer. Each value is decoded once into a
// blob: URL, and no copy of the data: URI is left in the DOM: a full-size photo
// is megabytes, and writing it into src, href, title and the caption would copy
// it once per attribute.
import assert from "node:assert/strict";
import { launchBrowser } from "./_browser.mjs";

const PORT = process.env.PGPORT || "8090";
const FIX = "https://fixture.test";
const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
// A 3×2 RGB PNG (73 bytes) and the smallest GLB, an asset-only JSON chunk (48 bytes).
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGM4EWAAQQxwFgBQhAex+kz5ugAAAABJRU5ErkJggg==";
const GLB = "Z2xURgIAAAAwAAAAHAAAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifX0g";
const FIXTURE = `<${FIX}/row/1> <${FIX}/title> "Embedded media" .
<${FIX}/row/1> <${FIX}/imageData> "${PNG}"^^<${B64}> .
<${FIX}/row/1> <${FIX}/imageFormat> "image/png" .
<${FIX}/row/1> <${FIX}/meshData> "${GLB}"^^<${B64}> .
<${FIX}/row/1> <${FIX}/meshFormat> "model/gltf-binary" .`;

const QUERY = `SELECT ?title ?photo ?mesh WHERE {
  ?row <${FIX}/title> ?title ; <${FIX}/imageData> ?d ; <${FIX}/imageFormat> ?f ;
       <${FIX}/meshData> ?m ; <${FIX}/meshFormat> ?mf .
  BIND(CONCAT("data:", ?f, ";base64,", STR(?d)) AS ?photo)
  BIND(CONCAT("data:", ?mf, ";base64,", STR(?m)) AS ?mesh)
}`;

const MODEL_VIEWER_STUB = `
if (!customElements.get("model-viewer")) {
  customElements.define("model-viewer", class extends HTMLElement {
    getDimensions() { return { x: 1, y: 2, z: 3 }; }
  });
}`;

const browser = await launchBrowser();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
let failure = "";
page.on("pageerror", (error) => errors.push(String(error).slice(0, 240)));
page.on("console", (message) => {
  if (message.type() === "error") errors.push("console: " + message.text().slice(0, 220));
});

try {
  await page.route("https://api.github.com/repos/caviri/rete/pulls?*", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("https://cdn.jsdelivr.net/npm/@google/model-viewer@3.5.0/dist/model-viewer.min.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: MODEL_VIEWER_STUB }));
  await page.goto(`http://localhost:${PORT}/playground.html#dataset=scholar&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.PlaygroundEditor && document.getElementById("buildBtn"), undefined, { timeout: 60000 });

  // Build the fixture in the page, then open it.
  await page.click("#buildBtn");
  await page.selectOption("#buildFormat", "nq");
  await page.evaluate((text) => window.PlaygroundEditor.setText("buildText", text), FIXTURE);
  await page.fill("#cardTitle", "Embedded media fixture");
  await page.fill("#cardKey", "embedded-media-fixture");
  await page.click("#buildRun");
  await page.waitForFunction(() => /Saved|Built/.test((document.getElementById("buildOut") || {}).textContent || ""), undefined, { timeout: 30000 });
  await page.click("#buildOpen");
  await page.waitForFunction(() => /embedded media fixture/i.test((document.getElementById("dsName") || {}).textContent || ""), undefined, { timeout: 15000 });

  await page.selectOption("#fmt", "table");
  await page.evaluate((q) => {
    const strategy = document.getElementById("strategy");
    if (strategy) { strategy.value = "whole"; strategy.dispatchEvent(new Event("change")); }
    window.PlaygroundEditor.setText("q", q);
    document.getElementById("run").click();
  }, QUERY);
  await page.waitForFunction(() => document.querySelectorAll("#out table tbody tr").length === 1, undefined, { timeout: 30000 });

  // The photo: painted from a blob: URL, 3×2 pixels, its caption from the blob.
  await page.waitForSelector("#out .img-wrap.img-done", { timeout: 10000 });
  const img = await page.locator("#out img.cell-thumb").evaluate((el) => ({
    src: el.getAttribute("src"), w: el.naturalWidth, h: el.naturalHeight,
    href: el.closest("a").getAttribute("href"), title: el.closest("a").getAttribute("title"),
  }));
  assert.match(img.src, /^blob:/, "the photo is shown from a blob: URL");
  assert.equal(img.href, img.src, "the photo links to the same blob");
  assert.deepEqual([img.w, img.h], [3, 2], "the embedded PNG decodes");
  assert.match(img.title, /PNG.*73 B/, "the link names the embedded file: " + img.title);
  await page.waitForFunction(() => /PNG.*3×2.*73 B/.test(document.querySelector("#out .thumb-cell .media-meta")?.textContent || ""), undefined, { timeout: 10000 });
  const imgSource = await page.locator("#out .thumb-cell .media-source").getAttribute("href");
  assert.match(imgSource, /^blob:/, "Open image ↗ opens the embedded file");

  // The mesh: an inline 3D viewer on a blob: URL holding the GLB bytes.
  const mesh = await page.locator("#out model-viewer.model3d-inline").evaluate(async (el) => {
    const src = el.getAttribute("src");
    const bytes = new Uint8Array(await (await fetch(src)).arrayBuffer());
    return { src, magic: String.fromCharCode(...bytes.slice(0, 4)), n: bytes.length,
      expand: el.closest("td").querySelector(".model3d-expand").getAttribute("data-mesh") };
  });
  assert.match(mesh.src, /^blob:/, "the mesh is opened from a blob: URL");
  assert.equal(mesh.magic, "glTF", "the blob holds the GLB bytes");
  assert.equal(mesh.n, 48);
  assert.equal(mesh.expand, mesh.src, "⛶ enlarges the same blob");
  await page.waitForFunction(() => /GLB.*48 B/.test(document.querySelector("#out .model3d-cell .media-meta")?.textContent || ""), undefined, { timeout: 10000 });

  // No copy of either data: URI anywhere in the results.
  const html = await page.locator("#out").evaluate((el) => el.innerHTML);
  assert.ok(!html.includes("data:image/png") && !html.includes("data:model/gltf-binary"), "a data: URI was written into the DOM");
  assert.ok(!html.includes(PNG.slice(0, 40)) && !html.includes(GLB.slice(0, 40)), "base64 bytes were written into the DOM");

  // Re-rendering the column reuses the same blob (decoded once).
  await page.selectOption('select.coltype[data-col="photo"]', "image");
  await page.waitForFunction((src) => document.querySelector("#out img.cell-thumb")?.getAttribute("src") === src, img.src, { timeout: 10000 });

  assert.deepEqual(errors, []);
} catch (error) {
  failure = error && error.stack ? error.stack : String(error);
}

console.log(JSON.stringify({
  verdict: failure ? "FAIL" : "PASS",
  failure: failure.slice(0, 1200),
  errors: errors.slice(0, 6),
}, null, 2));
await browser.close();
process.exit(failure ? 1 : 0);
