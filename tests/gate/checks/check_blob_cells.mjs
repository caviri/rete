// A cell holding fn:blobRef(?d), "off=…&len=…&type=…" for a file stored in the
// .rete (rete build --blobs), shows the file itself. When the cell comes into
// view the page reads exactly the file's bytes, with one range request to the
// file the query ran on, and draws it like a linked file of its type: a photo,
// a 3D mesh. Rows out of view read nothing until they are scrolled to, a file
// read once is not read again, and the Cards view does the same. The file is
// built here with the engine (40 PNGs of 1×2 … 40×2 pixels, so each picture
// says which row it belongs to, and one GLB) and served by Range.
// No network. Usage: node check_blob_cells.mjs
import { createServer } from "node:http";
import fs from "node:fs";
import vm from "node:vm";
import zlib from "node:zlib";
import { launchBrowser } from "./_browser.mjs";

const PGPORT = process.env.PGPORT || "8090";
const ROOT = process.env.RETE_ROOT || "/work";
const N = 40;
const B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
const INT = "http://www.w3.org/2001/XMLSchema#integer";
const FN = "https://w3id.org/rete/fn#";
const X = "http://blob.test";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

// A w×2 RGB PNG of one colour.
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
const png = (w, rgb) => {
  const h = 2;
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
};
// The smallest GLB: an asset-only JSON chunk (48 bytes).
const GLB = Buffer.from("Z2xURgIAAAAwAAAAHAAAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifX0g", "base64");

const QUERY = `SELECT ?n ?photo ?mesh WHERE {
  ?r <${X}/n> ?n ; <${X}/photo> ?d .
  OPTIONAL { ?r <${X}/mesh> ?m }
  BIND(<${FN}blobRef>(?d) AS ?photo)
  BIND(<${FN}blobRef>(?m) AS ?mesh)
} ORDER BY ?n`;

const MODEL_VIEWER_STUB = `
if (!customElements.get("model-viewer")) {
  customElements.define("model-viewer", class extends HTMLElement {
    getDimensions() { return { x: 1, y: 2, z: 3 }; }
  });
}`;

// Built with the same engine the page runs; every base64 value of 16 bytes or
// more goes to the blob section. The refs come from the engine too.
const buildFixture = () => {
  const glue = `${ROOT}/web/pkg-nomodules/rete_wasm.js`;
  const context = vm.createContext({ console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array });
  vm.runInContext(fs.readFileSync(glue, "utf8"), context, { filename: glue });
  context.wasmBytes = fs.readFileSync(`${ROOT}/web/pkg-nomodules/rete_wasm_bg.wasm`);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  const api = vm.runInContext("wasm_bindgen", context);
  const lines = [];
  for (let i = 1; i <= N; i++) {
    const s = `<${X}/row/${i}>`;
    lines.push(`${s} <${X}/n> "${i}"^^<${INT}> .`);
    lines.push(`${s} <${X}/photo> "${png(i, [i * 6, 255 - i * 6, 90]).toString("base64")}"^^<${B64}> .`);
  }
  lines.push(`<${X}/row/1> <${X}/mesh> "${GLB.toString("base64")}"^^<${B64}> .`);
  const bytes = api.build_bytes(new TextEncoder().encode(lines.join("\n")), "nt", "", "", 16);
  const g = new api.Graph(bytes);
  const res = JSON.parse(g.query(QUERY, "json"));
  g.free();
  const lex = (v) => (typeof v === "string" ? v.slice(1, v.lastIndexOf('"')) : "");
  const refs = new Map();   // offset -> { n, len, kind }
  for (const r of res.rows || []) {
    const n = Number(lex(r.n));
    for (const [col, kind] of [["photo", "photo"], ["mesh", "mesh"]]) {
      const m = /^off=(\d+)&len=(\d+)&type=/.exec(lex(r[col]));
      if (m) refs.set(Number(m[1]), { n, len: Number(m[2]), kind });
    }
  }
  return { file: Buffer.from(bytes), refs, rows: (res.rows || []).length };
};

