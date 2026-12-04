// Firefox test harness: stock Firefox driven over WebDriver BiDi by Puppeteer (puppeteer-core), with the Firefox build
// installed as a temporary add-on (browser.installExtension, Firefox 138+: what about:debugging "Load Temporary Add-on" does).
//
// Why Puppeteer and not Selenium + geckodriver: both can install a temporary add-on, but Puppeteer speaks the same kind
// of page API as the Playwright tests of the Chrome suite (evaluate, locators, events), so the tests read alike and the
// fixture server and the helpers carry over. geckodriver's classic protocol would do the same job with more glue.
//
// Two facts about Firefox that shape this file:
//   - BiDi cannot navigate to a moz-extension:// URL ("not allowed in this context"), so a test opens the viewer the way a
//     web page does: from a blank page on the fixture server, `location.href = moz-extension://<uuid>/viewer.html?...`
//     (the test copy of the manifest lists http://127.0.0.1/* in web_accessible_resources, as huggingface.co etc. are).
//   - script.evaluate in an extension page needs MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1 in Firefox's environment.
//
// Hermetic: every fixture is built in memory and served from 127.0.0.1; the copy of the build gets host access to
// http://127.0.0.1/* (Firefox grants a temporary add-on's host_permissions at install; a user would grant the same
// from about:addons) and a test-only content script for the "engine frame on a host page" test.
import { createServer } from "node:http";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import puppeteer from "puppeteer-core";
import { png, pmtiles } from "../fixtures.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const build = join(here, "..", "..", "build-firefox");
export const repo = join(here, "..", "..", "..", "..");
export const ID = "retelens@graphplaza.com";
export const UUID = "5d3c1b52-1f0e-4f52-9d0a-0a6c5d1e7f10"; // fixed through extensions.webextensions.uuids, so the tests know the extension's origin

export const files = new Map(); // path -> {body, type, delay, headers}
export const requested = [];    // paths the server was asked for

// Firefox: FIREFOX_BIN, else the newest puppeteer cache entry (npx @puppeteer/browsers install firefox@stable)
function firefoxPath() {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  const root = process.env.PUPPETEER_CACHE_DIR ? join(process.env.PUPPETEER_CACHE_DIR, "firefox") : join(process.env.HOME || ".", ".cache", "puppeteer", "firefox");
  const dirs = existsSync(root) ? readdirSync(root).filter((d) => /^(linux|mac|win)/.test(d)).sort() : [];
  if (!dirs.length) throw new Error("no Firefox: set FIREFOX_BIN, or npx @puppeteer/browsers install firefox@stable --path <dir> and set PUPPETEER_CACHE_DIR=<dir>");
  return join(root, dirs[dirs.length - 1], "firefox", "firefox");
}

function serve(req, res) {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Range", "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges", "Accept-Ranges": "bytes" };
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  requested.push(req.url.split("?")[0]);
  const f = files.get(req.url.split("?")[0]);
  if (!f) { res.writeHead(404, cors); return res.end(); }
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (!m) { res.writeHead(200, { ...cors, ...f.headers, "Content-Type": f.type, "Content-Length": f.body.length }); return res.end(f.body); }
  const a = +m[1], b = Math.min(m[2] ? +m[2] : f.body.length - 1, f.body.length - 1);
  if (a >= f.body.length) { res.writeHead(416, { ...cors, "Content-Range": `bytes */${f.body.length}` }); return res.end(); }
  const send = () => {
    res.writeHead(206, { ...cors, "Content-Type": f.type, "Content-Range": `bytes ${a}-${b}/${f.body.length}`, "Content-Length": b - a + 1 });
    res.end(f.body.subarray(a, b + 1));
  };
  // a slow host: every read after the first one waits (the first is the probe that opens the file)
  if (f.delay && a > 0) setTimeout(send, f.delay); else send();
}

const rnd = (n) => Array.from({ length: n }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 62)]).join("");
const BIN = "application/octet-stream";

