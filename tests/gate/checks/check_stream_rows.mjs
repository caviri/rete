// A remote SELECT shows its first rows while it runs. The file is built here
// with the engine (60,000 subjects, a few MB) and served by Range with a delay
// on every read, so a scan takes seconds and its first rows have time to show.
// On the async reader (the default) and the sync one: the first rows appear
// under a note before the query ends, then the result replaces them; Cancel
// keeps them and says so; an ORDER BY shows none (it has no row before its end).
// No network. Usage: node check_stream_rows.mjs
import { createServer } from "node:http";
import fs from "node:fs";
import vm from "node:vm";
import { launchBrowser } from "./_browser.mjs";

const PGPORT = process.env.PGPORT || "8090";
const ROOT = process.env.RETE_ROOT || "/work";
const N = 60000;
const DELAY_MS = 350;
const P = "<http://stream.test/p>";
// A scan over every label: its first rows surface while it is still reading
// the rest of the dictionary (about 2 s of the 5 here). A bare `?s p ?o` would
// not do: its time goes to reading the tiles before the first row, and then
// it ends at once. 20,634 of the numbers below 60,000 contain a 7 (60,000 − 6·9⁴).
const SCAN_Q = `SELECT ?s ?label WHERE { ?s ${P} ?label FILTER(CONTAINS(STR(?label), "7")) }`;
const SCAN_ROWS = "20634";
// The same kind of scan, for the Cancel case.
const SCAN_Q2 = `SELECT ?s ?label WHERE { ?s ${P} ?label FILTER(STRENDS(STR(?label), "blocks")) }`;
const ORDER_Q = `SELECT ?s ?label WHERE { ?s ${P} ?label } ORDER BY DESC(?label) LIMIT 5`;
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

// The fixture: built with the same engine the page runs, from text made here.
const buildFixture = () => {
  const glue = `${ROOT}/web/pkg-nomodules/rete_wasm.js`;
  const context = vm.createContext({ console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array });
  vm.runInContext(fs.readFileSync(glue, "utf8"), context, { filename: glue });
  context.wasmBytes = fs.readFileSync(`${ROOT}/web/pkg-nomodules/rete_wasm_bg.wasm`);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  const lines = [];
  for (let i = 0; i < N; i++) {
    const s = `<http://stream.test/item/${i}>`;
    lines.push(`${s} ${P} "item ${i}, a label long enough to spread the dictionary over many blocks" .`);
    lines.push(`${s} <http://stream.test/next> <http://stream.test/item/${(i * 7919 + 1) % N}> .`);
  }
  return Buffer.from(vm.runInContext("wasm_bindgen", context).build(lines.join("\n"), "nt"));
};

