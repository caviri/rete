// Query limits in the real playground: each of the four trips on a local
// fixture, on every path a query takes, as a plain message that names the limit
// and how to raise it, and the page is usable afterwards.
//
// The paths: an in-memory graph (the query runs on the page's own thread), and a
// local file opened lazily (the query runs in the worker, on the plain engine and
// on the Asyncify one: two different wasm binaries with their own glue for the
// arguments). The fixtures are built in the page by the page's own engine, so
// there is nothing to download.
//
// What "usable afterwards" means here: the run button says Run again, no page
// error was thrown, the same graph answers a small query under the same limits,
// the worker was not reset (its session still serves the next query), the agent
// tools honour the same limits, and the Settings group keeps what was typed
// across a reload.
import { launchBrowser } from "./_browser.mjs";
import { expect } from "./_expect.mjs";

const PGPORT = process.env.PGPORT || "8090";
const t = expect("check_query_limits");
const B = "https://example.org/gate/limits/";

// 3,000 subjects in ten groups of 300: the self-join on the group is 900,000 rows
// for 3,000 subjects, a join a limit has to catch.
const JOIN_Q = `SELECT ?a ?b WHERE { ?a <${B}group> ?g . ?b <${B}group> ?g }`;
const ALL_Q = `SELECT ?s ?g WHERE { ?s <${B}group> ?g }`;
const SMALL_Q = `SELECT ?s WHERE { ?s <${B}group> <${B}g/0> } LIMIT 3`;
// The file for the fetch limit: many MB, so a scan reads far past a small limit.
const WIDE_Q = `SELECT ?s ?o WHERE { ?s <${B}name> ?o }`;

const noLimits = { on: true, fetchMb: null, timeS: null, rowsHeld: null, resultRows: null };
const only = (k, v) => ({ ...noLimits, [k]: v });