async function fixtures(base) {
  const rete = await import(pathToFileURL(join(repo, "clients", "js", "dist", "index.js")).href);
  const ttl = `@prefix ex: <http://example.org/> . @prefix schema: <http://schema.org/> .
ex:a schema:name "Alpha" ; schema:image <${base}/img/a.png> ; ex:place "Testland" .
ex:b schema:name "Beta" ; schema:image <${base}/img/b.png> ; ex:place "Elsewhere" .`;
  files.set("/rich.rete", { body: Buffer.from(await rete.build(ttl, "ttl")), type: BIN });
  const otherNt = [
    '<http://example.org/x> <http://schema.org/name> "Other" .',
    '<http://example.org/y> <http://schema.org/name> "Another" .',
    "<http://example.org/x> <http://example.org/knows> <http://example.org/y> .",
  ].join("\n") + "\n";
  files.set("/other.rete", { body: Buffer.from(await rete.build(otherNt, "nt")), type: BIN });
  files.set("/test.pmtiles", { body: pmtiles(), type: BIN });
  files.set("/img/a.png", { body: png(64, 48, [42, 111, 176]), type: "image/png" });
  files.set("/img/b.png", { body: png(48, 64, [200, 100, 30]), type: "image/png" });
  // random literals do not compress: 130,000 of them make a file of about 15 MB, past the 8 MB the engine fetches whole at open
  const bigNt = Array.from({ length: 130000 }, (_, i) => `<http://example.org/n${i}> <http://example.org/v> "${rnd(64)}" .` + (i % 1000 === 0 ? `\n<http://example.org/n${i}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.org/Thing> .` : "")).join("\n") + "\n";
  const big = Buffer.from(await rete.build(bigNt, "nt"));
  if (big.length < 9 * 1048576) throw new Error("big.rete is too small to be read by Range: " + big.length);
  files.set("/big.rete", { body: big, type: BIN, delay: 250 });
  // the same file at other addresses: the saved ranges are per address, so a test that needs a cold file has its own
  for (const a of ["/big-stream.rete", "/big-light.rete", "/big-frame.rete", "/big-again.rete"]) files.set(a, files.get("/big.rete"));
  files.set("/page.html", { type: "text/html; charset=utf-8", body: Buffer.from(`<!doctype html><html lang="en"><head><title>Tomato soup | Example kitchen</title>
<script type="application/ld+json">{"@context":"http://schema.org","@type":["Recipe"],"@id":"#recipe","name":"Tomato soup","recipeIngredient":["4 tomatoes","1 onion","salt"],
 "recipeInstructions":[{"@type":"HowToStep","text":"Chop the onion and the tomatoes."},{"@type":"HowToStep","text":"Simmer."}],"author":[{"@type":"Person","name":"A. Cook"}]}</script>
</head><body><p>A long story about soup, then ads.</p></body></html>`) });
  const html = (title, extra = "") => ({ type: "text/html; charset=utf-8", body: Buffer.from(`<!doctype html><title>${title}</title><body><p>${title}</p>${extra}</body>`) });
  files.set("/blank.html", html("blank"));
  files.set("/hostpage.html", html("a host page"));
  // GitHub's page policy names the origins its frames may come from; a moz-extension:// frame is not among them
  files.set("/hostpage-csp.html", { ...html("a host page with a strict policy"), headers: { "Content-Security-Policy": "default-src 'none'; frame-src github.githubassets.com 'self'; child-src github.githubassets.com 'self'; worker-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'" } });
  // a download no redirect rule knows: the fallback must catch it
  files.set("/attach.rete", { body: files.get("/rich.rete").body, type: BIN, headers: { "Content-Disposition": 'attachment; filename="attach.rete"' } });
  files.set("/plain.rete", { body: files.get("/rich.rete").body, type: BIN });
  return rete;
}