const main = async () => {
  const { file, refs, rows } = buildFixture();
  check(rows === N && refs.size === N + 1, `fixture: ${N} rows and ${N + 1} stored files (${rows}, ${refs.size})`);
  const reads = [];       // the stored files read: { n, kind, exact }
  let otherReads = 0;
  const server = createServer((req, res) => {
    const common = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Range",
      "Access-Control-Expose-Headers": "Content-Range,Content-Length,Accept-Ranges",
      "Accept-Ranges": "bytes",
    };
    if (req.method === "OPTIONS") { res.writeHead(204, common); res.end(); return; }
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (req.method === "HEAD" || !range) {
      res.writeHead(200, { ...common, "Content-Type": "application/octet-stream", "Content-Length": file.length });
      res.end(req.method === "HEAD" ? undefined : file);
      return;
    }
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
    const ref = refs.get(start);
    if (ref) reads.push({ n: ref.n, kind: ref.kind, exact: end === start + ref.len - 1 });
    else otherReads++;
    const body = file.subarray(start, end + 1);
    res.writeHead(206, { ...common, "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${end}/${file.length}`, "Content-Length": body.length });
    res.end(body);
  });
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const fileUrl = `http://127.0.0.1:${port}/blobs.rete`;

  const browser = await launchBrowser();
  const errs = [];
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  await page.route("https://api.github.com/repos/caviri/rete/pulls?*", (route) =>
    route.fulfill({ contentType: "application/json", body: "[]" }));
  await page.route("https://cdn.jsdelivr.net/npm/@google/model-viewer@3.5.0/dist/model-viewer.min.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: MODEL_VIEWER_STUB }));
  await page.goto(`http://localhost:${PGPORT}/playground.html#url=${encodeURIComponent(fileUrl)}&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.PlaygroundEditor && !document.getElementById("run").disabled, null, { timeout: 90000 });

  const run = (fmt) => page.evaluate(([query, f]) => {
    document.getElementById("fmt").value = f;
    document.getElementById("qmeta").textContent = "";
    window.PlaygroundEditor.setText("q", query);
    document.getElementById("run").click();
  }, [QUERY, fmt]);
  // Each photo shown: the row's ?n and the picture's width, which must match.
  const shown = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((el) => {
    const img = el.querySelector("img.cell-thumb");
    const n = Number(((el.closest("tr") || el.closest(".rcard")).querySelector(".num, .cf-v.lit") || {}).textContent);
    return { n, src: img ? img.getAttribute("src") : "", w: img ? img.naturalWidth : 0, wait: !!el.querySelector(".blob-wait") };
  }), sel);

  // Table: the first rows' photos appear, read by range; the rest wait.
  await run("table");
  await page.waitForFunction((n) => document.querySelectorAll("#out table tbody tr").length === n, N, { timeout: 60000 });
  await page.waitForFunction(() => {
    const img = document.querySelector("#out table tbody tr img.cell-thumb");
    return img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 30000 });
  await page.waitForTimeout(800);   // let the reads in view settle
  const first = await shown("#out table tbody tr td:nth-child(2)");
  const drawn = first.filter((c) => c.w > 0);
  check(first.length === N && drawn.length > 0 && drawn.every((c) => /^blob:/.test(c.src) && c.w === c.n),
    `table: each photo in view is its row's file, from a blob: URL (${JSON.stringify(drawn.slice(0, 4))})`);
  check(first[N - 1] && first[N - 1].wait && reads.filter((r) => r.kind === "photo").length < N,
    `table: rows out of view read nothing yet (${reads.length} of ${N} read; last row waiting: ${first[N - 1] && first[N - 1].wait})`);
  check(reads.length > 0 && reads.every((r) => r.exact), `table: every file is one range request for exactly its bytes (${JSON.stringify(reads.slice(0, 3))})`);
  const placeholder = await page.evaluate(() => (document.querySelector("#out .blob-wait") || {}).textContent || "");
  check(/^PNG · \d+ B$/.test(placeholder), `table: a file not read yet says its type and size (${placeholder})`);
  const caption = await page.evaluate(() => (document.querySelector("#out table tbody tr .thumb-cell .media-meta") || {}).textContent || "");
  check(/PNG · 1×2 · \d+ B/.test(caption), `table: the caption gives the stored file's type, pixels and size (${caption})`);

  // The mesh: an inline 3D viewer on the GLB bytes.
  const mesh = await page.evaluate(async () => {
    const el = document.querySelector("#out model-viewer.model3d-inline");
    if (!el) return null;
    const src = el.getAttribute("src");
    const b = new Uint8Array(await (await fetch(src)).arrayBuffer());
    return { src, magic: String.fromCharCode(...b.slice(0, 4)), n: b.length };
  });
  check(mesh && /^blob:/.test(mesh.src) && mesh.magic === "glTF" && mesh.n === 48, `table: the GLB opens in the 3D viewer (${JSON.stringify(mesh)})`);
  const text = await page.evaluate(() => document.getElementById("out").textContent || "");
  check(!/off=\d+&len=/.test(text), "table: no reference is shown as text");

  // Scrolled to the end, the last rows are read too.
  await page.evaluate(() => { const rowsEl = document.querySelectorAll("#out table tbody tr"); rowsEl[rowsEl.length - 1].scrollIntoView(); });
  await page.waitForFunction(() => {
    const rowsEl = document.querySelectorAll("#out table tbody tr");
    const img = rowsEl[rowsEl.length - 1].querySelector("img.cell-thumb");
    return img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 30000 }).catch(() => {});
  const last = (await shown("#out table tbody tr td:nth-child(2)"))[N - 1];
  check(last && last.w === N && /^blob:/.test(last.src), `table: scrolled into view, the last row's photo is read (${JSON.stringify(last)})`);

  // A column type picked in the header draws the cells again from the files already read.
  const src1 = first[0].src;
  await page.selectOption('select.coltype[data-col="photo"]', "image");
  await page.evaluate(() => document.querySelector("#out table tbody tr").scrollIntoView({ block: "center" }));
  await page.waitForFunction((src) => {
    const img = document.querySelector("#out table tbody tr img.cell-thumb");
    return img && img.getAttribute("src") === src;
  }, src1, { timeout: 15000 }).catch(() => {});
  const again = (await shown("#out table tbody tr td:nth-child(2)"))[0];
  check(again.src === src1, `table: a column type draws the cell again from the file already read (${JSON.stringify({ again, src1 })})`);

  // Cards: the same, in the card's field.
  await page.evaluate(() => window.scrollTo(0, 0));
  await run("cards");
  await page.waitForFunction((n) => document.querySelectorAll("#out .rcard").length === n, N, { timeout: 60000 });
  await page.waitForFunction(() => {
    const img = document.querySelector("#out .rcard img.cell-thumb");
    return img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 30000 }).catch(() => {});
  const card = await page.evaluate(() => {
    const c = document.querySelector("#out .rcard");
    const img = c && c.querySelector("img.cell-thumb");
    const v = img && img.closest(".cf-v");
    return { w: img ? img.naturalWidth : 0, src: img ? img.getAttribute("src") : "", cls: v ? v.className : "" };
  });
  check(card.w === 1 && /^blob:/.test(card.src) && /\bcf-v\b/.test(card.cls), `cards: the first card shows its photo (${JSON.stringify(card)})`);

  const seen = new Set(), twice = [];
  for (const r of reads) { const k = `${r.kind}${r.n}`; if (seen.has(k)) twice.push(k); seen.add(k); }
  check(twice.length === 0, `a file read once is not read again, in the table or the cards (${reads.length} reads; twice: ${twice.join(", ")})`);
  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fileBytes: file.length, filesRead: reads.length, otherReads, failures: fails }, null, 2));
  await browser.close();
  server.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => {
  console.log(JSON.stringify({ verdict: "FAIL", failures: fails.concat([String((e && e.stack) || e).slice(0, 400)]) }, null, 2));
  process.exit(1);
});
