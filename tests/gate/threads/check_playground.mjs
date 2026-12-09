// The playground's engine choice, in a real browser: docs/playground.html opened on
//   * a cross-origin-isolated server  -> the threaded engine runs, Settings says so;
//   * a plain static server           -> the single-threaded engine runs, Settings says
//                                        WHY (not isolated), and nothing is broken;
//   * the isolated server, setting untouched -> single-threaded, "your setting" (the default);
// the first two have the setting turned to "Threads, if the page allows";
// (the "Single thread" setting is the default: threads are chosen, never assumed), and the same grouped query returns the same rows on all three.
//
//   node check_playground.mjs        (run.sh --playground)
// The file is the harness fixture served from the same server (#url= opens any .rete).
// Needs docs/playground.html built by scripts/build_wasm.sh with the threaded assets next to it.
import { launchBrowser } from "../checks/_browser.mjs";
import { expect } from "../checks/_expect.mjs";
import { runWithRetry } from "../checks/_util.mjs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = +(process.env.RETE_THREADS_PORT || 8390);
const t = expect("threads_playground");
const servers = [];
const serve = (args) => servers.push(spawn(process.execPath, [join(HERE, "server.mjs"), ...args], { stdio: ["ignore", "ignore", "inherit"] }));
// An aggregate that runs on the pool when there is one (a plain COUNT of 97 groups over this file does not).
const Q = `PREFIX x: <http://ex/> SELECT ?c (SUM(?v * 2 + 1) AS ?s) WHERE { ?e x:cat ?c ; x:val ?v } GROUP BY ?c ORDER BY ?c`;

// A grouped query joined to a SERVICE endpoint (server.mjs answers POST /sparql): the
// block is a sync XHR from the engine's worker, and the query must not fan out.
const svcQ = (port) => `PREFIX x: <http://ex/> SELECT ?lab (COUNT(?e) AS ?n) WHERE { ?e x:cat ?c . SERVICE <http://127.0.0.1:${port}/sparql> { ?c <http://ex/lab> ?lab } } GROUP BY ?lab ORDER BY ?lab`;

async function visit(browser, port, { on = false } = {}) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  const threadAssets = [];
  page.on("request", (r) => { if (/rete_wasm_threads/.test(r.url())) threadAssets.push(r.url().split("/").pop()); });
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  if (on) await page.addInitScript(() => { try { localStorage.setItem("threadsMode", "auto"); } catch (e) { /* none */ } });
  await page.goto(`http://127.0.0.1:${port}/docs/playground.html#url=${encodeURIComponent(`http://127.0.0.1:${port}/data/ev.rete`)}&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.PlaygroundEditor && document.getElementById("run") && window.__reteEngineInfo, { timeout: 90000 });
  await page.waitForTimeout(2000);
  await page.evaluate((q) => window.PlaygroundEditor.setText("q", q), Q);
  const out = await runWithRetry(page, { steps: 60 });
  const table = await page.evaluate(() => Array.from(document.querySelectorAll("#out table tbody tr")).map((r) => r.textContent.replace(/\s+/g, " ").trim()));
  // The grouped query's own read: did it run on the pool? (The page's limits are on, as shipped.)
  const sharded = await page.evaluate(() => { const r = window.__reteOpenFacts && window.__reteOpenFacts().lastRead; return r ? r.sharded : null; });
  // The same page, a second query: a SERVICE block (the engine's own XHR, off the pool).
  await page.evaluate((q) => window.PlaygroundEditor.setText("q", q), svcQ(port));
  const svcOut = await runWithRetry(page, { steps: 60 });
  const svcTable = await page.evaluate(() => Array.from(document.querySelectorAll("#out table tbody tr")).map((r) => r.textContent.replace(/\s+/g, " ").trim()));
  const limitsOn = await page.evaluate(() => { try { const v = JSON.parse(localStorage.getItem("rete.pg.limits") || "null"); return !v || v.on !== false; } catch (e) { return null; } });
  const info = await page.evaluate(() => window.__reteEngineInfo());
  const settings = await page.evaluate(() => (document.getElementById("threadsInfo") || {}).textContent || "");
  await ctx.close();
  return { out, info, sharded, limitsOn, table, settings, errors, svcOut, svcTable, threadAssets };
}

