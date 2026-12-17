// A remote SELECT shows its first rows while it runs. The file is built here
// with the engine (60,000 subjects, a few MB) and served by Range with a delay
// on every read, so a scan takes seconds and its first rows have time to show.
// On the async reader (the default) and the sync one: the first rows appear
// under a note before the query ends; later rows are added to the same table
// (or cards), and the result goes into it, so no row on screen is drawn again;
// Cancel keeps them and says so; an ORDER BY shows none (it has no row before
// its end).
// While it runs, a strip of the file shows the parts read. The table's pages
// past the 500 rows read come from the result the engine keeps. A second
// served file, added as a source, is federated with the first: both run at
// once, each with its strip, a log says what each was asked, the merged rows
// show while they run, and the log stays under the result.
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
const buildFixture = (n = N, tag = "item") => {
  const glue = `${ROOT}/web/pkg-nomodules/rete_wasm.js`;
  const context = vm.createContext({ console, TextDecoder, TextEncoder, URL, WebAssembly, Uint8Array });
  vm.runInContext(fs.readFileSync(glue, "utf8"), context, { filename: glue });
  context.wasmBytes = fs.readFileSync(`${ROOT}/web/pkg-nomodules/rete_wasm_bg.wasm`);
  vm.runInContext("wasm_bindgen.initSync({ module: wasmBytes })", context);
  const lines = [];
  for (let i = 0; i < n; i++) {
    const s = `<http://stream.test/${tag}/${i}>`;
    lines.push(`${s} ${P} "${tag} ${i}, a label long enough to spread the dictionary over many blocks" .`);
    lines.push(`${s} <http://stream.test/next> <http://stream.test/${tag}/${(i * 7919 + 1) % n}> .`);
  }
  return Buffer.from(vm.runInContext("wasm_bindgen", context).build(lines.join("\n"), "nt"));
};

