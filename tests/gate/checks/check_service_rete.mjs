// SERVICE <file.rete> in the real playground, and the same question asked the
// other way (the + Add source strip) giving the same answer.
//
// Everything is local. Two tiny files are built here, in Node, with the engine
// the page ships (web/pkg-nomodules): `people` (who lives in which city) and
// `cities` (what each city is called and where it is). `cities` is served from a
// range-capable HTTP server with CORS; `people` is the outer graph, opened in
// each of the ways a dataset can be open:
//
//   remote-lazy  #url=…/people.rete        (the worker reads it by ranges)
//   in-memory    a small local file        (resident bytes; the page thread may
//                                           not make a ranged read, so the run
//                                           goes through the worker)
//
// and on both engines (async/Asyncify, and the sync one). Then:
//   * the SERVICE query answers, joined on terms, and the page says what the
//     SERVICE file cost (a second counter, apart from the dataset's own reads);
//   * the federated example (no SERVICE, `cities` added as a source) and its
//     SERVICE sibling return the same rows;
//   * with a source added AND a SERVICE in the query, the query runs as written
//     and the page says the added source is not used;
//   * the SERVICE button on a source chip inserts `SERVICE <url> { … }`;
//   * a SERVICE to a file that is not there is an error, never fewer rows.
// Last, every catalog example that declares `fed:` has a sibling that is the same
// question written with SERVICE, or is on the short list of those that cannot be.
import { createServer } from "node:http";
import fs from "node:fs";
import vm from "node:vm";
import { TextDecoder, TextEncoder } from "node:util";
import { launchBrowser } from "./_browser.mjs";
import { expect } from "./_expect.mjs";

const PGPORT = process.env.PGPORT || "8090";
const ROOT = process.env.RETE_ROOT || "/work";
const t = expect("check_service_rete");

// ---- the two files ---------------------------------------------------------
const G = "http://gate.example/";
const people = [
  `<${G}p/ada> <${G}name> "Ada" .`, `<${G}p/ada> <${G}city> <${G}c/london> .`,
  `<${G}p/bob> <${G}name> "Bob" .`, `<${G}p/bob> <${G}city> <${G}c/paris> .`,
  `<${G}p/cy> <${G}name> "Cy" .`, `<${G}p/cy> <${G}city> <${G}c/london> .`,
  `<${G}p/dee> <${G}name> "Dee" .`, `<${G}p/dee> <${G}city> <${G}c/oslo> .`,   // oslo is not in `cities`
].join("\n") + "\n";
const cities = [
  `<${G}c/london> <${G}label> "London" .`, `<${G}c/london> <${G}country> "United Kingdom" .`,
  `<${G}c/paris> <${G}label> "Paris" .`, `<${G}c/paris> <${G}country> "France" .`,
  `<${G}c/berlin> <${G}label> "Berlin" .`, `<${G}c/berlin> <${G}country> "Germany" .`,  // nobody lives here
].join("\n") + "\n";
const EXPECT_ROWS = ["Ada | London | United Kingdom", "Bob | Paris | France", "Cy | London | United Kingdom"];

function buildFixtures() {
  const glue = `${ROOT}/web/pkg-nomodules/rete_wasm.js`;
  const context = vm.createContext({ console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array });
  vm.runInContext(fs.readFileSync(glue, "utf8"), context, { filename: glue });
  context.wasmBytes = fs.readFileSync(`${ROOT}/web/pkg-nomodules/rete_wasm_bg.wasm`);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  const api = vm.runInContext("wasm_bindgen", context);
  // `flaky` is `cities` plus enough unrelated text that the data is not inside
  // the first KiB the length probe reads: a later read has to go to the host.
  let seed = 12345;
  const pad = Array.from({ length: 300 }, (_, i) => {
    let text = "";
    for (let k = 0; k < 12; k++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; text += (seed >>> 8).toString(36); }
    return `<${G}c/pad/${i}> <${G}note> "${text}" .`;
  }).join("\n") + "\n";
  return {
    people: Buffer.from(api.build(people, "nt")),
    cities: Buffer.from(api.build(cities, "nt")),
    flaky: Buffer.from(api.build(cities + pad, "nt")),
  };
}

