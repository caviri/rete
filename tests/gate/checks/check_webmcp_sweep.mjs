// Optional, slow tier: every example of every catalog dataset, run the way an
// agent runs it — through the page's own WebMCP tools (open_dataset,
// list_examples, select_example). select_example runs an example as a click
// does: its output view, its reasoning flag, its federation partners. Unlike
// check_catalog_examples (the curated examples through the Query Library),
// this also runs the starter queries from each file's own Dataset Card, which
// only the page knows, and it records how long every answer took.
//
// What fails the run: an error box, a timeout, a tool error, select_example
// saying it finished before the page had a result, a dataset that does not
// open, a result with no result line, and a CURATED example that returns
// nothing unless the catalog marks it allowEmpty. An empty card starter
// query is reported, not failed: the card generator wrote it, not a person.
// A timeout is the harness's patience, not the playground's (the page has no
// query timeout); the report says how far the query got.
//
// Runs inside the Playwright image, from tests/gate:
//   PGPORT=8090 node checks/check_webmcp_sweep.mjs
// Environment:
//   RETE_WEBMCP_SCOPE        embedded (default) | all
//   RETE_WEBMCP_DATASET      only dataset keys containing this text
//   RETE_WEBMCP_TIMEOUT_MS   per example (default 30 s embedded, 300 s remote)
//   RETE_WEBMCP_CONCURRENCY  datasets in flight at once (default 2)
//   RETE_WEBMCP_BASE         sweep this playground URL instead of the local
//                            build, e.g. the deployed page
//   RETE_WEBMCP_RUN_SKIPPED  1 = also run examples marked skipCapture
//   RETE_WEBMCP_SLOW_MS      list answers at or above this as slow (default 30 s)
// Writes tests/gate/.cache/webmcp-sweep-<browser>-<scope>.{json,md}; the last
// line printed is the JSON verdict run.mjs reads.
import fs from "node:fs";
import { launchBrowser, selectedBrowserName } from "./_browser.mjs";

const PORT = process.env.PGPORT || "8090";
const SCOPE = String(process.env.RETE_WEBMCP_SCOPE || "embedded").toLowerCase();
if (SCOPE !== "embedded" && SCOPE !== "all") {
  throw new Error(`RETE_WEBMCP_SCOPE must be embedded or all, got ${JSON.stringify(SCOPE)}`);
}
const FILTER = process.env.RETE_WEBMCP_DATASET || "";
const TIMEOUT_OVERRIDE = Number(process.env.RETE_WEBMCP_TIMEOUT_MS || 0);
const CONCURRENCY = Math.max(1, Number(process.env.RETE_WEBMCP_CONCURRENCY || 2));
const BASE = process.env.RETE_WEBMCP_BASE || `http://127.0.0.1:${PORT}/playground.html`;
const RUN_SKIPPED = process.env.RETE_WEBMCP_RUN_SKIPPED === "1";
const SLOW_MS = Number(process.env.RETE_WEBMCP_SLOW_MS || 30000);
const browserName = selectedBrowserName();
const CACHE = "/work/tests/gate/.cache";
const REPORT = `${CACHE}/webmcp-sweep-${browserName}-${SCOPE}`;

// The catalog, read the way catalog_matrix.mjs reads it: every dataset, not
// only those with curated examples (a dataset can have card starters only).
const catalogSource = fs.readFileSync("/work/web/playground-src/catalog.js", "utf8");
const win = {};
new Function("window", catalogSource)(win);
const catalog = win.RETE_PLAYGROUND_CATALOG;
if (!catalog || !Array.isArray(catalog.datasets)) throw new Error("catalog.js did not expose its datasets");

const datasets = catalog.datasets
  .map((d) => ({ key: d.key, remote: d.kind === "remote-lazy", curated: (catalog.examples || {})[d.key] || [] }))
  .filter((d) => SCOPE === "all" || !d.remote)
  .filter((d) => !FILTER || d.key.includes(FILTER));
if (!datasets.length) throw new Error(`no ${SCOPE} datasets match ${JSON.stringify(FILTER)}`);

// Busy while a run is in flight anywhere the page shows one: the result pane's
// file meter or federation log, a spinner, the Run button reading Cancel, or
// a result line that still says it is querying. Settled once there is a
// result line or an error box.
const BUSY_JS = `(() => {
  const q = (s) => !!document.querySelector(s);
  const meta = ((document.getElementById("qmeta") || {}).textContent || "").trim();
  const run = document.getElementById("run");
  const busy = q("#out .fed-live:not(.fed-done)") || q("#out .file-meter:not(.fm-done):not(.in-memory)")
    || q(".panel.active .netspin") || q("#out .netspin")
    || (run && run.textContent.trim() === "Cancel") || meta.startsWith("\\u23f3");
  return busy || !(meta || q("#out .error-box"));
})()`;
const READ_JS = `(() => {
  const box = document.querySelector("#out .error-box");
  const pick = (el, sel) => ((el && el.querySelector(sel)) || {}).textContent || "";
  return {
    summary: ((document.getElementById("qmeta") || {}).textContent || "").trim(),
    error: box ? (pick(box, ".err-headline") + " " + pick(box, ".err-advice") + " " + pick(box, "pre, code, .tech")).trim().slice(0, 600) : "",
  };
})()`;

