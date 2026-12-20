// Retelens in Firefox: the Firefox build (build.mjs --browser firefox) installed as a temporary add-on in stock Firefox,
// driven over WebDriver BiDi by Puppeteer (see harness.mjs). What it checks, as the Chrome suite checks it in Chromium:
//   - the add-on starts: manifest (event page, gecko settings), host permissions granted, the engine's wasm loads from its file;
//   - the viewer opens a .rete over HTTP Range and shows a table; a query from the console;
//   - a slow remote file (a 15 MB fixture, every Range read late): live bytes, Stop, the first rows streamed;
//   - a second open reads from the ranges saved in IndexedDB;
//   - the light worker answers Schema and another file's card while a query runs;
//   - the hidden engine frame of a host page (a content script, as on huggingface.co), also under a strict page policy;
//   - the redirect rule opens a .rete link in the viewer; a download no rule knows is caught by the downloads net;
//   - "Read this page's data".
// Hermetic: fixtures in memory, served from 127.0.0.1.
//   node clients/chrome/build.mjs --browser firefox && node --test clients/chrome/test/firefox/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { start, sleep, UUID, ID } from "./harness.mjs";

let h;
before(async () => { h = await start(); });
after(async () => { await h?.close(); });

const READ = /read [\d.,]+ (kB|MB|B) in \d+ requests?/;

// The starter SELECT streams a temporary table before its result is ready.
// As in the Chromium suite, wait for it to finish before driving the console.
const resultShown = (page) => h.until(page, () => !!document.querySelector("table td") && !document.querySelector("[data-rl=running]"), 120000, "the result");

test("the add-on starts: event page, gecko settings, host access, the engine's wasm file", async () => {
  const page = await h.openViewer({ src: `${h.base}/rich.rete`, name: "rich.rete", host: "url" });
  const m = await page.evaluate(() => chrome.runtime.getManifest());
  assert.equal(m.name, "Retelens");
  assert.deepEqual(m.background.scripts.map((s) => s.split("/").pop()), ["background.js"]); // Firefox reports it as an absolute moz-extension URL
  assert.ok(!m.background.service_worker, "no service worker");
  assert.equal(m.browser_specific_settings.gecko.id, ID);
  assert.deepEqual(m.browser_specific_settings.gecko.data_collection_permissions.required, ["none"]);
  const granted = await page.evaluate(() => chrome.permissions.getAll());
  assert.ok(granted.origins.includes("https://huggingface.co/*"), "the built-in hosts are granted: " + JSON.stringify(granted.origins));
  assert.ok(granted.origins.includes("http://127.0.0.1/*"));
  // the background page is the event page of background.scripts
  const bg = await page.evaluate(async () => { const w = await chrome.runtime.getBackgroundPage(); return !!w && typeof w.retelensReadPage === "function"; });
  assert.equal(bg, true, "the event page runs background.js");
  await h.visible(page, "table td", 90000, "the table");
  assert.match(await page.evaluate(() => document.body.innerText), /rete-graph \d+\.\d+\.\d+/, "the engine's version is in the status line");
  await page.close();
});

test("the viewer opens a .rete file over Range and shows a table; a query from the console", async () => {
  const page = await h.openViewer({ src: `${h.base}/rich.rete`, name: "rich.rete", host: "url" });
  await h.visible(page, "table td", 90000, "the table");
  const cells = await page.$$eval("table td", (tds) => tds.map((t) => t.innerText.trim()));
  assert.ok(cells.length > 0, "cells: " + JSON.stringify(cells));
  await h.runQuery(page, 'SELECT ?n WHERE { ?s <http://schema.org/name> ?n } ORDER BY ?n');
  await h.until(page, () => { const r = [...document.querySelectorAll("table tbody tr")].map((x) => x.innerText.trim()); return r.length === 2 && /Alpha/.test(r[0]) && /Beta/.test(r[1]); }, 30000, "Alpha and Beta");
  await h.shot(page, "ff-table");
  assert.deepEqual(h.errors, []);
  await page.close();
});

