// The playground's Cypher tab on bundled graphs. Names and examples come from
// each dataset's own schema, the SPARQL box follows the editor, every example
// runs through the console's ordinary outputs, an error says why and leaves the
// page working, and a deep link and History bring a Cypher query back.
// No network. Usage: node check_cypher.mjs
import { launchBrowser } from "./_browser.mjs";

const PORT = process.env.PGPORT || "8090";
const BASE = `http://localhost:${PORT}/playground.html`;
// Bundled datasets with different vocabularies (scholar's own ontology,
// Linked Jazz's FOAF and rel:, nomisma, MiMoText's Wikibase, Monarch's biolink).
const DATASETS = ["scholar", "linked-jazz", "nomisma", "mimotext", "monarch"];
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

const main = async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));

  const ready = () => page.waitForFunction(() =>
    document.body.classList.contains("lang-cypher") &&
    document.querySelectorAll("#cypherExamples [data-cyex]").length > 0 &&
    (document.getElementById("cypherSparql").textContent || "").length > 0, null, { timeout: 90000 });
  const setCypher = (text) => page.evaluate((t) => window.PlaygroundEditor.setText("cq", t), text);
  const preview = async () => {
    await page.waitForTimeout(450);
    return page.evaluate(() => {
      const pre = document.getElementById("cypherSparql");
      return { text: pre.textContent || "", err: pre.classList.contains("cy-err") };
    });
  };
  // Press Run and wait for this run's result line.
  const run = async () => {
    await page.evaluate(() => { document.getElementById("qmeta").textContent = ""; document.getElementById("run").click(); });
    await page.waitForFunction(() => {
      const m = document.getElementById("qmeta").textContent || "";
      const out = document.getElementById("out").textContent || "";
      return (m && !/^⏳/.test(m)) || /error|not supported|no label|could mean/i.test(out);
    }, null, { timeout: 60000 }).catch(() => {});
    return page.evaluate(() => ({
      meta: document.getElementById("qmeta").textContent || "",
      out: (document.getElementById("out").textContent || "").slice(0, 300),
      rows: document.querySelectorAll("#out table tbody tr").length,
      graph: !!document.querySelector("#out svg"),
    }));
  };
  // The WebMCP read_page tool, as an agent calls it.
  const readPage = () => page.evaluate(() => window.retePlaygroundTools.call("read_page", {}));
  const count = (meta) =>Number((meta.match(/(\d+) (?:row|edge|node)/) || [])[1] || 0);
  // A new hash alone is a same-document navigation; load each view fresh.
  const open = async (hash) => {
    await page.goto("about:blank");
    await page.goto(`${BASE}#${hash}`, { waitUntil: "domcontentloaded" });
  };

  for (const ds of DATASETS) {
    await open(`dataset=${ds}&load=bundled&mode=cypher`);
    try { await ready(); } catch (_e) { check(false, `${ds}: the Cypher tab did not come up with examples`); continue; }
    const info = await page.evaluate(() => ({
      tab: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
      names: document.querySelectorAll("#cypherNames .cy-name").length,
      examples: [...document.querySelectorAll("#cypherExamples [data-cyex]")].map((b) => b.querySelector(".eqfam").textContent),
      sparqlEditorHidden: getComputedStyle(document.getElementById("q").closest(".ed-row")).display === "none",
      out: !document.getElementById("out").classList.contains("hidden"),
    }));
    check(info.tab === "cypher" && info.sparqlEditorHidden && info.out, `${ds}: Cypher tab active, SPARQL editor hidden, results shown: ${JSON.stringify(info)}`);
    check(info.names > 0, `${ds}: the schema's names are listed`);
    check(info.examples.length >= 3 && info.examples.includes("Label"), `${ds}: examples from the schema: ${info.examples.join(", ")}`);

    // Every offered example translates, and runs with rows (a two-step path
    // may honestly be empty, so it only has to run).
    for (let i = 0; i < info.examples.length; i++) {
      await page.evaluate((k) => document.querySelector(`#cypherExamples [data-cyex="${k}"]`).click(), i);
      const pv = await preview();
      check(!pv.err && /^SELECT /.test(pv.text), `${ds}: example ${info.examples[i]} translates: ${pv.text.slice(0, 120)}`);
      const r = await run();
      const n = Math.max(count(r.meta), r.rows);
      check(info.examples[i] === "Path" ? !!r.meta : n > 0, `${ds}: example ${info.examples[i]} returns rows (${r.meta || r.out})`);
    }

    // A name from the chips resolves and runs.
    const chip = await page.evaluate(() => {
      const b = document.querySelector("#cypherNames .cy-names-row .cy-name");
      return b ? b.dataset.cyname : "";
    });
    if (chip) {
      await setCypher(`MATCH (n:${chip}) RETURN n LIMIT 3`);
      const pv = await preview();
      check(!pv.err, `${ds}: the first label chip (${chip}) resolves: ${pv.text.slice(0, 160)}`);
    }
  }

  // ---- on scholar: errors, the bug that started this, and the round trips ----
  await open("dataset=scholar&load=bundled&mode=cypher");
  await ready();

  await setCypher("MATCH (n) RETURN n LIMIT 25");
  let pv = await preview();
  check(/^SELECT DISTINCT \?n WHERE \{ \?n \?\S+ \?\S+ \. \} LIMIT 25$/.test(pv.text), "MATCH (n) is anchored and DISTINCT: " + pv.text);
  let r = await run();
  check(r.rows === 25 && !/null/i.test(r.out.slice(0, 40)), `MATCH (n) RETURN n LIMIT 25 gives 25 nodes (${r.meta})`);

  await setCypher("MATCH (n:NoSuchLabelAtAll) RETURN n");
  pv = await preview();
  check(pv.err && /no label named `NoSuchLabelAtAll`/.test(pv.text), "an unknown label is explained under the editor: " + pv.text.slice(0, 160));
  r = await run();
  check(/no label named/.test(r.out), "Run shows the same explanation instead of a result: " + r.out.slice(0, 160));
  let rp = await readPage();
  check(rp.mode === "cypher" && rp.cypher === "MATCH (n:NoSuchLabelAtAll) RETURN n" && /no label named/.test(rp.error || "") && !rp.sparql,
    "read_page gives the Cypher query and why it does not translate: " + JSON.stringify(rp).slice(0, 240));

  await setCypher("MATCH (n) RETURN n ORDER BY n");
  pv = await preview();
  check(pv.err && /ORDER BY is not supported yet/.test(pv.text), "unsupported clauses are named: " + pv.text.slice(0, 160));

  await setCypher("MATCH (n) RETURN n LIMIT 3");
  await preview();
  await page.evaluate(() => document.getElementById("cypherOpenSparql").click());
  await page.waitForTimeout(400);
  const opened = await page.evaluate(() => ({
    mode: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
    q: document.getElementById("q").value,
    cypher: document.body.classList.contains("lang-cypher"),
    boxOpen: document.getElementById("cypherSparqlBox").open,
  }));
  check(opened.mode === "sparql" && !opened.cypher && /^SELECT DISTINCT \?n/.test(opened.q) && opened.boxOpen,
    "Open in SPARQL console moves the SPARQL over (and does not fold the box): " + JSON.stringify(opened));

  // Deep link: mode=cypher&cq=… reopens the query; the hash keeps it.
  const cq = "MATCH (n) RETURN n LIMIT 4";
  await open(`dataset=scholar&load=bundled&mode=cypher&cq=${encodeURIComponent(cq)}`);
  await ready();
  const restored = await page.evaluate(() => document.getElementById("cq").value);
  check(restored === cq, `a cq= link restores the Cypher query (got ${JSON.stringify(restored)})`);
  r = await run();
  check(r.rows === 4, `the restored query runs (${r.meta})`);
  // What an agent reads after a person ran it: the result line, the rows, the query and its SPARQL.
  rp = await readPage();
  check(rp.mode === "cypher" && /^4 row/.test(rp.summary) && rp.summary === r.meta && rp.cypher === cq &&
    /^SELECT DISTINCT \?n/.test(rp.sparql || "") && /LIMIT 4$/.test(rp.sparql || "") && !rp.error && rp.shown.length > 20,
    "read_page in the Cypher tab: " + JSON.stringify(rp).slice(0, 300));
  // An edit is read at once, before the box's own re-render.
  await page.evaluate(() => window.PlaygroundEditor.setText("cq", "MATCH (n) RETURN n LIMIT 2"));
  rp = await readPage();
  check(/LIMIT 2$/.test(rp.sparql || ""), "read_page translates the query as it is now: " + (rp.sparql || rp.error));
  await setCypher(cq);
  await preview();
  // URLSearchParams writes a space as "+".
  const hash = await page.evaluate(() => decodeURIComponent(location.hash.replace(/\+/g, " ")));
  check(/mode=cypher/.test(hash) && hash.includes("cq=" + cq), "the hash carries mode=cypher and the query: " + hash.slice(0, 200));

  // History: the run is kept as Cypher and reopens in the Cypher tab.
  await page.evaluate(() => document.querySelector('#modeTabs button[data-mode="sparql"]').click());
  await page.evaluate(() => document.getElementById("histBtn").click());
  await page.waitForTimeout(300);
  const hist = await page.evaluate(() => (document.querySelector('#histList [data-hist="0"]') || {}).textContent || "");
  check(/Cypher/.test(hist) && hist.includes(cq), "History lists the Cypher run as Cypher: " + hist.slice(0, 120));
  await page.evaluate(() => { const h = document.querySelector('#histList [data-hist="0"]'); if (h) h.click(); });
  await page.waitForTimeout(400);
  const back = await page.evaluate(() => ({
    mode: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
    cq: document.getElementById("cq").value,
  }));
  check(back.mode === "cypher" && back.cq === cq, "a Cypher History entry reopens in the Cypher tab: " + JSON.stringify(back));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", failures: fails }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => {
  console.log(JSON.stringify({ verdict: "FAIL", failures: fails.concat([String(e && e.stack || e).slice(0, 400)]) }, null, 2));
  process.exit(1);
});