// ---- a range-capable, CORS-open file host that counts what it is asked -----
function host(files, hooks = {}) {
  const traffic = {};   // path -> { ranges, full }
  const server = createServer((req, res) => {
    const path = (req.url || "").split("?")[0];
    if (hooks[path] && req.method !== "OPTIONS" && hooks[path](req, res)) return;
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Range, Content-Type, Accept",
      "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
    };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); res.end(); return; }
    const body = files[path];
    if (!body) { res.writeHead(404, cors); res.end("not found"); return; }
    const row = (traffic[path] ||= { ranges: 0, full: 0 });
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (range) {
      row.ranges++;
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      const part = body.subarray(start, end + 1);
      res.writeHead(206, { ...cors, "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${body.length}`, "Content-Length": part.length });
      res.end(part); return;
    }
    row.full++;
    res.writeHead(200, { ...cors, "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream", "Content-Length": body.length });
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, traffic })));
}

const sparql = (svcUrl) => `SELECT ?name ?cityName ?country WHERE {
  ?p <${G}name> ?name ; <${G}city> ?c .
  SERVICE <${svcUrl}> { ?c <${G}label> ?cityName ; <${G}country> ?country }
} ORDER BY ?name`;
const federated = `SELECT ?name ?cityName ?country WHERE {
  ?p <${G}name> ?name ; <${G}city> ?c .
  ?c <${G}label> ?cityName ; <${G}country> ?country
} ORDER BY ?name`;