const main = async () => {
  const file = buildFixture();
  let reads = 0;
  const server = createServer((req, res) => {
    const common = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Content-Range,Content-Length,Accept-Ranges",
      "Accept-Ranges": "bytes",
    };
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (req.method === "HEAD" || !range) {
      res.writeHead(200, { ...common, "Content-Type": "application/octet-stream", "Content-Length": file.length });
      res.end(req.method === "HEAD" ? undefined : file);
      return;
    }
    reads++;
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
    const body = file.subarray(start, end + 1);
    setTimeout(() => {
      res.writeHead(206, { ...common, "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${end}/${file.length}`, "Content-Length": body.length });
      res.end(body);
    }, DELAY_MS);
  });
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const fileUrl = `http://127.0.0.1:${port}/stream.rete`;

  const browser = await launchBrowser();
  const errs = [];
  const open = async (sync) => {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
    if (sync) await page.addInitScript(() => { try { localStorage.setItem("asyncReadsOn", "0"); } catch (e) { /* ignore */ } });
    await page.goto(`http://localhost:${PGPORT}/playground.html#url=${encodeURIComponent(fileUrl)}&mode=sparql`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.PlaygroundEditor && !document.getElementById("run").disabled, null, { timeout: 90000 });
    return page;
  };
  // Start a query and watch #out: when the note first shows, how many rows it
  // had, and when the run ended (qmeta stops saying ⏳).
  const start = (page, q, fmt = "table") => page.evaluate(([query, f]) => {
    const w = { noteAt: 0, noteRows: 0, noteText: "", doneAt: 0, working: "", skel: 0 };
    window.__stream = w;
    const t0 = performance.now();
    const look = () => {
      const note = document.querySelector("#out .stream-note");
      if (note && !w.doneAt) {
        const rows = document.querySelectorAll("#out table tbody tr, #out .rcard").length;
        if (!w.noteAt && rows) w.noteAt = performance.now() - t0;
        w.noteRows = Math.max(w.noteRows, rows);
        const line = document.querySelector("#out .stream-working");
        if (line && rows) w.working = line.textContent;
        w.skel = Math.max(w.skel, document.querySelectorAll("#out table tfoot.stream-skel tr .spindle").length ? document.querySelectorAll("#out table tfoot.stream-skel tr").length : 0);
        w.noteText = note.textContent;
      }
      const m = document.getElementById("qmeta").textContent || "";
      if (m && !/^⏳/.test(m) && !w.doneAt) w.doneAt = performance.now() - t0;
    };
    window.__streamObs = new MutationObserver(look);
    window.__streamObs.observe(document.getElementById("out"), { childList: true, subtree: true, characterData: true });
    window.__streamObs.observe(document.getElementById("qmeta"), { childList: true, subtree: true, characterData: true });
    document.getElementById("fmt").value = f;
    document.getElementById("qmeta").textContent = "";
    window.PlaygroundEditor.setText("q", query);
    document.getElementById("run").click();
  }, [q, fmt]);
  const finish = async (page, timeout = 120000) => {
    await page.waitForFunction(() => window.__stream.doneAt > 0, null, { timeout }).catch(() => {});
    return page.evaluate(() => ({
      ...window.__stream,
      meta: document.getElementById("qmeta").textContent || "",
      rows: document.querySelectorAll("#out table tbody tr").length,
      cards: document.querySelectorAll("#out .rcard").length,
      noteLeft: !!document.querySelector("#out .stream-note"),
      workingLeft: !!document.querySelector("#out .stream-working, #out .stream-skel"),
      out: (document.getElementById("out").textContent || "").slice(0, 200),
    }));
  };

  for (const sync of [false, true]) {
    const reader = sync ? "sync" : "async";
    const page = await open(sync);

    // A scan: its first rows show under the note, then the result replaces them.
    await start(page, SCAN_Q);
    const r = await finish(page);
    check(r.noteAt > 0 && r.noteAt < r.doneAt, `${reader}: the first rows showed before the query ended (note at ${r.noteAt | 0} ms, end at ${r.doneAt | 0} ms)`);
    check(r.noteRows > 0 && r.noteRows <= 500, `${reader}: the note showed between 1 and 500 rows, the table's page (${r.noteRows})`);
    check(/while the query runs/.test(r.noteText), `${reader}: the note says the rows are a part: ${r.noteText}`);
    check(/^Still working · [\d,]+ rows? found so far · first row after [\d.]+ m?s…$/.test(r.working) && r.skel === 3 && !r.workingLeft,
      `${reader}: while it runs, "Still working" and three empty rows with spindles under the table, gone at the end (${JSON.stringify({ working: r.working, skel: r.skel, left: r.workingLeft })})`);
    check(!r.noteLeft && r.rows === 500 && r.meta.startsWith(`${SCAN_ROWS} row(s)`), `${reader}: the result replaced them (${r.rows} rows, ${r.meta.slice(0, 80)})`);
    check(/ · first row [\d.]+ m?s · \d+ ms/.test(r.meta), `${reader}: the result line says when the first row came: ${r.meta}`);

    // Cards stream too.
    await start(page, `SELECT ?s ?next WHERE { ?s <http://stream.test/next> ?next } LIMIT 40000`, "cards");
    const c = await finish(page);
    check(c.noteAt > 0 && c.noteAt < c.doneAt && !c.noteLeft && c.cards > 0, `${reader}: Cards show the first rows while the query runs, then the result (${JSON.stringify({ noteAt: c.noteAt | 0, doneAt: c.doneAt | 0, cards: c.cards })})`);
    await page.close();

    // Cancel keeps the rows found so far, and says so.
    const p2 = await open(sync);
    await start(p2, SCAN_Q2);
    await p2.waitForFunction(() => window.__stream.noteAt > 0, null, { timeout: 60000 }).catch(() => {});
    await p2.evaluate(() => document.getElementById("run").click()); // the Run button is Cancel while a query runs
    await p2.waitForTimeout(500);
    const k = await p2.evaluate(() => ({
      meta: document.getElementById("qmeta").textContent || "",
      rows: document.querySelectorAll("#out table tbody tr").length,
      note: (document.querySelector("#out .stream-note") || {}).textContent || "",
      run: document.getElementById("run").textContent,
      working: !!document.querySelector("#out .stream-working, #out .stream-skel"),
    }));
    check(/cancelled · \d+ rows? kept/.test(k.meta) && k.rows > 0 && /^Stopped/.test(k.note) && !/Cancel/.test(k.run) && !k.working,
      `${reader}: Cancel keeps the first rows and says they are a part: ${JSON.stringify(k)}`);

    // An ORDER BY has no row before its end: no note, just the result.
    await start(p2, ORDER_Q);
    const o = await finish(p2);
    check(o.noteAt === 0 && o.rows === 5, `${reader}: ORDER BY shows no early rows (${JSON.stringify({ noteAt: o.noteAt, rows: o.rows, meta: o.meta.slice(0, 60) })})`);
    await p2.close();
  }

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", fileBytes: file.length, rangeReads: reads, failures: fails }, null, 2));
  await browser.close();
  server.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => {
  console.log(JSON.stringify({ verdict: "FAIL", failures: fails.concat([String((e && e.stack) || e).slice(0, 400)]) }, null, 2));
  process.exit(1);
});