// In-page builds, as base64 (a Uint8Array crosses the bridge as a number array).
const buildJoin = (B) => {
  const lines = [];
  for (let i = 0; i < 3000; i++) lines.push(`<${B}s${i}> <${B}group> <${B}g/${i % 10}> .`);
  const bytes = wasm_bindgen.build(lines.join("\n"), "nt");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const buildWide = (B) => {
  const lines = [];
  let seed = 20260108;
  const noise = () => {
    let s = "";
    for (let k = 0; k < 160; k++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      s += ((seed >>> 8) & 0x7fffff).toString(36).padStart(5, "0") + "-";
    }
    return s;
  };
  for (let i = 0; i < 20000; i++) {
    lines.push(`<${B}w${i}> <${B}name> "${noise()}" .`);
    lines.push(`<${B}w${i}> <${B}group> <${B}g/${i % 10}> .`);
  }
  const bytes = wasm_bindgen.build(lines.join("\n"), "nt");
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

const pageErrors = [];

const openPage = async (browser, { limits, asyncReads = false, lazy = false }) => {
  const page = await browser.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));
  // Which engine ran: the Asyncify build is a separate wasm the page fetches only when it uses it.
  page.asyncRequests = [];
  page.on("request", (r) => { if (/rete_wasm_async/.test(r.url())) page.asyncRequests.push(r.url()); });
  await page.addInitScript(([lim, async, lazyAboveMB]) => {
    try {
      localStorage.setItem("asyncReadsOn", async ? "1" : "0");
      if (lazyAboveMB === null) localStorage.removeItem("localLazyAboveMB");
      else localStorage.setItem("localLazyAboveMB", String(lazyAboveMB));
      if (lim) localStorage.setItem("rete.pg.limits", JSON.stringify(lim));
    } catch (e) { /* private mode */ }
  }, [limits || null, asyncReads, lazy ? 0 : null]);
  await page.goto(`http://localhost:${PGPORT}/playground.html#dataset=causal&load=bundled&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => window.PlaygroundEditor && document.getElementById("run") && !document.getElementById("run").disabled,
    null, { timeout: 90000 });
  return page;
};

const attach = async (page, bytes) => {
  await page.setInputFiles("#loadFileInput", { name: "gate-limits.rete", mimeType: "application/octet-stream", buffer: bytes });
  await page.waitForFunction((want) => {
    const f = window.__reteOpenFacts && window.__reteOpenFacts();
    return !!f && (f.local === true || f.inMemoryBytes === want);
  }, bytes.length, { timeout: 240000 });
};

const run = async (page, query) => {
  const label = await page.evaluate(() => document.getElementById("run").textContent);
  await page.evaluate((q) => {
    window.__qmetaBefore = (document.getElementById("qmeta") || {}).textContent || "";
    window.PlaygroundEditor.setText("q", q);
    document.getElementById("run").click();
  }, query);
  await page.waitForFunction(() => {
    const qm = (document.getElementById("qmeta") || {}).textContent || "";
    return !!document.querySelector("#out .error-box") || (qm !== window.__qmetaBefore && /row\(s\)|triples|boolean/i.test(qm));
  }, null, { timeout: 240000 });
  // The worker's run button says Cancel while it runs and Run again once it is over.
  await page.waitForFunction((l) => document.getElementById("run").textContent === l, label, { timeout: 30000 });
  return page.evaluate(() => ({
    headline: (document.querySelector("#out .err-headline") || {}).textContent || "",
    advice: (document.querySelector("#out .err-advice") || {}).textContent || "",
    action: !!document.querySelector("#out [data-open-limits]"),
    qmeta: (document.getElementById("qmeta") || {}).textContent || "",
    rows: document.querySelectorAll("#out table tbody tr").length,
    run: document.getElementById("run").textContent,
  }));
};

// Lift the time limit through the agent tool, as a person would empty its box.
const liftTime = (page) => page.evaluate(() => window.retePlaygroundTools.call("set_settings", { limits: { timeoutMs: null } }));

const tripped = (name, r, headline, advice) => {
  t.match(`${name}:headline`, r.headline, headline, "the error must say which limit it was");
  t.match(`${name}:advice`, r.advice, advice, "the message must give the amounts and the way out");
  t.match(`${name}:advice`, r.advice, /Settings → Limits/, "the message must say where to raise it");
  t.ok(`${name}:action`, r.action, "the message must offer to open the limits");
  t.equal(`${name}:rows`, r.rows, 0, "a stopped query must show no rows, as if it were complete");
};

const main = async () => {
  const browser = await launchBrowser();
  let joinBytes = null;
  let wideBytes = null;
  try {
    const b = await openPage(browser, {});
    joinBytes = Buffer.from(await b.evaluate(buildJoin, B), "base64");
    wideBytes = Buffer.from(await b.evaluate(buildWide, B), "base64");
    await b.close();
    t.ok("wide fixture is many MB", wideBytes.length > 4 * 1024 * 1024, `it is ${wideBytes.length} bytes: a scan has to read far past a small limit`);

    // ---- the settings group: defaults, typing, persistence ---------------------
    {
      const page = await openPage(browser, {});
      await page.evaluate(() => document.getElementById("settingsBtn").click());
      const d = await page.evaluate(() => ({
        on: document.getElementById("limitsOn").checked,
        fetch: document.getElementById("limitFetchMb").value,
        time: document.getElementById("limitTimeS").value,
        rows: document.getElementById("limitRowsHeld").value,
        result: document.getElementById("limitResultRows").value,
      }));
      t.equal("defaults:on", d.on, true, "limits are on by default");
      t.equal("defaults:fetch", d.fetch, "512", "512 MB fetched by default");
      t.equal("defaults:rows", d.rows, "5000000", "five million rows held by default");
      t.equal("defaults:result", d.result, "1000000", "a million result rows by default");
      t.equal("defaults:time", d.time, "", "no time limit by default: Cancel stops a query in the worker, and a runaway one in the page is stopped by the rows it holds");
      await page.fill("#limitTimeS", "7");
      await page.dispatchEvent("#limitTimeS", "change");
      await page.fill("#limitFetchMb", "");
      await page.dispatchEvent("#limitFetchMb", "change");
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.PlaygroundEditor && document.getElementById("run") && !document.getElementById("run").disabled, null, { timeout: 90000 });
      await page.evaluate(() => document.getElementById("settingsBtn").click());
      const kept = await page.evaluate(() => ({
        time: document.getElementById("limitTimeS").value,
        fetch: document.getElementById("limitFetchMb").value,
        rows: document.getElementById("limitRowsHeld").value,
      }));
      t.equal("persist:time", kept.time, "7", "a typed limit survives a reload");
      t.equal("persist:fetch-emptied", kept.fetch, "", "an emptied box (no limit) survives a reload");
      t.equal("persist:rows", kept.rows, d.rows, "the others are untouched");
      await page.click("#limitsReset");
      const back = await page.evaluate(() => document.getElementById("limitTimeS").value);
      t.equal("reset:time", back, d.time, "Back to the defaults restores them");
      await page.click("#limitsOn");
      const off = await page.evaluate(() => ({ on: document.getElementById("limitsOn").checked, dis: document.getElementById("limitTimeS").disabled }));
      t.equal("off:on", off.on, false, "limits can be turned off");
      t.equal("off:disabled", off.dis, true, "and the boxes show it");
      await page.close();
    }

    // ---- an in-memory graph: the query runs on the page's own thread ----------
    {
      const cases = [
        ["rows", only("rowsHeld", 5000), JOIN_Q, /held too many rows/, /held [\d,]+ rows at once \(the limit is 5,000\)/],
        ["result", only("resultRows", 100), ALL_Q, /result is bigger than the limit/, /would have [\d,]+ rows; the limit is 100/],
        ["time", only("timeS", 0), JOIN_Q, /ran longer than the limit/, /ran for more than 0 s/],
      ];
      for (const [name, limits, q, headline, advice] of cases) {
        const page = await openPage(browser, { limits });
        await attach(page, joinBytes);
        const r = await run(page, q);
        tripped(`memory:${name}`, r, headline, advice);
        // The same graph, the same limits, a small question (a zero time limit stops
        // that one too, so that limit is lifted first).
        if (name === "time") await liftTime(page);
        const ok = await run(page, SMALL_Q);
        t.equal(`memory:${name}:after`, ok.rows, 3, "the page must answer the next query");
        t.equal(`memory:${name}:after:error`, ok.headline, "", "and show no error");
        await page.close();
      }
      // The message's button opens Settings at the limits.
      const page = await openPage(browser, { limits: only("resultRows", 100) });
      await attach(page, joinBytes);
      await run(page, ALL_Q);
      await page.evaluate(() => document.querySelector("#out [data-open-limits]").click());
      t.equal("open-limits", await page.evaluate(() => !document.getElementById("settingsModal").classList.contains("hidden")), true,
        "Open limits must open Settings");
      await page.close();
    }

    // ---- a local file read lazily: the query runs in the worker -----------------
    for (const [engine, asyncReads] of [["sync", false], ["async", true]]) {
      const cases = [
        ["fetch", only("fetchMb", 0.05), WIDE_Q, wideBytes, /fetched more than the limit/, /had fetched [\d.,]+ [KM]?B[^.]*past the limit of [\d.,]+ [KM]?B/],
        ["rows", only("rowsHeld", 5000), JOIN_Q, joinBytes, /held too many rows/, /the limit is 5,000/],
        ["result", only("resultRows", 100), ALL_Q, joinBytes, /result is bigger than the limit/, /the limit is 100/],
        ["time", only("timeS", 0), JOIN_Q, joinBytes, /ran longer than the limit/, /ran for more than 0 s/],
      ];
      for (const [name, limits, q, bytes, headline, advice] of cases) {
        const page = await openPage(browser, { limits, asyncReads, lazy: true });
        await attach(page, bytes);
        const r = await run(page, q);
        tripped(`lazy-${engine}:${name}`, r, headline, advice);
        t.equal(`lazy-${engine}:${name}:engine`, page.asyncRequests.length > 0, asyncReads,
          "the query must have run on the engine the case names (the Asyncify wasm is fetched only when used)");
        t.equal(`lazy-${engine}:${name}:local`, await page.evaluate(() => window.__reteOpenFacts().local), true,
          "the file must have been opened lazily, so the query runs in the worker");
        // The worker is the same one: no reset, no trap, and the file still serves.
        if (name === "time") await liftTime(page);
        const ok = await run(page, SMALL_Q);
        t.equal(`lazy-${engine}:${name}:after`, ok.rows, 3, "the worker must answer the next query");
        t.equal(`lazy-${engine}:${name}:after:error`, ok.headline, "", "and show no error");
        t.ok(`lazy-${engine}:${name}:no-reset`, !/engine reset|reset/i.test(r.advice), "a spent limit is not an engine failure");
        await page.close();
      }
    }

    // ---- limits off: the same query is left alone -----------------------------------
    {
      const page = await openPage(browser, { limits: { ...noLimits, on: false } });
      await attach(page, joinBytes);
      const r = await run(page, ALL_Q);
      t.equal("off:answers", r.headline, "", "with limits off the query is not stopped");
      t.ok("off:rows", r.rows > 0, "and it answers");
      await page.close();
    }

    // ---- the agent tools honour the same limits ---------------------------------------
    {
      const page = await openPage(browser, { limits: only("resultRows", 100) });
      await attach(page, joinBytes);
      const call = (name, args) => page.evaluate(
        ([n, a]) => window.retePlaygroundTools.call(n, a).then((v) => ({ v }), (e) => ({ err: String((e && e.message) || e) })),
        [name, args || {}]);
      let r = await call("get_settings");
      t.equal("webmcp:settings", r.v && r.v.limits && r.v.limits.maxResultRows, 100, "get_settings shows the limits");
      r = await call("run_sparql", { query: ALL_Q });
      t.match("webmcp:stopped", r.err || "", /query budget exceeded: result rows [\d,]+ > limit 100.*set_settings/s,
        "run_sparql must stop at the page's limit and say how to go on");
      r = await call("run_sparql", { query: SMALL_Q });
      t.equal("webmcp:small", r.v && r.v.returned, 3, "a small query still answers");
      r = await call("set_settings", { limits: { maxResultRows: null } });
      t.ok("webmcp:raised", !!r.v && (!r.v.limits || r.v.limits.maxResultRows === undefined), "set_settings can lift a limit");
      r = await call("run_sparql", { query: ALL_Q, limit: 10 });
      t.ok("webmcp:answers", r.v && r.v.total > 100, `with the limit lifted the query answers: ${JSON.stringify(r).slice(0, 120)}`);
      await page.close();
    }
  } catch (e) {
    t.threw("check_query_limits", e);
  }

  if (pageErrors.length) t.fail("pageErrors", pageErrors.slice(0, 3).join(" | "));
  await browser.close();
  t.finish({ note: "each limit trips on the in-memory path and on the worker (plain and Asyncify engines) as a plain message naming the limit; the page answers afterwards; the agent tools and the settings group honour them" }, { indent: 2 });
};

main().catch((e) => {
  t.threw("main", e);
  t.finish({}, { indent: 2 });
});
