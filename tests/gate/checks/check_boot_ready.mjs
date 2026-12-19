// Run is not usable before the page has opened what its link names.
//
// The Run button and the editor are on the page about a second before the
// engine is compiled and the dataset of the link is opened, longer on a slow
// machine. Run used to be enabled all that time: a query run then ran on no
// graph, and when the dataset opened its "Connected…" note replaced the output.
// Nothing was shown, no error, no rows. The gate's own pages wait for "Run is
// enabled" before their first query, so on a slow runner a check now and then
// lost that query and ran out its wait (check_service_rete, check_stream_rows:
// one run in sixty here, most runs with the CPU slowed six times).
//
// This check clicks Run at the first instant the button is enabled, from
// inside the page, and wants the answer: for a link to a remote file, and for
// one to a bundled dataset. It also wants to have seen the button disabled.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { launchBrowser } from "./_browser.mjs";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const embeddedFixture = async (name) => {
  const html = await readFile("/work/docs/playground.html", "utf8");
  const marker = "const RETE_DATASETS_B64 = ";
  const start = html.indexOf(marker);
  if (start < 0) throw new Error("tracked playground has no embedded dataset map");
  const jsonStart = start + marker.length;
  const expression = html.slice(jsonStart, html.indexOf("\n", jsonStart)).trim().replace(/;$/, "");
  const encoded = JSON.parse(expression)[name];
  if (!encoded) throw new Error(`tracked playground has no embedded ${name} dataset`);
  return Buffer.from(encoded, "base64");
};

const QUERY = "SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 5";

const main = async () => {
  const fixture = await embeddedFixture("causal");
  const PATH = "/boot-ready.rete";
  const server = createServer((req, res) => {
    if (req.url?.split("?")[0] !== PATH) { res.writeHead(404); res.end("not found"); return; }
    const common = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "Content-Range,Content-Length,Accept-Ranges",
      "Accept-Ranges": "bytes",
    };
    const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), fixture.length - 1) : fixture.length - 1;
      const body = fixture.subarray(start, end + 1);
      res.writeHead(206, { ...common, "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${end}/${fixture.length}`, "Content-Length": body.length });
      res.end(body);
      return;
    }
    res.writeHead(200, { ...common, "Content-Type": "application/octet-stream", "Content-Length": fixture.length });
    res.end(fixture);
  });
  const port = await listen(server);
  const fixtureUrl = `http://127.0.0.1:${port}${PATH}`;

  const PGPORT = process.env.PGPORT || "8090";
  const browser = await launchBrowser();
  const failures = [];
  const pageErrors = [];
  const evidence = {};

  for (const [name, hash, open] of [
    ["remote link", `#url=${encodeURIComponent(fixtureUrl)}&mode=sparql`, (f) => !!f && f.url === fixtureUrl],
    ["bundled dataset", "#dataset=causal&load=bundled&mode=sparql", (f) => !!f && f.inMemoryBytes > 0],
  ]) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));
    // Before any script of the page: watch the button, and click it the first
    // time it is there, enabled, with the editor up (what the checks wait for).
    await page.addInitScript((q) => {
      const probe = window.__bootProbe = { sawDisabled: false, clickedAt: 0, facts: null };
      const timer = setInterval(() => {
        const run = document.getElementById("run");
        if (!run) return;
        if (run.disabled) { probe.sawDisabled = true; return; }
        if (!window.PlaygroundEditor) return;
        clearInterval(timer);
        probe.clickedAt = Math.round(performance.now());
        try { probe.facts = window.__reteOpenFacts ? window.__reteOpenFacts() : null; } catch (e) { probe.facts = null; }
        window.PlaygroundEditor.setText("q", q);
        run.click();
      }, 4);
    }, QUERY);
    await page.goto(`http://localhost:${PGPORT}/playground.html${hash}`, { waitUntil: "domcontentloaded" });
    const answered = await page.waitForFunction(
      () => document.querySelectorAll("#out table tbody tr").length > 0 || !!document.querySelector("#out .error-box"),
      undefined,
      { timeout: 60000 },
    ).then(() => true, () => false);
    const seen = await page.evaluate(() => ({
      probe: window.__bootProbe,
      rows: document.querySelectorAll("#out table tbody tr").length,
      err: ((document.querySelector("#out .error-box") || {}).textContent || "").slice(0, 160),
      qmeta: ((document.getElementById("qmeta") || {}).textContent || "").slice(0, 80),
      out: ((document.getElementById("out") || {}).innerText || "").slice(0, 80),
    }));
    evidence[name] = { clickedAt: seen.probe.clickedAt, sawDisabled: seen.probe.sawDisabled, rows: seen.rows, qmeta: seen.qmeta };
    if (!seen.probe.clickedAt) failures.push(`${name}: Run never became enabled`);
    if (!seen.probe.sawDisabled) failures.push(`${name}: Run was never seen disabled while the page started`);
    if (!open(seen.probe.facts)) {
      failures.push(`${name}: Run was enabled before the dataset was open (${JSON.stringify(seen.probe.facts).slice(0, 160)})`);
    }
    if (!answered || seen.rows !== 5 || seen.err) {
      failures.push(`${name}: the query run as soon as Run was enabled gave ${seen.rows} rows, expected 5 (error "${seen.err}", status "${seen.qmeta}", output "${seen.out}")`);
    }
    await page.close();
  }

  if (pageErrors.length) failures.push(`page errors: ${pageErrors.slice(0, 2).join(" | ")}`);
  await browser.close();
  server.close();

  const pass = failures.length === 0;
  console.log(JSON.stringify({
    verdict: pass ? "PASS" : "FAIL",
    note: "Run is disabled until the page has opened what its link names; a query run the instant it is enabled answers (remote link, bundled dataset)",
    evidence,
    failures,
  }, null, 2));
  process.exit(pass ? 0 : 1);
};

main().catch((e) => {
  console.log(JSON.stringify({ verdict: "FAIL", error: String(e && e.stack || e).slice(0, 400) }, null, 2));
  process.exit(1);
});