// What the result line's lead says was found. Zero of anything is empty,
// including a map, timeline or tile view that highlighted nothing (the
// geoadmin-tiles example that "answered" with 0 features hid that way).
const EMPTY_RE = /(^|[\s·])0 (row|result|triple|solution|feature|mapped feature|dated item|item|node|card|match)/i;
function classify(r) {
  if (["timeout", "open-failed", "tool-error", "tool-early", "skipped"].includes(r.status)) return r.status;
  if (r.error) return "error";
  const s = r.summary || "";
  if (/cancelled/i.test(s)) return "error";
  if (!s) return "no-summary";
  const lead = s.split(" | ")[0];
  if (EMPTY_RE.test(lead) || /\bno results\b|\bno solutions\b/i.test(lead)) return "empty";
  return "ok";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(page, name, args = {}) {
  return page.evaluate(async ([n, a]) => {
    try { return { ok: true, v: await window.retePlaygroundTools.call(n, a) }; }
    catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
  }, [name, args]);
}

let loadSeq = 0;
async function openPage(context, key, pageErrors) {
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 300)));
  // A fresh document per dataset: vary the query string, the fragment alone
  // does not reload.
  await page.goto(`${BASE}?webmcp-sweep=${encodeURIComponent(key)}-${++loadSeq}`, { waitUntil: "load", timeout: 120000 });
  await page.waitForFunction(() => window.retePlaygroundTools, undefined, { timeout: 120000 });
  await call(page, "set_settings", { persist_ranges: false, follow_agent: false });
  const o = await call(page, "open_dataset", { key });
  if (!o.ok) return { page, err: o.err };
  // Card starter queries arrive after the open: wait until the list settles.
  let total = -1, stable = 0;
  for (let i = 0; i < 24 && stable < 2; i++) {
    const ex = await call(page, "list_examples");
    if (!ex.ok) return { page, err: ex.err };
    stable = ex.v.total === total ? stable + 1 : 0;
    total = ex.v.total;
    if (stable < 2) await sleep(1500);
  }
  return { page, total };
}

async function sweepDataset(browser, ds, out) {
  const timeoutMs = TIMEOUT_OVERRIDE || (ds.remote ? 300000 : 30000);
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const pageErrors = [];
  let opened;
  try { opened = await openPage(context, ds.key, pageErrors); }
  catch (e) { opened = { err: String(e).slice(0, 300) }; }
  if (opened.err) {
    out.push({ dataset: ds.key, index: null, cls: "open-failed", note: opened.err });
    console.log(`${ds.key}: OPEN FAILED ${opened.err}`);
    await context.close().catch(() => {});
    return;
  }
  let { page } = opened;
  const total = opened.total;
  console.log(`${ds.key}: ${total} example(s), ${ds.curated.length} curated`);
  for (let i = 0; i < total; i++) {
    const cur = i < ds.curated.length ? ds.curated[i] : null;
    const rec = { dataset: ds.key, index: i, origin: cur ? "curated" : "card", label: cur ? cur.label : "", allowEmpty: !!(cur && cur.allowEmpty) };
    if (cur && cur.skipCapture && !RUN_SKIPPED) {
      Object.assign(rec, { status: "skipped", cls: "skipped", note: `skipCapture: ${String(cur.skipCapture).slice(0, 160)}` });
      out.push(rec);
      continue;
    }
    pageErrors.length = 0;
    const t0 = Date.now();
    let status;
    try {
      const sel = await Promise.race([
        call(page, "select_example", { index: i }),
        sleep(timeoutMs).then(() => ({ ok: false, err: "__timeout__" })),
      ]);
      if (!sel.ok && sel.err === "__timeout__") status = "timeout";
      else if (!sel.ok) { status = "tool-error"; rec.note = sel.err.slice(0, 300); }
      else {
        rec.label = sel.v.label || rec.label;
        rec.toolFinished = !!sel.v.finished;
        rec.toolSummary = String(sel.v.summary || "").trim();
        while (Date.now() - t0 < timeoutMs && await page.evaluate(BUSY_JS)) await sleep(1000);
        status = (await page.evaluate(BUSY_JS)) ? "timeout" : "finished";
      }
      Object.assign(rec, await page.evaluate(READ_JS));
      // The tool said the run was over but gave no result line, and the page
      // went on to draw one: an agent got an empty answer for a query that had
      // one (every federated example before #596).
      if (status === "finished" && rec.toolFinished && rec.summary && !rec.error
          && (!rec.toolSummary || rec.toolSummary.startsWith("⏳"))) {
        status = "tool-early";
        rec.note = `select_example returned finished with result line ${JSON.stringify(rec.toolSummary)}; the page then showed ${JSON.stringify(rec.summary.slice(0, 120))}`;
      }
    } catch (e) {
      status = /Timeout/i.test(String(e)) ? "timeout" : "tool-error";
      rec.note = String(e).slice(0, 300);
    }
    rec.status = status;
    rec.secs = Math.round((Date.now() - t0) / 100) / 10;
    if (pageErrors.length) rec.pageErrors = pageErrors.slice(0, 3);
    rec.cls = classify(rec);
    out.push(rec);
    console.log(`  ${ds.key}:${i} ${rec.cls.padEnd(10)} ${String(rec.secs).padStart(6)}s ${rec.origin.padEnd(7)} ${(rec.label || "").slice(0, 60)} | ${(rec.summary || rec.error || rec.note || "").slice(0, 110)}`);
    if (status !== "finished" && status !== "tool-early") {
      // A run still going, or a broken page, must not leak into the next one.
      await page.close().catch(() => {});
      try {
        const again = await openPage(context, ds.key, pageErrors);
        if (again.err) throw new Error(again.err);
        page = again.page;
      } catch (e) {
        for (let j = i + 1; j < total; j++) out.push({ dataset: ds.key, index: j, cls: "open-failed", note: `reopen after ${status}: ${String(e).slice(0, 200)}` });
        break;
      }
    }
  }
  await context.close().catch(() => {});
}