export async function start() {
  const server = createServer(serve);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rete = await fixtures(base);
  if (!existsSync(join(build, "manifest.json"))) throw new Error("build first: node clients/chrome/build.mjs --browser firefox");

  // the test copy of the build: host access to the fixture server, the viewer reachable from its pages (a web page reaches
  // it through web_accessible_resources, as on huggingface.co), and a test-only content script
  const extDir = mkdtempSync(join(tmpdir(), "retelens-ff-ext-"));
  cpSync(build, extDir, { recursive: true });
  const man = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
  man.host_permissions.push("http://127.0.0.1/*");
  man.host_permissions.push("https://scan.example/*"); // a host the user allowed: its scanner is registered as a dynamic content script
  man.web_accessible_resources[0].matches.push("http://127.0.0.1/*");
  // every library a host adapter gets (the Hugging Face list without the adapter), then the probe: the same world, as in a real host page
  const libs = man.content_scripts[0].js.filter((f) => f.startsWith("lib/"));
  man.content_scripts.push({ matches: ["http://127.0.0.1/*"], js: [...libs, "host-probe.js"], run_at: "document_idle" });
  writeFileSync(join(extDir, "manifest.json"), JSON.stringify(man, null, 2));
  cpSync(join(here, "host-probe.js"), join(extDir, "host-probe.js"));

  const profile = mkdtempSync(join(tmpdir(), "retelens-ff-profile-"));
  const browser = await puppeteer.launch({
    browser: "firefox", executablePath: firefoxPath(), headless: process.env.FF_HEADFUL ? false : true, protocol: "webDriverBiDi",
    userDataDir: profile,
    defaultViewport: { width: 1280, height: 860 },
    extraPrefsFirefox: { "extensions.webextensions.uuids": JSON.stringify({ [ID]: UUID }) },
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  });
  const extId = await browser.installExtension(extDir);
  if (extId !== ID) throw new Error("installed as " + extId);

  const errors = [];
  const shots = process.env.RETELENS_SHOTS; // a folder: save screenshots there to look at
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: join(shots, name + ".png") }); };
  // waitForFunction ships a function, which is fine, but the page's own timers are not: poll with evaluate
  async function until(page, fn, ms = 60000, what = "the page", arg) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await page.evaluate(fn, arg).catch(() => false)) return; await sleep(150); }
    throw new Error("timed out waiting for " + what);
  }
  async function visible(page, selector, ms = 60000, what = selector) {
    await until(page, (s) => !!document.querySelector(s), ms, what, selector);
  }
  // open the viewer the way a web page reaches an extension page
  async function openViewer(params, { path = "viewer.html" } = {}) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(base + "/blank.html");
    await page.evaluate((u) => { location.href = u; }, `moz-extension://${UUID}/${path}?` + new URLSearchParams(params));
    await until(page, () => location.protocol === "moz-extension:" && document.readyState !== "loading", 30000, "the viewer to load");
    return page;
  }
  async function runQuery(page, q) {
    await page.click('button[data-tab="console"]');
    await page.$eval('textarea[aria-label="SPARQL query"]', (t, v) => { t.value = v; t.dispatchEvent(new Event("input", { bubbles: true })); }, q);
    await page.evaluate(() => { const b = [...document.querySelectorAll("button")].find((x) => /^Run\b/.test(x.textContent.trim())); b.click(); });
  }
  // a tab the extension opened (tabs.create): wait until the browser lists it, with what both sides saw if it never comes
  async function waitForPage(match, what, { ms = 30000, skip = new Set() } = {}) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // (Firefox 140 lists a tab the extension opened as about:blank until a navigation event: ask the page itself)
      for (const p of await browser.pages()) if (!skip.has(p) && match(p.url() === "about:blank" ? await p.evaluate(() => location.href).catch(() => "") : p.url())) return p;
      await sleep(300);
    }
    throw new Error(what + " did not show in the browser's pages: " + JSON.stringify((await browser.pages()).map((p) => p.url())));
  }
  const text = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); return e ? e.textContent : null; }, sel);
  const count = (page, sel) => page.evaluate((s) => document.querySelectorAll(s).length, sel);
  const click = (page, sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
  async function close() {
    await browser.close().catch(() => {});
    server.close();
    for (const d of [profile, extDir]) rmSync(d, { recursive: true, force: true });
  }
  return { waitForPage, base, browser, rete, errors, shot, until, visible, openViewer, runQuery, text, count, click, close, files, requested, extDir };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