test("a slow remote file: the bytes read show while a query runs, Stop ends it, the next query does not wait", async () => {
  const page = await h.openViewer({ src: `${h.base}/big.rete`, name: "big.rete", host: "url", view: "table" });
  await resultShown(page);
  assert.equal(await page.evaluate(() => window.__retelens.session.meta.mode), "lazy", "read by Range, not whole");
  await h.runQuery(page, 'SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }');
  await h.visible(page, "[data-rl=running] [data-rl=progress]", 10000, "the running box");
  let live = "";
  const seen = [];
  for (let i = 0; i < 130 && !READ.test(live); i++) {
    live = (await h.text(page, "[data-rl=running] [data-rl=progress]").catch(() => "")) || "";
    if (live && seen[seen.length - 1] !== live) seen.push(live);
    if (!READ.test(live)) await sleep(150);
  }
  assert.match(live, READ, "the bytes read, live; the box said: " + JSON.stringify(seen.slice(-6)));
  assert.match((await h.text(page, "[data-rl=status-live]")) || "", /reading: [\d.,]+ (kB|MB|B) in \d+ request/, "the status line too");
  await h.shot(page, "ff-running");
  const t0 = Date.now();
  await h.click(page, "[data-rl=stop]");
  await h.visible(page, "[data-rl=stopped]", 3000, "the Stopped note");
  assert.ok(Date.now() - t0 < 3000, "Stop answered in " + (Date.now() - t0) + " ms");
  assert.match(await h.text(page, "[data-rl=stopped]"), /Stopped after [\d.]+ s, having read [\d.,]+ (kB|MB|B) in \d+ requests?\./);
  await h.shot(page, "ff-stopped");
  // the slow one again, then a quick one while it runs: the quick one answers without waiting for the first
  await h.click(page, "[data-rl=run-again]");
  await h.visible(page, "[data-rl=running]", 10000, "running again");
  await sleep(1200);
  const t1 = Date.now();
  await h.runQuery(page, "SELECT ?s WHERE { ?s <http://example.org/v> ?o } LIMIT 3");
  await h.until(page, () => document.querySelectorAll("table tbody tr").length === 3 && !document.querySelector("[data-rl=running]"), 30000, "the second query's rows");
  assert.ok(Date.now() - t1 < 15000, "the second query answered in " + (Date.now() - t1) + " ms");
  assert.equal(await h.count(page, "[data-rl=stopped], .border-red-200"), 0, "no error or stop box left");
  assert.deepEqual(h.errors, []);
  await page.close();
});