// ---- page helpers ----------------------------------------------------------
async function open(browser, hash, { asyncReads }, errs, panics) {
  const page = await browser.newPage();
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 240)));
  page.on("console", (m) => { if (/rete-wasm panic/.test(m.text())) panics.push(m.text().slice(0, 200)); });
  await page.addInitScript((a) => { try { localStorage.setItem("asyncReadsOn", a ? "1" : "0"); } catch (e) { /* private */ } }, asyncReads);
  await page.goto(`http://localhost:${PGPORT}/playground.html${hash}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.PlaygroundEditor && document.getElementById("run") && !document.getElementById("run").disabled, null, { timeout: 90000 });
  return page;
}
async function run(page, q) {
  await page.evaluate((text) => {
    window.PlaygroundEditor.setText("q", text);
    window.__qBefore = (document.getElementById("qmeta") || {}).textContent || "";
    document.getElementById("run").click();
  }, q);
  // The run is over when the result table or an error box is there and the
  // status line has moved on from the previous run's.
  await page.waitForFunction(() => {
    const qm = (document.getElementById("qmeta") || {}).textContent || "";
    return !!document.querySelector("#out .error-box") || (qm !== window.__qBefore && /row\(s\)|triples|boolean|error/i.test(qm));
  }, null, { timeout: 90000 }).catch(() => { /* reported by the caller from what is on screen */ });
  return page.evaluate(() => ({
    // The answer is the table whose columns are the SELECT's; a federated run
    // draws its routing tables above or below it.
    rows: [...document.querySelectorAll("#out table")]
      .filter((tb) => [...tb.querySelectorAll("thead th")].some((th) => /country/i.test(th.textContent)))
      .flatMap((tb) => [...tb.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.trim()).join(" | "))),
    heads: [...document.querySelectorAll("#out table")].map((tb) => (tb.querySelector("thead") || tb).textContent.trim().slice(0, 90)),
    err: ((document.querySelector("#out .error-box") || {}).textContent || "").slice(0, 300),
    qmeta: (document.getElementById("qmeta") || {}).textContent || "",
    note: ((document.querySelector("#commOut .fed-service-note") || {}).textContent || ""),
  }));
}
const addLinkSource = async (page, url) => {
  await page.click("#fedAdd");
  await page.click('#fedModes button[data-fedmode="link"]');
  await page.fill("#fedLinkUrl", url);
  await page.click("#fedAddConfirm");
  await page.waitForSelector("#fedChips [data-fedremove]", { timeout: 10000 });
};

const main = async () => {
  const fx = buildFixtures();
  // `flaky.rete` is `cities` that stops answering, on request: it serves the
  // first request (the length probe) and then drops the connection while
  // `flaky.down` is set, so the file opens and a later read fails.
  const flaky = { served: 0, down: false };
  const { server, port, traffic } = await host(
    { "/people.rete": fx.people, "/cities.rete": fx.cities, "/flaky.rete": fx.flaky },
    { "/flaky.rete": (req) => { flaky.served++; if (flaky.down && flaky.served > 1) { req.socket.destroy(); return true; } return false; } });
  const base = `http://127.0.0.1:${port}`;
  const citiesUrl = `${base}/cities.rete`;
  const browser = await launchBrowser();
  const errs = [];
  const panics = [];
  const report = {};

  try {
    for (const [engine, asyncReads] of [["async", true], ["sync", false]]) {
      // 1. remote-lazy outer graph -------------------------------------------
      {
        const page = await open(browser, `#url=${encodeURIComponent(base + "/people.rete")}&mode=sparql`, { asyncReads }, errs, panics);
        const before = (traffic["/cities.rete"] || { ranges: 0 }).ranges;
        const r = await run(page, sparql(citiesUrl));
        t.deepEqual(`${engine} remote-lazy outer: SERVICE rows`, r.rows, EXPECT_ROWS, r.err || r.qmeta + " " + JSON.stringify(r.heads));
        t.ok(`${engine} remote-lazy outer: the SERVICE file was read by ranges`, (traffic["/cities.rete"] || { ranges: 0 }).ranges > before,
          "the host saw no range request for cities.rete");
        t.equal(`${engine} remote-lazy outer: cities.rete never fetched whole`, (traffic["/cities.rete"] || {}).full || 0, 0);
        t.match(`${engine} remote-lazy outer: the page counts the SERVICE file's reads`, r.qmeta, /SERVICE files: \d+ range req/);
        report[`${engine}.remote.qmeta`] = r.qmeta;

        // 2. the federated example and its sibling agree -----------------------
        await addLinkSource(page, citiesUrl);
        const fed = await run(page, federated);
        t.deepEqual(`${engine}: federated (no SERVICE) rows`, fed.rows, EXPECT_ROWS, fed.err || fed.qmeta);
        t.deepEqual(`${engine}: federated and SERVICE answer the same`, fed.rows, r.rows);

        // 3. a source in the strip AND a SERVICE in the query ------------------
        const both = await run(page, sparql(citiesUrl));
        t.deepEqual(`${engine}: source added + SERVICE: rows (run as written)`, both.rows, EXPECT_ROWS, both.err || both.qmeta);
        t.match(`${engine}: source added + SERVICE: the page says so`, both.note, /runs as written.*not used/s);
        t.ok(`${engine}: not a federated run`, !/sources answered|federated/i.test(both.qmeta), both.qmeta);
        const plain = await run(page, federated);
        t.equal(`${engine}: the note goes away with the SERVICE`, plain.note, "");

        // 3b. a SERVICE file that drops out mid-query: an error, and the engine
        //     is fine for the next query (the failed read must not leave the
        //     suspended wasm holding the block cache's in-flight marks).
        flaky.served = 0; flaky.down = true;
        const dropped = await run(page, sparql(`${base}/flaky.rete`));
        // (The sync reader reads a file this small whole while opening it, so for it
        // nothing is left to fail; only the async reader has a read in flight.)
        if (asyncReads) t.ok(`${engine}: a SERVICE file that drops is an error`, dropped.err.length > 0 && dropped.rows.length === 0, dropped.qmeta);
        flaky.down = false;
        const again = await run(page, sparql(`${base}/flaky.rete`));
        t.deepEqual(`${engine}: the next query answers after the failed read`, again.rows, EXPECT_ROWS, again.err || again.qmeta);
        t.equal(`${engine}: no reader fallback after a failed read`, await page.evaluate(() => localStorage.getItem("asyncReadsOn")), asyncReads ? "1" : "0");

        // 4. the chip's SERVICE button -----------------------------------------
        await page.evaluate(() => window.PlaygroundEditor.setText("q", "SELECT * WHERE {\n  ?s ?p ?o .\n}"));
        await page.click("#fedChips [data-fedservice]");
        const text = await page.evaluate(() => document.getElementById("q").value);
        t.ok(`${engine}: chip button inserts SERVICE <url> { }`, text.includes(`SERVICE <${citiesUrl}> {`), text);
        await page.close();
      }

      // 5. in-memory outer graph (a small local file is loaded whole) ---------
      {
        const page = await open(browser, `#dataset=causal&load=bundled&mode=sparql`, { asyncReads }, errs, panics);
        await page.setInputFiles("#loadFileInput", { name: "people.rete", mimeType: "application/octet-stream", buffer: fx.people });
        await page.waitForFunction((n) => { const f = window.__reteOpenFacts && window.__reteOpenFacts(); return !!f && f.inMemoryBytes === n; }, fx.people.length, { timeout: 60000 });
        const facts = await page.evaluate(() => window.__reteOpenFacts());
        t.equal(`${engine} in-memory outer: resident, not lazy`, facts.local, false);
        const before = (traffic["/cities.rete"] || { ranges: 0 }).ranges;
        const r = await run(page, sparql(citiesUrl));
        t.deepEqual(`${engine} in-memory outer: SERVICE rows`, r.rows, EXPECT_ROWS, r.err || r.qmeta);
        t.ok(`${engine} in-memory outer: the SERVICE file was read by ranges`, (traffic["/cities.rete"] || { ranges: 0 }).ranges > before);
        t.match(`${engine} in-memory outer: the page counts the SERVICE file's reads`, r.qmeta, /in-memory dataset · SERVICE files: \d+ range req/);
        report[`${engine}.memory.qmeta`] = r.qmeta;

        // 6. a file that is not there: an error, not fewer rows -----------------
        const gone = await run(page, sparql(`${base}/nowhere.rete`));
        t.equal(`${engine}: a missing SERVICE file gives no rows`, gone.rows.length, 0);
        t.ok(`${engine}: a missing SERVICE file is an error`, gone.err.length > 0, gone.qmeta);
        const silent = await run(page, sparql(`${base}/nowhere.rete`).replace("SERVICE <", "SERVICE SILENT <"));
        t.equal(`${engine}: SERVICE SILENT on a missing file: no error`, silent.err, "");
        await page.close();
      }
    }
  } catch (e) {
    t.threw("browser run", e);
  }
  await browser.close();
  await new Promise((resolve) => server.close(resolve));

  // ---- the catalog: every `fed:` example has its SERVICE sibling ------------
  // A sibling is the same question written with SERVICE: the same dataset, no
  // `fed:`, a label ending "(written with SERVICE)", and each partner's own
  // address inside SERVICE (a `.rete` URL, or the endpoint).
  const src = fs.readFileSync(`${ROOT}/web/playground-src/catalog.js`, "utf8");
  const win = {};
  new Function("window", src)(win);
  const cat = win.RETE_PLAYGROUND_CATALOG;
  const byKey = new Map(cat.datasets.map((d) => [d.key, d]));
  const reteUrl = (k) => { const d = byKey.get(k); return d && d.url; };
  let fedExamples = 0, siblings = 0;
  for (const [key, list] of Object.entries(cat.examples)) {
    list.forEach((ex, i) => {
      if (!Array.isArray(ex.fed) || !ex.fed.length) return;
      fedExamples++;
      const id = `${key}:${i}`;
      const sib = list.find((e) => !e.fed && e.label === `${ex.label} (written with SERVICE)`);
      if (!sib) { t.fail(`catalog ${id}: no SERVICE sibling`, `expected an example labelled "${ex.label} (written with SERVICE)"`); return; }
      siblings++;
      const partnerUrls = ex.fed.map((f) => (typeof f === "string" ? reteUrl(f) : f.endpoint)).filter(Boolean);
      t.ok(`catalog ${id}: the sibling names each file partner in SERVICE`, partnerUrls.every((u) => sib.q.includes(`SERVICE <${u}>`) || sib.q.includes(`SERVICE SILENT <${u}>`)), sib.q.slice(0, 200));
      t.equal(`catalog ${id}: the sibling is the same view`, sib.view, ex.view);
    });
  }
  t.ok("catalog: there are federated examples", fedExamples > 0);
  t.equal("catalog: every federated example has its sibling", siblings, fedExamples);

  t.deepEqual("no page errors", errs, []);
  t.deepEqual("no engine panic", panics, []);
  t.finish({ errs: errs.slice(0, 4), traffic, fedExamples, siblings, report }, { indent: 1 });
};
main();