const main = async () => {
  const file = buildFixture();
  const other = buildFixture(N, "other");
  let reads = 0;
  const server = createServer((req, res) => {
    const file_ = /other\.rete/.test(req.url) ? other : file;
    const common = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Content-Range,Content-Length,Accept-Ranges",
      "Accept-Ranges": "bytes",
    };
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (req.method === "HEAD" || !range) {
      res.writeHead(200, { ...common, "Content-Type": "application/octet-stream", "Content-Length": file_.length });
      res.end(req.method === "HEAD" ? undefined : file_);
      return;
    }
    reads++;
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), file_.length - 1) : file_.length - 1;
    const body = file_.subarray(start, end + 1);
    setTimeout(() => {
      res.writeHead(206, { ...common, "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${end}/${file_.length}`, "Content-Length": body.length });
      res.end(body);
    }, DELAY_MS);
  });
  const port = await new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
  const fileUrl = `http://127.0.0.1:${port}/stream.rete`;
  const otherUrl = `http://127.0.0.1:${port}/other.rete`;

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
    const w = { noteAt: 0, noteRows: 0, noteText: "", doneAt: 0, working: "", skel: 0, strip: "", meterText: "", meterAt: 0, tables: 0, grids: 0 };
    window.__stream = w;
    // The first row (or card) drawn, and every table (or cards grid) drawn
    // while the query ran: rows added to one view leave both in place.
    const refs = window.__streamRefs = { row: null, card: null, table: null, grid: null };
    const t0 = performance.now();
    const look = () => {
      const note = document.querySelector("#out .stream-note");
      if (note && !w.doneAt) {
        const rows = document.querySelectorAll("#out table tbody tr, #out .rcard").length;
        if (!w.noteAt && rows) w.noteAt = performance.now() - t0;
        w.noteRows = Math.max(w.noteRows, rows);
        const table = document.querySelector("#out table"), grid = document.querySelector("#out .cards-grid");
        if (table && table !== refs.table) { refs.table = table; w.tables++; }
        if (grid && grid !== refs.grid) { refs.grid = grid; w.grids++; }
        if (!refs.row) refs.row = document.querySelector("#out table tbody tr");
        if (!refs.card) refs.card = document.querySelector("#out .rcard");
        const line = document.querySelector("#out .file-meter .fm-step");
        if (line && rows) w.working = line.textContent;
        w.skel = Math.max(w.skel, document.querySelectorAll("#out table tfoot.stream-skel tr .spindle").length ? document.querySelectorAll("#out table tfoot.stream-skel tr").length : 0);
        w.noteText = note.textContent;
      }
      // The file meter: from Run to the end, the strip of the file (its
      // size at the right end) and what was read of it.
      const meter = document.querySelector("#out .file-meter");
      if (meter && !w.doneAt && meter.querySelector("canvas")) {
        if (!w.meterAt) w.meterAt = performance.now() - t0;
        w.strip = (meter.querySelector(".fm-cap-r") || {}).textContent || "?";
        const t = (meter.querySelector(".fm-text") || {}).textContent || "";
        if (/ of a /.test(t)) w.meterText = t;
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
      workingLeft: !!document.querySelector("#out .stream-working, #out .stream-skel, #out .file-meter"),
      pager: ((document.querySelector("#out .tbl-pager .tbl-pg-info") || {}).textContent || ""),
      // Still the first row and table (or card and grid) drawn while it ran.
      keptRow: !!window.__streamRefs.row && window.__streamRefs.row.isConnected &&
        document.querySelector("#out table tbody tr") === window.__streamRefs.row &&
        document.querySelector("#out table") === window.__streamRefs.table,
      keptCard: !!window.__streamRefs.card && window.__streamRefs.card.isConnected &&
        document.querySelector("#out .rcard") === window.__streamRefs.card,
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
    check(!r.noteLeft && r.rows === 500 && r.meta.startsWith(`${SCAN_ROWS} row(s)`), `${reader}: the result is shown (${r.rows} rows, ${r.meta.slice(0, 80)})`);
    check(r.tables === 1 && r.keptRow,
      `${reader}: rows were added to the table drawn first, and the result went into it: no row was drawn again (${JSON.stringify({ tables: r.tables, kept: r.keptRow, firstRows: r.noteRows })})`);
    check(/ · first row [\d.]+ m?s · \d+ ms/.test(r.meta), `${reader}: the result line says when the first row came: ${r.meta}`);
    check(/\d/.test(r.strip), `${reader}: while it ran, a strip of the file showed the parts read (its size: ${JSON.stringify(r.strip)})`);
    check(r.meterAt > 0 && r.meterAt < r.noteAt && /^Read [\d.]+ [KMG]?B of a [\d.]+ [KMG]?B file \([\d.]+%\) · [\d,]+ requests? · [\d.]+ s$/.test(r.meterText),
      `${reader}: the file meter showed from Run, before the first rows, with what was read of the file: ${JSON.stringify({ at: r.meterAt | 0, note: r.noteAt | 0, text: r.meterText })}`);
    // Pages: 100 rows a page, the last one past the 500 rows read, read
    // from the result the engine keeps.
    check(r.pager === `Rows 1–100 of ${Number(SCAN_ROWS).toLocaleString("en-US")} · page 1 of ${Math.ceil(SCAN_ROWS / 100).toLocaleString("en-US")}`, `${reader}: the table's pager: ${r.pager}`);
    await page.evaluate(() => document.querySelector("#out .tbl-pager [data-pg=last]").click());
    await page.waitForFunction(() => !document.querySelector("#out .tbl-far .tbl-far-note") && document.querySelectorAll("#out .tbl-far tr").length > 0, null, { timeout: 30000 }).catch(() => {});
    const last = await page.evaluate(() => ({
      far: Array.from(document.querySelectorAll("#out .tbl-far tr")).map((tr) => tr.textContent),
      shown: Array.from(document.querySelectorAll("#out table tbody:not(.tbl-far) tr")).filter((tr) => !tr.classList.contains("tr-hidden")).length,
      info: (document.querySelector("#out .tbl-pager .tbl-pg-info") || {}).textContent || "",
    }));
    const lastN = SCAN_ROWS % 100 || 100, lastA = SCAN_ROWS - lastN + 1;
    check(last.far.length === lastN && last.shown === 0 && last.far.every((t) => /stream\.test\/item\/\d+.*7/.test(t)) &&
      last.info.startsWith(`Rows ${lastA.toLocaleString("en-US")}–${Number(SCAN_ROWS).toLocaleString("en-US")} of`),
      `${reader}: the last page's rows were read from the result (${JSON.stringify({ n: last.far.length, shown: last.shown, info: last.info, first: (last.far[0] || "").slice(0, 80) })})`);
    const sizes = await page.evaluate(() => Array.from(document.querySelectorAll("#out .tbl-pager select[data-pg-size] option")).map((o) => o.value).join(","));
    check(sizes === "100,250,500", `${reader}: Rows per page offers 100, 250 and 500: ${sizes}`);
    await page.selectOption("#out .tbl-pager select[data-pg-size]", "250");
    const size = await page.evaluate(() => (document.querySelector("#out .tbl-pager .tbl-pg-info") || {}).textContent || "");
    const pages250 = Math.ceil(SCAN_ROWS / 250);
    check(new RegExp(` · page ${pages250} of ${pages250}$`).test(size), `${reader}: 250 rows a page keeps the last rows in view: ${size}`);

    // Cards stream too.
    await start(page, `SELECT ?s ?next WHERE { ?s <http://stream.test/next> ?next } LIMIT 40000`, "cards");
    const c = await finish(page);
    if (!sync) {
      // SHACL over HTTP range shows the same file meter while it validates.
      const shape = "@prefix sh: <http://www.w3.org/ns/shacl#> .\n" +
        "<http://stream.test/S> a sh:NodeShape ; sh:targetSubjectsOf <http://stream.test/next> ;\n" +
        "  sh:property [ sh:path <http://stream.test/p> ; sh:minCount 1 ] .\n";
      const sh = await page.evaluate(async (shapeText) => {
        document.querySelector('[data-mode="shacl"]').click();
        window.PlaygroundEditor.setText("shapeText", shapeText);
        const w = { strip: "", text: "", step: "", done: false, reads: 0, heat: "", hist: 0 };
        const look = () => {
          const m = document.querySelector("#shaclOut .file-meter");
          if (!m || m.classList.contains("fm-done")) return;
          w.strip = (m.querySelector(".fm-cap-r") || {}).textContent || "";
          const heat = m.querySelector(".fm-heat:not([hidden])"), hist = m.querySelector(".fm-hist-wrap:not([hidden]) canvas");
          if (heat) w.heat = heat.textContent || "";
          if (hist) w.hist = Math.max(w.hist, hist.width);
          w.step = (m.querySelector(".fm-step") || {}).textContent || "";
          const t = (m.querySelector(".fm-text") || {}).textContent || "";
          if (/ of a /.test(t)) w.text = t;
          const n = /· ([\d,]+) requests? ·/.exec(t);
          if (n) w.reads = Math.max(w.reads, Number(n[1].replace(/,/g, "")));
        };
        const obs = new MutationObserver(look);
        obs.observe(document.getElementById("shaclOut"), { childList: true, subtree: true, characterData: true });
        document.getElementById("shaclRun").click();
        const t0 = performance.now();
        while (performance.now() - t0 < 90000) {
          await new Promise((r) => setTimeout(r, 200));
          const out = document.getElementById("shaclOut");
          if (out && !out.querySelector(".file-meter:not(.fm-done)") && /conform|violation|result/i.test(out.textContent)) { w.done = true; break; }
        }
        obs.disconnect();
        w.out = (document.getElementById("shaclOut").textContent || "").slice(0, 120);
        document.querySelector('[data-mode="sparql"]').click();
        return w;
      }, shape);
      check(sh.done && /\d/.test(sh.strip) && / of a /.test(sh.text) && /Validating/.test(sh.step) && sh.reads > 0,
        `SHACL over range shows the file meter while it validates: ${JSON.stringify(sh)}`);
      // The file was read by the queries before: SHACL reads some of the
      // same parts again, and the meter's heat says so over a histogram.
      check(sh.hist > 0 && /^Heat in this tab: [\d.]+ [KMG]?B fetched again, in [\d,]+ parts? of the file, up to [\d,]+×/.test(sh.heat),
        `SHACL's meter shows the heat of the file in this tab: ${JSON.stringify({ heat: sh.heat, hist: sh.hist })}`);
    }
    check(c.noteAt > 0 && c.noteAt < c.doneAt && !c.noteLeft && c.cards > 0, `${reader}: Cards show the first rows while the query runs, then the result (${JSON.stringify({ noteAt: c.noteAt | 0, doneAt: c.doneAt | 0, cards: c.cards })})`);
    check(c.grids === 1 && c.keptCard, `${reader}: cards were added to the grid drawn first, and the result went into it (${JSON.stringify({ grids: c.grids, kept: c.keptCard })})`);
    await page.close();

    // Cancel keeps the rows found so far, and says so.
    const p2 = await open(sync);
    await start(p2, SCAN_Q2);
    const firstRows = await p2.waitForFunction(() => window.__stream.noteAt > 0, null, { timeout: 60000 }).then(() => true, () => false);
    check(firstRows, `${reader}: the query to cancel shows its first rows within 60 s: ${JSON.stringify(await p2.evaluate(() => document.getElementById("qmeta").textContent || ""))}`);
    await p2.evaluate(() => document.getElementById("run").click()); // the Run button is Cancel while a query runs
    // Cancel ends the run at once; a busy runner may take a moment to paint it.
    await p2.waitForFunction(() => !/^⏳/.test(document.getElementById("qmeta").textContent || ""), null, { timeout: 10000 }).catch(() => {});
    const k = await p2.evaluate(() => ({
      meta: document.getElementById("qmeta").textContent || "",
      rows: document.querySelectorAll("#out table tbody tr").length,
      note: (document.querySelector("#out .stream-note") || {}).textContent || "",
      run: document.getElementById("run").textContent,
      working: !!document.querySelector("#out .stream-working, #out .stream-skel, #out .file-meter"),
    }));
    check(/cancelled · \d+ rows? kept/.test(k.meta) && k.rows > 0 && /^Stopped/.test(k.note) && !/Cancel/.test(k.run) && !k.working,
      `${reader}: Cancel keeps the first rows and says they are a part: ${JSON.stringify(k)}`);

    // An ORDER BY has no row before its end: no note, just the result.
    await start(p2, ORDER_Q);
    const o = await finish(p2);
    check(o.noteAt === 0 && o.rows === 5, `${reader}: ORDER BY shows no early rows (${JSON.stringify({ noteAt: o.noteAt, rows: o.rows, meta: o.meta.slice(0, 60) })})`);

    // Cancel before the query reaches the engine ends the run too, and the
    // next query still runs. First in the same moment as Run (the worker is
    // ready, the query not yet posted); then once the task has turned (a new
    // worker exists and is still starting), which used to leave the run
    // "querying" for good.
    const cancelEarly = (yieldFirst) => p2.evaluate(async ([query, y]) => {
      document.getElementById("qmeta").textContent = "";
      window.PlaygroundEditor.setText("q", query);
      document.getElementById("run").click();
      if (y) await new Promise((r) => setTimeout(r, 0));
      document.getElementById("run").click(); // Cancel
    }, [ORDER_Q, yieldFirst]);
    for (const [when, y] of [["with Run", false], ["while the engine starts", true]]) {
      await cancelEarly(y);
      await p2.waitForFunction(() => /^cancelled/.test(document.getElementById("qmeta").textContent || ""), null, { timeout: 10000 }).catch(() => {});
      const e = await p2.evaluate(() => ({ meta: document.getElementById("qmeta").textContent || "", run: document.getElementById("run").textContent }));
      check(/^cancelled/.test(e.meta) && !/Cancel/.test(e.run), `${reader}: Cancel ${when} ends the run: ${JSON.stringify(e)}`);
    }
    await start(p2, ORDER_Q);
    const o2 = await finish(p2);
    check(o2.rows === 5, `${reader}: a query after those Cancels runs (${JSON.stringify({ rows: o2.rows, meta: o2.meta.slice(0, 60) })})`);
    await p2.close();
  }

  // Federation: the second file added as a source. A remote source other than
  // the open one runs on its own engine worker, so both run at once.
  {
    const page = await open(false);
    await page.evaluate(() => document.getElementById("fedAdd").click());
    await page.evaluate(() => document.querySelector('#fedModes [data-fedmode="link"]').click());
    await page.fill("#fedLinkUrl", otherUrl);
    await page.evaluate(() => document.getElementById("fedAddConfirm").click());
    await page.waitForFunction(() => /Run federated/.test(document.getElementById("run").textContent), null, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(3000); // what the page reads after opening the file, done
    await page.evaluate((query) => {
      const w = { srcs: 0, strips: 0, both: false, rowsLive: 0, log: 0, sized: 0, seen: [], tables: 0 };
      let liveTable = null;
      window.__fed = w;
      const look = () => {
        const live = document.querySelector("#out .fed-live");
        if (!live) return;
        w.srcs = live.querySelectorAll(".fed-src").length;
        w.strips = live.querySelectorAll(".fed-strip").length;
        if (live.querySelectorAll(".fed-src.running").length >= 2) w.both = true;
        const tl = Array.from(live.querySelectorAll(".fed-src")).map((e) => e.className.replace("fed-src ", "")).join(",") + " | " + ((live.querySelector(".fed-total") || {}).textContent || "").slice(0, 60);
        if (w.seen[w.seen.length - 1] !== tl && w.seen.length < 40) w.seen.push(tl);
        w.rowsLive = Math.max(w.rowsLive, live.querySelectorAll(".fed-rows tbody tr").length);
        const t = live.querySelector(".fed-rows table");
        if (t && t !== liveTable) { liveTable = t; w.tables++; }
        w.log = Math.max(w.log, live.querySelectorAll(".fed-log li").length);
        w.sized = Math.max(w.sized, Array.from(live.querySelectorAll(".fed-strip-end")).filter((e) => /\d/.test(e.textContent)).length);
      };
      new MutationObserver(look).observe(document.getElementById("out"), { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class"] });
      document.getElementById("fmt").value = "table";
      document.getElementById("qmeta").textContent = "";
      window.PlaygroundEditor.setText("q", query);
      document.getElementById("run").click();
    }, `SELECT ?s ?label WHERE { ?s ${P} ?label FILTER(CONTAINS(STR(?label), "77")) }`);
    await page.waitForFunction(() => /merged row/.test((document.querySelector("#out .fed-banner-head") || {}).textContent || ""), null, { timeout: 120000 }).catch(() => {});
    const f = await page.evaluate(() => ({
      ...window.__fed,
      banner: (document.querySelector("#out .fed-banner-head") || {}).textContent || "",
      kept: (document.querySelector("#out details.fed-log-done summary") || {}).textContent || "",
      keptLines: Array.from(document.querySelectorAll("#out details.fed-log-done li")).map((l) => l.textContent),
      liveLeft: !!document.querySelector("#out .fed-live"),
      meta: document.getElementById("qmeta").textContent || "",
    }));
    // "77" in 0..59,999, in each file, one row each.
    const want = (n) => { let c = 0; for (let i = 0; i < n; i++) if (String(i).includes("77")) c++; return c; };
    const total = 2 * want(N);
    check(f.srcs === 2 && f.strips === 2 && f.sized === 2, `federation: a line and a strip for each source (${JSON.stringify({ srcs: f.srcs, strips: f.strips, sized: f.sized })})`);
    check(f.both, `federation: both sources ran at once (${JSON.stringify(f.seen)})`);
    check(f.rowsLive > 0, `federation: the merged rows showed while the sources ran (${f.rowsLive})`);
    check(f.tables === 1, `federation: merged rows were added to the table drawn first, not drawn again (${f.tables} tables drawn)`);
    check(f.log >= 2 && f.keptLines.length >= 4 && f.keptLines.filter((l) => /answered [\d,]+ rows?/.test(l)).length === 2 && /^What each source was asked: \d+ steps$/.test(f.kept),
      `federation: the log said what each source was asked and answered, and stayed under the result (${JSON.stringify({ live: f.log, kept: f.kept, lines: f.keptLines.slice(0, 6) })})`);
    check(!f.liveLeft && f.banner.includes(`${total} merged row(s)`) && f.meta.startsWith(`${total} row(s)`) && / · first row [\d.]+ m?s · /.test(f.meta),
      `federation: the result replaced the live view (${JSON.stringify({ banner: f.banner, meta: f.meta.slice(0, 120), want: total })})`);
    await page.close();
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