async function main() {
  serve([`--port=${PORT}`, "--coi"]);
  serve([`--port=${PORT + 1}`, "--plain"]);
  await new Promise((r) => setTimeout(r, 1200));
  const browser = await launchBrowser();
  const report = {};
  try {
    const iso = await visit(browser, PORT, { on: true });
    const plain = await visit(browser, PORT + 1, { on: true });
    const off = await visit(browser, PORT);
    report.isolated = { info: iso.info, settings: iso.settings.slice(0, 200) };
    report.plain = { info: plain.info, settings: plain.settings.slice(0, 200) };
    report.off = { info: off.info, settings: off.settings.slice(0, 200) };
    for (const [name, v] of [["isolated", iso], ["plain", plain], ["off", off]]) {
      t.ok(`${name}: the query returned rows`, v.out.rows > 0, JSON.stringify(v.out).slice(0, 160));
      t.ok(`${name}: the SERVICE query returned rows`, v.svcOut.rows > 0 && v.svcTable.length > 0, JSON.stringify(v.svcOut).slice(0, 160));
      t.deepEqual(`${name}: no page errors`, v.errors, []);
    }
    t.deepEqual("the isolated and the plain page agree on the SERVICE query", iso.svcTable, plain.svcTable);
    t.deepEqual("the setting and the plain page agree on the SERVICE query", off.svcTable, plain.svcTable);
    // Opt-in: only the page that asked, on an isolated host, fetches the threaded files.
    t.ok("isolated, setting on: the threaded files were fetched", iso.threadAssets.length > 0, JSON.stringify(iso.threadAssets));
    t.deepEqual("plain, setting on: the threaded files were never fetched", plain.threadAssets, []);
    t.deepEqual("isolated, setting untouched: the threaded files were never fetched", off.threadAssets, []);
    t.equal("isolated: the page is cross-origin isolated", iso.info.isolated, true);
    t.equal("isolated: the threaded engine is running", iso.info.running && iso.info.running.variant, "threads");
    t.ok("isolated: more than one thread", iso.info.running && iso.info.running.threads > 1);
    // The playground ships with limits on, and a visitor who turns threads on still gets the pool.
    t.equal("isolated: the page's limits are on (the default)", iso.limitsOn, true);
    t.ok("isolated: the grouped query ran on the pool under the page's limits", iso.sharded > 0, `sharded: ${iso.sharded}`);
    t.ok("plain: the grouped query did not run on a pool", !plain.sharded, `sharded: ${plain.sharded}`);
    t.ok("off: the grouped query did not run on a pool", !off.sharded, `sharded: ${off.sharded}`);
    t.ok("isolated: Settings says Threaded", /Threaded/.test(iso.settings), iso.settings.slice(0, 120));
    t.equal("plain: the page is not isolated", plain.info.isolated, false);
    t.ok("plain: a single-thread engine is running", plain.info.running && plain.info.running.variant !== "threads");
    t.ok("plain: Settings says why", /isolated/.test(plain.settings), plain.settings.slice(0, 160));
    t.ok("off: a single-thread engine is running", off.info.running && off.info.running.variant !== "threads");
    t.ok("off: Settings says single thread", /single thread/i.test(off.settings), off.settings.slice(0, 160));
    t.deepEqual("the isolated and the plain page agree, row for row", iso.table, plain.table);
    t.deepEqual("the setting and the plain page agree, row for row", off.table, plain.table);
  } catch (e) {
    t.threw("playground", e);
  } finally {
    await browser.close();
    servers.forEach((s) => s.kill());
  }
  t.finish(report, { indent: 1 });
}
main();