test("a slow query shows its first rows while it runs; after Stop they stay; the result replaces them", async () => {
  const page = await h.openViewer({ src: `${h.base}/big-stream.rete`, name: "big.rete", host: "url" });
  await resultShown(page);
  const scan = (w) => `SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "${w}")) }`;
  await h.runQuery(page, scan("ab"));
  await h.until(page, () => document.querySelectorAll('[data-rl="stream"] tbody tr').length >= 20 && !!document.querySelector("[data-rl=running]"), 30000, "streamed rows");
  assert.match(await h.text(page, "[data-rl=running] [data-rl=progress]"), /[\d,]+ rows? so far/);
  await h.shot(page, "ff-streaming");
  await h.click(page, "[data-rl=stop]");
  await h.visible(page, "[data-rl=stopped-rows] table td", 5000, "the rows kept after Stop");
  assert.match(await h.text(page, "[data-rl=stopped-rows]"), /The first [\d,]+ rows the query found before it was stopped/);
  assert.ok((await h.count(page, "[data-rl=stopped-rows] tbody tr")) >= 20);
  // watch from inside the page: on a loaded machine the scan can end between two polls from here
  await page.evaluate(() => {
    window.__early = null;
    const look = () => { const td = document.querySelector('[data-rl="stream"] tbody tr td'); if (td && !window.__early) window.__early = { first: td.textContent, running: !!document.querySelector("[data-rl=running]") }; };
    new MutationObserver(look).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await h.runQuery(page, scan("zz"));
  await h.until(page, () => !!window.__early, 20000, "streamed rows of the next scan");
  const early = await page.evaluate(() => window.__early);
  assert.ok(early.running, "the rows show while the query still runs");
  const firstEarly = early.first;
  await h.until(page, () => !document.querySelector("[data-rl=running]") && !!document.querySelector("table td"), 120000, "the result");
  assert.equal(await h.count(page, '[data-rl="stream"]'), 0, "the result replaced the streamed rows");
  assert.equal(await h.text(page, "table tbody tr td"), firstEarly, "the streamed rows were the result's first rows");
  assert.deepEqual(h.errors, []);
  await page.close();
});

test("a slow query runs: the Schema tab and a file's About answer on the light engine without stopping it", async () => {
  const page = await h.openViewer({ src: `${h.base}/big-light.rete`, name: "big.rete", host: "url" });
  await resultShown(page);
  const file = h.files.get("/big.rete"), delay = file.delay;
  file.delay = 1500; // a query of about 26 reads: well over 30 s
  try {
    assert.equal(await page.evaluate(() => !!window.__retelens.engine.light), false, "no light engine until it is needed");
    await h.runQuery(page, 'SELECT ?s ?o WHERE { ?s <http://example.org/v> ?o FILTER(CONTAINS(?o, "zzzzzz")) }');
    await h.visible(page, "[data-rl=running] [data-rl=progress]", 10000, "the running box");
    await sleep(600);
    const restarts = await page.evaluate(() => window.__retelens.engine.restarts);
    const t0 = Date.now();
    await h.click(page, 'button[data-tab="schema"]');
    await h.until(page, () => /Classes · click to list instances/i.test(document.body.innerText), 20000, "the Schema tab");
    assert.ok(Date.now() - t0 < 15000, "the Schema tab answered in " + (Date.now() - t0) + " ms");
    assert.equal(await h.count(page, "[data-rl=running]"), 1, "the query is still running");
    assert.equal(await page.evaluate(() => window.__retelens.engine.restarts), restarts, "the main worker was not restarted");
    assert.equal(await page.evaluate(() => !!window.__retelens.engine.light), true, "the light engine is open");
    const other = await page.evaluate(async (u) => { const r = await window.__retelens.engine.peekCard(u); return r.info && r.info.quads; }, `${h.base}/other.rete`);
    assert.equal(other, 3, "peekCard answered");
    const meta = await page.evaluate(async () => { const m = await window.__retelens.engine.meta(); return m.info && m.info.quads; });
    assert.equal(meta, 130130, "meta answered from the light engine");
    assert.equal(await page.evaluate(() => window.__retelens.engine.busy().op), "run", "the main worker is still on the query");
    await h.shot(page, "ff-light-schema");
    const t1 = Date.now();
    await h.click(page, "[data-rl=stop]");
    await h.visible(page, "[data-rl=stopped]", 3000, "the Stopped note");
    assert.ok(Date.now() - t1 < 3000, "Stop answered in " + (Date.now() - t1) + " ms");
    assert.equal(await page.evaluate(() => window.__retelens.engine.restarts), restarts + 1);
    assert.deepEqual(h.errors, []);
  } finally { file.delay = delay; }
  await page.close();
});

test("a remote file opened a second time reads from the saved ranges (IndexedDB in the worker)", async () => {
  const reads = (path) => h.requested.filter((p) => p === path).length;
  const visit = async (path) => {
    const before = reads(path), t0 = Date.now();
    const page = await h.openViewer({ src: h.base + path, name: path.slice(1), host: "url" });
    await resultShown(page);
    assert.equal(await page.evaluate(() => window.__retelens.session.meta.mode), "lazy");
    await h.until(page, () => /fetched/.test(document.body.innerText), 30000, "the status line");
    // the ranges are written to IndexedDB after the reply; closing the tab first would lose them (Firefox commits slower than Chrome)
    const stored = () => page.evaluate(async () => {
      const d = await new Promise((res, rej) => { const o = indexedDB.open("retelens-cache"); o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error); });
      const n = await new Promise((res) => { const r = d.transaction("meta").objectStore("meta").count(); r.onsuccess = () => res(r.result); });
      d.close();
      return n;
    });
    for (let last = -1, i = 0; i < 40; i++) { const n = await stored(); if (n > 0 && n === last) break; last = n; await sleep(1000); } // until the count stops growing
    const rows = await page.$$eval("table tbody tr", (r) => r.map((x) => x.innerText));
    const status = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").match(/fetched [^·]*/)[0]);
    await page.close();
    return { n: reads(path) - before, rows, status, ms: Date.now() - t0 };
  };
  const cold = await visit("/big-again.rete");
  const warm = await visit("/big-again.rete");
  assert.ok(cold.rows.length > 0, "the query has rows");
  assert.deepEqual(warm.rows, cold.rows, "same rows from the saved bytes");
  assert.ok(cold.n >= 4, "a cold open reads by Range: " + cold.n);
  assert.ok(warm.n <= 2, `a second open: ${warm.n} requests against ${cold.n} (${warm.ms} ms against ${cold.ms} ms)`);
  assert.match(warm.status, /reads from the saved copy/, "the status line says so: " + warm.status);
  assert.doesNotMatch(cold.status, /saved copy/);
});

// a content script, a hidden extension frame and its workers, on a web page
async function hostPage(path, params) {
  const page = await h.browser.newPage();
  await page.goto(`${h.base}${path}?` + new URLSearchParams(params));
  let probe = null;
  const end = Date.now() + 120000;
  while (Date.now() < end && !probe) { probe = await page.evaluate(() => document.documentElement.getAttribute("data-probe")).catch(() => null); if (!probe) await sleep(250); }
  await page.close();
  assert.ok(probe, "the content script answered");
  return JSON.parse(probe);
}

test("the engine frame of a host page: a content script, a hidden extension frame, its workers, Schema while a query runs", async () => {
  const file = h.files.get("/big.rete"), delay = file.delay;
  file.delay = 1500;
  try {
    const r = await hostPage("/hostpage.html", { big: `${h.base}/big-frame.rete`, other: `${h.base}/other.rete` });
    assert.equal(r.error, undefined, r.error);
    // the libraries of a host page find each other through window (a Firefox content script has a globalThis that is not window)
    assert.equal(r.globals.length, 16, "window.Retelens* of the libraries: " + JSON.stringify(r.globals));
    assert.equal(r.hints, "map", "RetelensHints reads a query");
    assert.equal(r.busy, "run", JSON.stringify(r));
    assert.equal(r.busyAfter, "run", "the query was not stopped: " + JSON.stringify(r));
    assert.equal(r.classes, 1);
    assert.equal(r.quads, 3);
    assert.ok(r.schemaMs < 15000 && r.peekMs < 15000, JSON.stringify(r));
    assert.equal(r.light, true);
    assert.equal(r.run, "cancelled");
    assert.equal(r.lightAfter, false);
  } finally { file.delay = delay; }
});

test("the engine frame under a strict page policy (frame-src, child-src, worker-src of GitHub's kind)", async () => {
  const r = await hostPage("/hostpage-csp.html", { mode: "open-only", small: `${h.base}/rich.rete` });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.frame, true);
  assert.ok(r.quads > 0, "the worker behind the frame opened the file: " + JSON.stringify(r));
});