function failing(r) {
  if (["error", "timeout", "tool-error", "tool-early", "open-failed", "no-summary"].includes(r.cls)) return true;
  return r.cls === "empty" && r.origin === "curated" && !r.allowEmpty;
}

const started = Date.now();
const browser = await launchBrowser({ args: ["--disable-dev-shm-usage"] });
const records = [];
const queue = datasets.slice();
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
  while (queue.length) await sweepDataset(browser, queue.shift(), records);
}));
await browser.close();

const order = new Map(datasets.map((d, i) => [d.key, i]));
records.sort((a, b) => (order.get(a.dataset) - order.get(b.dataset)) || ((a.index ?? -1) - (b.index ?? -1)));
const counts = {};
for (const r of records) counts[r.cls] = (counts[r.cls] || 0) + 1;
const failures = records.filter(failing);
const emptyCard = records.filter((r) => r.cls === "empty" && !failing(r));
const slow = records.filter((r) => r.cls === "ok" && r.secs * 1000 >= SLOW_MS).sort((a, b) => b.secs - a.secs);

fs.mkdirSync(CACHE, { recursive: true });
fs.writeFileSync(`${REPORT}.json`, JSON.stringify({ browser: browserName, scope: SCOPE, base: BASE, counts, records }, null, 1));
const cell = (s) => String(s || "").replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 160);
const md = [
  `# WebMCP sweep: ${SCOPE} datasets in ${browserName}`,
  "",
  `${datasets.length} datasets, ${records.length} examples, ${Math.round((Date.now() - started) / 1000)} s. Page: ${BASE}`,
  "",
  ...Object.entries(counts).map(([k, n]) => `- ${k}: ${n}`),
  "",
  "## Failing",
  "",
  failures.length ? "| example | origin | result | time | what the page said |\n|---|---|---|---|---|" : "None.",
  ...failures.map((r) => `| ${r.dataset}:${r.index ?? "-"} ${cell(r.label)} | ${r.origin || ""} | ${r.cls} | ${r.secs ?? ""} s | ${cell(r.cls === "tool-early" ? r.note : (r.error || r.summary || r.note))} |`),
  "",
  "## Empty card starter queries (reported, not failed)",
  "",
  emptyCard.length ? emptyCard.map((r) => `- ${r.dataset}:${r.index} ${cell(r.label)}${r.allowEmpty ? " (allowEmpty)" : ""}`).join("\n") : "None.",
  "",
  `## Slow answers (${SLOW_MS / 1000} s or more)`,
  "",
  slow.length ? "| example | time | result line |\n|---|---|---|" : "None.",
  ...slow.map((r) => `| ${r.dataset}:${r.index} ${cell(r.label)} | ${r.secs} s | ${cell(r.summary)} |`),
  "",
];
fs.writeFileSync(`${REPORT}.md`, md.join("\n"));

const verdict = {
  verdict: failures.length ? "FAIL" : "PASS",
  browser: browserName,
  scope: SCOPE,
  datasets: datasets.length,
  examples: records.length,
  counts,
  slow: slow.length,
  failures: failures.slice(0, 20).map((r) => ({ id: `${r.dataset}:${r.index}`, cls: r.cls, label: r.label, said: (r.cls === "tool-early" ? r.note : (r.error || r.summary || r.note || "")).slice(0, 200) })),
  reportPath: `tests/gate/.cache/webmcp-sweep-${browserName}-${SCOPE}.md`,
};
console.log(JSON.stringify(verdict));
process.exit(failures.length ? 1 : 0);
