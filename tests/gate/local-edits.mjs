// Run after building clients/js. No COOP/COEP, CDN, or external datasets.
import { chromium, firefox, webkit } from "playwright";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { build } from "../../clients/js/dist/index.js";

const base = await build('<urn:a> <urn:count> "1"^^<http://www.w3.org/2001/XMLSchema#integer> .');
// Set RETE_CLI to also check the browser export with native SQLite, then
// import its checkpointed WAL-mode file back into the browser.
async function nativeRoundTrip(bytes) {
  const dir = await mkdtemp(join(tmpdir(), "rete-browser-"));
  try {
    const file = join(dir, "base.rete");
    await writeFile(file, base);
    await writeFile(file + ".sqlite", bytes);
    const cli = (...args) => execFileSync(process.env.RETE_CLI, ["local", ...args], { encoding: "utf8" });
    assert.equal(JSON.parse(cli("query", file, "ASK { <urn:a> <urn:count> 3 }", "--json")).boolean, true);
    cli("update", file, "INSERT DATA { <urn:native> <urn:p> 42 }");
    return Array.from(await readFile(file + ".sqlite"));
  } finally {
    await rm(dir, { recursive: true });
  }
}
let sqliteRequests = 0;
const server = createServer(async (req, res) => {
  if (req.url.startsWith("/sqlite")) sqliteRequests++;
  if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Rete</title>");
  if (req.url === "/base.rete") {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (!range) return res.end(base);
    const start = Number(range[1]),
      end = Math.min(Number(range[2] || base.length), base.length - 1);
    return res
      .writeHead(206, {
        "Content-Range": `bytes ${start}-${end}/${base.length}`,
        "Content-Length": end - start + 1,
      })
      .end(base.slice(start, end + 1));
  }
  if (!/^\/[\w.-]+\.(m?js|wasm)$/.test(req.url)) return res.writeHead(404).end();
  try {
    const file = await readFile(new URL("../../clients/js/dist" + req.url, import.meta.url));
    res
      .writeHead(200, { "Content-Type": req.url.endsWith(".wasm") ? "application/wasm" : "text/javascript" })
      .end(file);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port;
const engine = process.argv[2] ?? "chromium";
const browser = await { chromium, firefox, webkit }[engine].launchPersistentContext("");
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error(e));
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  for (const storage of ["indexeddb", "sqlite-opfs"]) {
    await page.goto(url);
    if (
      engine === "webkit" &&
      storage === "sqlite-opfs" &&
      !(await page.evaluate(() =>
        Boolean(navigator.storage?.getDirectory && globalThis.FileSystemFileHandle),
      ))
    ) {
      console.log(engine, storage, "unavailable in this WebKit build");
      continue;
    }
    const count = await page.evaluate(async (storage) => {
      const { openLocal, open, BudgetExceededError } = await import("./index.js");
      const bytes = new Uint8Array(await (await fetch("/base.rete")).arrayBuffer());
      const a = storage === "sqlite-opfs" ? await openLocal(bytes) : await openLocal(bytes, { storage });
      const b = await openLocal(location.origin + "/base.rete", { storage });
      if (a.contentHash() !== b.contentHash()) throw Error("different pins");
      const inc =
        "DELETE { <urn:a> <urn:count> ?n } INSERT { <urn:a> <urn:count> ?m } WHERE { <urn:a> <urn:count> ?n BIND(?n+1 AS ?m) }";
      const receipts = await Promise.all([a.update(inc), b.update(inc)]);
      if (!receipts.every((x) => x.inserted === 1 && x.deleted === 1)) throw Error("wrong receipts");
      const named = "GRAPH <urn:g> { <urn:a> <urn:note> <urn:ok> }";
      try {
        await b.update("INSERT DATA { " + named + " }; LOAD <urn:no>");
        throw Error("accepted unsupported operation");
      } catch (e) {
        if (!e.message.includes("LOAD")) throw e;
      }
      if (await a.query("ASK { " + named + " }")) throw Error("partial update committed");
      await a.update("INSERT DATA { " + named + " }");
      if (!(await b.query("ASK { " + named + " }"))) throw Error("missing named graph");
      if ((await open(bytes)).query("ASK { " + named + " }")) throw Error("changed base");
      const [row] = await b.query("SELECT ?n WHERE { <urn:a> <urn:count> ?n }");
      try {
        await a.query("SELECT * WHERE { ?s ?p ?o }", { limits: { maxResultRows: 0 } });
        throw Error("accepted over-budget result");
      } catch (e) {
        if (!(e instanceof BudgetExceededError)) throw e;
      }
      await a.close();
      await b.close();
      return row.n.toJS();
    }, storage);
    assert.equal(count, 3);
    if (storage === "indexeddb") assert.equal(sqliteRequests, 0);
    await page.reload();
    await page.evaluate(async (storage) => {
      const { openLocal, build } = await import("./index.js");
      const g = await openLocal(location.origin + "/base.rete", { storage });
      const changes = await g.changes();
      if (changes.added.length !== 2 || changes.deleted.length !== 1) throw Error("lost edits");
      const db = await g.exportSidecar();
      try {
        await g.importSidecar(new Uint8Array([1, 2, 3]));
        throw Error("invalid database accepted");
      } catch (e) {
        if (e.message === "invalid database accepted") throw e;
      }
      if (!(await g.query("ASK { <urn:a> <urn:count> 3 }"))) throw Error("failed import lost edits");
      const other = await openLocal(await build("<urn:x> <urn:y> <urn:z> ."), { storage });
      try {
        await other.importSidecar(db);
        throw Error("wrong base accepted");
      } catch (e) {
        if (!e.message.includes("hash")) throw e;
      }
      await other.close();
      await g.resetChanges();
      if (!(await g.query("ASK { <urn:a> <urn:count> 1 }"))) throw Error("reset failed");
      await g.importSidecar(db);
      if (!(await g.query("ASK { <urn:a> <urn:count> 3 }"))) throw Error("import failed");
      await g.update(
        "DELETE DATA { <urn:a> <urn:count> 3 }; INSERT DATA { <urn:a> <urn:count> 1 }; CLEAR GRAPH <urn:g>",
      );
      const after = await g.changes();
      if (after.added.length || after.deleted.length) throw Error("cancelled rows retained");
      await g.close();
    }, storage);
    if (process.env.RETE_CLI) {
      const bytes = await page.evaluate(async (storage) => {
        const { openLocal } = await import("./index.js");
        const g = await openLocal(location.origin + "/base.rete", { storage });
        await g.update("DELETE DATA { <urn:a> <urn:count> 1 }; INSERT DATA { <urn:a> <urn:count> 3 }");
        const bytes = Array.from(await g.exportSidecar());
        await g.close();
        return bytes;
      }, storage);
      const edited = await nativeRoundTrip(Uint8Array.from(bytes));
      await page.evaluate(
        async ({ storage, edited }) => {
          const { openLocal } = await import("./index.js");
          const g = await openLocal(location.origin + "/base.rete", { storage });
          await g.importSidecar(new Uint8Array(edited));
          if (!(await g.query("ASK { <urn:native> <urn:p> 42 }"))) throw Error("native edit missing");
          await g.resetChanges();
          await g.close();
        },
        { storage, edited },
      );
    }
    console.log(engine, storage, "passed");
  }
} finally {
  await browser.close();
  server.close();
}