test("a .rete link opens in the viewer (redirect rule), when the user has allowed every site", async () => {
  const page = await h.openViewer({}, { path: "viewer.html" });
  // what the popup's "every website" switch does
  await page.evaluate(() => chrome.storage.local.set({ allSites: true }));
  await sleep(800); // the event page re-registers the rules
  const rules = await page.evaluate(() => chrome.declarativeNetRequest.getDynamicRules().then((r) => r.length));
  assert.ok(rules >= 5, "dynamic redirect rules are registered: " + rules);
  await page.goto(`${h.base}/blank.html`);
  await page.evaluate((u) => { location.href = u; }, `${h.base}/plain.rete`);
  await h.until(page, () => location.protocol === "moz-extension:" && /viewer\.html/.test(location.pathname), 30000, "the redirect to the viewer");
  assert.match(await page.evaluate(() => location.search), /src=http/);
  await h.visible(page, "table td", 90000, "the table");
  await page.evaluate(() => chrome.storage.local.set({ allSites: false }));
  await page.close();
});

test("a download no rule catches opens in the viewer instead (the downloads net, Firefox has no onDeterminingFilename)", async () => {
  const ext = await h.openViewer({});
  const bg = await ext.evaluate(async () => { const w = await chrome.runtime.getBackgroundPage(); return typeof w.chrome.downloads.onDeterminingFilename; });
  assert.equal(bg, "undefined", "Firefox: no onDeterminingFilename");
  const page = await h.browser.newPage();
  await page.goto(`${h.base}/blank.html`);
  await page.evaluate((u) => { const a = document.createElement("a"); a.href = u; document.body.append(a); a.click(); }, `${h.base}/attach.rete`);
  // the viewer opens in a tab of its own (the active tab is a web page, not blank). Found through the extension, as in
  // the reader test (BiDi can be slow to list a tab the extension opened), then read at the same address.
  const opened = await ext.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      const r = (await chrome.tabs.query({})).find((x) => /viewer\.html\?.*attach\.rete/.test(x.url || ""));
      if (r) return r.url;
      await new Promise((ok) => setTimeout(ok, 150));
    }
    return null;
  });
  assert.ok(opened, "the downloads net opened the viewer in a tab");
  const viewer = await h.openViewer(Object.fromEntries(new URL(opened).searchParams));
  await h.visible(viewer, "table td", 90000, "the table");
  assert.match(await viewer.evaluate(() => location.search), /attach\.rete/);
});

