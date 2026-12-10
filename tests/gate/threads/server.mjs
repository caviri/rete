// Static server for the threads tier: HTTP Range (206), optional cross-origin
// isolation headers, optional injected latency on the data files, several roots.
//   node server.mjs --port=8190 --coi            COOP same-origin + COEP require-corp
//   node server.mjs --port=8191 --plain          no isolation headers (a plain static host)
//   node server.mjs --port=8192 --cors           the data host of another origin: CORS, NO CORP
//   --latency=MS   delay every answer for /data/ by MS milliseconds
// Roots: /docs/ -> docs, /data/ -> tests/gate/.cache/threads (RETE_THREADS_DATA),
// /harness/ -> this directory, /fixtures/ -> tests/gate/.cache.
// GET /__stats answers { requests, bytes, sparql } served from /data/ (and POSTs to /sparql) since /__reset.
import { createServer } from "node:http";
import { open, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const PORT = +arg("port", "8190");
const LATENCY = +arg("latency", "0");
const MODE = flag("plain") ? "plain" : flag("cors") ? "cors" : "coi";
const MAPS = [
  ["/docs/", join(ROOT, "docs")],
  ["/data/", process.env.RETE_THREADS_DATA || join(ROOT, "tests", "gate", ".cache", "threads")],
  ["/harness/", HERE],
  ["/fixtures/", join(ROOT, "tests", "gate", ".cache")],
];
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".rete": "application/octet-stream" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { requests: 0, bytes: 0, sparql: 0 };
// POST /sparql: a stand-in SPARQL endpoint for SERVICE. It ignores the query and
// answers three fixed rows (?c ?lab) in the SPARQL JSON format, so the harness can
// join them with the graph under test; it counts the calls it gets.
const ENDPOINT_ROWS = ["one", "two", "three"].map((lab, i) => ({
  c: { type: "uri", value: `http://ex/c/${i + 1}` },
  lab: { type: "literal", value: lab },
}));

createServer(async (req, res) => {
  let fh;
  try {
    const url = new URL(req.url, "http://x");
    const p = decodeURIComponent(url.pathname);
    if (p === "/__stats") { res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }); res.end(JSON.stringify(stats)); return; }
    if (p === "/__reset") { stats.requests = 0; stats.bytes = 0; stats.sparql = 0; res.writeHead(200, { "Access-Control-Allow-Origin": "*" }); res.end("ok"); return; }
    if (p === "/sparql") {
      const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type, Accept" };
      if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
      for await (const _ of req) { /* the query is not read */ }
      stats.sparql++;
      res.writeHead(200, { ...cors, "Content-Type": "application/sparql-results+json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ head: { vars: ["c", "lab"] }, results: { bindings: ENDPOINT_ROWS } }));
      return;
    }
    const map = MAPS.find(([prefix]) => p.startsWith(prefix));
    if (!map) { res.writeHead(404); res.end("not found"); return; }
    const rel = normalize(p.slice(map[0].length));
    if (rel.split(sep).includes("..")) { res.writeHead(403); res.end("no"); return; }
    const file = join(map[1], rel);
    const headers = { "Content-Type": MIME[extname(file)] || "application/octet-stream", "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
    if (MODE === "coi") {
      headers["Cross-Origin-Opener-Policy"] = "same-origin";
      headers["Cross-Origin-Embedder-Policy"] = "require-corp";
    }
    if (MODE === "cors") {
      headers["Access-Control-Allow-Origin"] = "*";
      headers["Access-Control-Allow-Headers"] = "Range";
      headers["Access-Control-Expose-Headers"] = "Content-Range, Content-Length, Accept-Ranges, ETag";
    }
    if (req.method === "OPTIONS") { res.writeHead(204, headers); res.end(); return; }
    const size = (await stat(file)).size;
    if (LATENCY && map[0] === "/data/") await sleep(LATENCY);
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (req.method === "HEAD") { res.writeHead(200, { ...headers, "Content-Length": size }); res.end(); return; }
    fh = await open(file, "r");
    if (range) {
      const start = +range[1];
      const end = range[2] ? Math.min(+range[2], size - 1) : size - 1;
      const len = end - start + 1;
      const buf = Buffer.allocUnsafe(len);
      await fh.read(buf, 0, len, start);
      if (map[0] === "/data/") { stats.requests++; stats.bytes += len; }
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": len });
      res.end(buf);
    } else {
      const buf = Buffer.allocUnsafe(size);
      await fh.read(buf, 0, size, 0);
      if (map[0] === "/data/") { stats.requests++; stats.bytes += size; }
      res.writeHead(200, { ...headers, "Content-Length": size });
      res.end(buf);
    }
  } catch {
    res.writeHead(404); res.end("not found");
  } finally {
    if (fh) await fh.close();
  }
}).listen(PORT, "127.0.0.1", () => console.error(`threads server (${MODE}) on http://127.0.0.1:${PORT}/`));