test("the viewer's Download button (downloads.download), a host the user allowed (scripting.registerContentScripts)", async () => {
  const page = await h.openViewer({});
  const dl = await page.evaluate((u) => chrome.runtime.sendMessage({ retelens: "download", url: u }), `${h.base}/plain.rete`);
  assert.equal(dl && dl.ok, true, "downloads.download answered: " + JSON.stringify(dl));
  assert.ok(h.requested.some((p) => p === "/plain.rete"), "the file was requested");
  // the popup's per-site switch writes previewHosts; the event page registers the scanner on that host
  await page.evaluate(() => chrome.storage.local.set({ previewHosts: ["scan.example"] }));
  let reg = [];
  for (let i = 0; i < 40 && !reg.length; i++) { await sleep(250); reg = await page.evaluate(() => chrome.scripting.getRegisteredContentScripts()); }
  assert.equal(reg.length, 1, "the scanner is registered: " + JSON.stringify(reg));
  assert.deepEqual(reg[0].matches, ["https://scan.example/*"]);
  assert.deepEqual(reg[0].js, ["content/scanner.js", "content/scan-any.js"]);
  await page.evaluate(() => chrome.storage.local.set({ previewHosts: [] }));
  for (let i = 0; i < 40 && reg.length; i++) { await sleep(250); reg = await page.evaluate(() => chrome.scripting.getRegisteredContentScripts()); }
  assert.equal(reg.length, 0, "and unregistered when the host goes");
  await page.close();
});

test("Read this page's data: the reader shows the recipe, the graph answers", async () => {
  const page = await h.browser.newPage();
  await page.goto(`${h.base}/page.html`);
  const ext = await h.openViewer({});
  // (Firefox's tabs.query url filter is a match pattern, which has no port: find the tab by its url)
  // The reader tab is found through the extension: on a loaded runner BiDi can take over 30 s to list a tab the
  // extension opened (it stays about:blank to Puppeteer), while tabs.query has its address at once. The test then
  // reads that same address in a page it drives; the stored extraction is read, not consumed, so both tabs show it.
  const asked = await ext.evaluate(async (u) => {
    const w = await chrome.runtime.getBackgroundPage();
    const all = await chrome.tabs.query({});
    const t = all.find((x) => x.url === u);
    if (!t) return { found: false, urls: all.map((x) => x.url) };
    await w.retelensReadPage(t);
    for (let i = 0; i < 100; i++) {
      const tabs = await chrome.tabs.query({});
      const r = tabs.find((x) => /viewer\.html\?page=/.test(x.url || ""));
      if (r) return { found: true, reader: { url: r.url, next: r.index === t.index + 1, opener: r.openerTabId === t.id } };
      await new Promise((ok) => setTimeout(ok, 150));
    }
    return { found: true, reader: null, urls: (await chrome.tabs.query({})).map((x) => x.url) };
  }, `${h.base}/page.html`);
  assert.ok(asked.found, "the page's tab: " + JSON.stringify(asked));
  assert.ok(asked.reader, "Read this page's data opened a reader tab: " + JSON.stringify(asked));
  assert.ok(asked.reader.next && asked.reader.opener, "the reader opens next to the page: " + JSON.stringify(asked.reader));
  const viewer = await h.openViewer({ page: new URL(asked.reader.url).searchParams.get("page") });
  await h.until(viewer, () => /Tomato soup/.test(document.body.innerText) && !!document.querySelector(".rl-reader"), 60000, "the reader");
  const reader = await viewer.evaluate(() => document.querySelector(".rl-reader").innerText);
  assert.match(reader, /Ingredient\s*4 tomatoes, 1 onion, salt/, "ingredients, in the page's order");
  assert.match(reader, /Chop the onion[\s\S]*Simmer/, "steps, in order");
  await viewer.evaluate(() => document.querySelector('.rl-tab[data-tab="explore"]').click());
  await h.visible(viewer, "table td", 60000, "the graph's first query");
  const cells = await viewer.$$eval("table td", (t) => t.map((x) => x.innerText));
  assert.ok(cells.some((c) => /Recipe/.test(c)), "a Recipe row in " + JSON.stringify(cells.slice(0, 12)));
  await h.shot(viewer, "ff-reader");
});

test("no page error in any test", () => { assert.deepEqual(h.errors, []); });

void UUID;
