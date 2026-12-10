// The playground's GQL tab on bundled graphs. Built the way the Cypher tab is:
// names and examples come from each dataset's own schema, the SPARQL box
// follows the editor, every example runs through the console's ordinary
// outputs, an error says why and leaves the page working, and a deep link and
// History bring a GQL query back. What GQL adds is checked too: a count, an
// ORDER BY and a quantified edge run, and a name means the same in the Cypher
// tab and here (one routine resolves both).
// No network. Usage: node check_gql.mjs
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
    document.body.classList.contains("lang-gql") &&
    document.querySelectorAll("#gqlExamples [data-gqex]").length > 0 &&
    (document.getElementById("gqlSparql").textContent || "").length > 0, null, { timeout: 90000 });
  const setGql = (text) => page.evaluate((t) => window.PlaygroundEditor.setText("gq", t), text);
  const preview = async () => {
    await page.waitForTimeout(450);
    return page.evaluate(() => {
      const pre = document.getElementById("gqlSparql");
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
  const count = (meta) => Number((meta.match(/(\d+) (?:row|edge|node)/) || [])[1] || 0);
  // A new hash alone is a same-document navigation; load each view fresh.
  const open = async (hash) => {
    await page.goto("about:blank");
    await page.goto(`${BASE}#${hash}`, { waitUntil: "domcontentloaded" });
  };

  for (const ds of DATASETS) {
    await open(`dataset=${ds}&load=bundled&mode=gql`);
    try { await ready(); } catch (_e) { check(false, `${ds}: the GQL tab did not come up with examples`); continue; }
    const info = await page.evaluate(() => ({
      tab: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
      names: document.querySelectorAll("#gqlNames .cy-name").length,
      examples: [...document.querySelectorAll("#gqlExamples [data-gqex]")].map((b) => b.querySelector(".eqfam").textContent),
      sparqlEditorHidden: getComputedStyle(document.getElementById("q").closest(".ed-row")).display === "none",
      cypherEditorHidden: getComputedStyle(document.getElementById("cq").closest(".ed-row")).display === "none",
      out: !document.getElementById("out").classList.contains("hidden"),
    }));
    check(info.tab === "gql" && info.sparqlEditorHidden && info.cypherEditorHidden && info.out, `${ds}: GQL tab active, the other editors hidden, results shown: ${JSON.stringify(info)}`);
    check(info.names > 0, `${ds}: the schema's names are listed`);
    check(info.examples.length >= 4 && info.examples.includes("Label") && info.examples.includes("Count"), `${ds}: examples from the schema: ${info.examples.join(", ")}`);

    // Every offered example translates, and runs with rows (a two-step path
    // may honestly be empty, so it only has to run).
    for (let i = 0; i < info.examples.length; i++) {
      await page.evaluate((k) => document.querySelector(`#gqlExamples [data-gqex="${k}"]`).click(), i);
      const pv = await preview();
      check(!pv.err && /^SELECT /.test(pv.text), `${ds}: example ${info.examples[i]} translates: ${pv.text.slice(0, 120)}`);
      const r = await run();
      const n = Math.max(count(r.meta), r.rows);
      check(info.examples[i] === "Path" ? !!r.meta : n > 0, `${ds}: example ${info.examples[i]} returns rows (${r.meta || r.out})`);
    }

    // A name from the chips resolves and runs, and means the same in the Cypher tab.
    const chip = await page.evaluate(() => {
      const b = document.querySelector("#gqlNames .cy-names-row .cy-name");
      return b ? b.dataset.cyname : "";
    });
    if (chip) {
      await setGql(`MATCH (n:${chip}) RETURN n LIMIT 3`);
      const pv = await preview();
      check(!pv.err, `${ds}: the first label chip (${chip}) resolves: ${pv.text.slice(0, 160)}`);
      const gqlIri = (pv.text.match(/<[^>]+>/g) || []).filter((t) => !/rdf-syntax-ns#type/.test(t))[0];
      await page.evaluate(() => document.querySelector('#modeTabs button[data-mode="cypher"]').click());
      await page.evaluate((t) => window.PlaygroundEditor.setText("cq", t), `MATCH (n:${chip}) RETURN n LIMIT 3`);
      await page.waitForTimeout(450);
      const cyText = await page.evaluate(() => document.getElementById("cypherSparql").textContent || "");
      const cyIri = (cyText.match(/<[^>]+>/g) || []).filter((t) => !/rdf-syntax-ns#type/.test(t))[0];
      check(gqlIri && gqlIri === cyIri, `${ds}: ${chip} is the same IRI in the Cypher tab and here: ${gqlIri} vs ${cyIri}`);
    }
  }

  // ---- on scholar: errors, GQL's own features, and the round trips ----
  await open("dataset=scholar&load=bundled&mode=gql");
  await ready();

  await setGql("MATCH (n) RETURN n LIMIT 25");
  let pv = await preview();
  check(/^SELECT/.test(pv.text) && /LIMIT 25$/.test(pv.text), "MATCH (n) translates with its LIMIT: " + pv.text);
  let r = await run();
  check(r.rows === 25 && !/null/i.test(r.out.slice(0, 40)), `MATCH (n) RETURN n LIMIT 25 gives 25 nodes (${r.meta})`);

  // What GQL has that the Cypher subset has not: a count, ORDER BY, a quantified edge.
  await setGql("MATCH (n) RETURN count(*) AS nodes");
  pv = await preview();
  check(!pv.err && /COUNT\(\*\) AS \?nodes/.test(pv.text), "count(*) translates: " + pv.text.slice(0, 160));
  r = await run();
  check(r.rows === 1, `count(*) gives one row (${r.meta})`);
  await setGql("MATCH (n) RETURN DISTINCT n ORDER BY n LIMIT 5");
  pv = await preview();
  check(!pv.err && /ORDER BY ASC\(\?n\)/.test(pv.text), "ORDER BY translates: " + pv.text.slice(0, 160));
  r = await run();
  check(r.rows === 5, `ORDER BY … LIMIT 5 gives 5 rows (${r.meta})`);

  await setGql("MATCH (n:NoSuchLabelAtAll) RETURN n");
  pv = await preview();
  check(pv.err && /no label named `NoSuchLabelAtAll`/.test(pv.text), "an unknown label is explained under the editor, in the Cypher tab's words: " + pv.text.slice(0, 160));
  r = await run();
  check(/no label named/.test(r.out), "Run shows the same explanation instead of a result: " + r.out.slice(0, 160));
  let rp = await readPage();
  check(rp.mode === "gql" && rp.gql === "MATCH (n:NoSuchLabelAtAll) RETURN n" && /no label named/.test(rp.error || "") && !rp.sparql,
    "read_page gives the GQL query and why it does not translate: " + JSON.stringify(rp).slice(0, 240));

  for (const [q, said] of [
    ["MATCH (n) WITH n RETURN n", /WITH is not supported/],
    ["MATCH p = (a)-[:x]->(b) RETURN p", /path variables/],
    ["INSERT (:Thing)", /read-only/],
    ["MATCH (n) RETURN n.", /GQL syntax error at offset/],
  ]) {
    await setGql(q);
    pv = await preview();
    check(pv.err && said.test(pv.text), `${q} is refused by name: ` + pv.text.slice(0, 160));
  }
  r = await run();
  check(/GQL syntax error/.test(r.out) && !/Something went wrong|wasm|panick/i.test(r.out), "a syntax error runs to a plain message: " + r.out.slice(0, 160));

  await setGql("MATCH (n) RETURN n LIMIT 3");
  await preview();
  await page.evaluate(() => document.getElementById("gqlOpenSparql").click());
  await page.waitForTimeout(400);
  const opened = await page.evaluate(() => ({
    mode: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
    q: document.getElementById("q").value,
    gql: document.body.classList.contains("lang-gql"),
    boxOpen: document.getElementById("gqlSparqlBox").open,
  }));
  check(opened.mode === "sparql" && !opened.gql && /^SELECT \?n WHERE/.test(opened.q) && opened.boxOpen,
    "Open in SPARQL console moves the SPARQL over (and does not fold the box): " + JSON.stringify(opened));

  // Deep link: mode=gql&gq=… reopens the query; the hash keeps it.
  const gq = "MATCH (n) RETURN n LIMIT 4";
  await open(`dataset=scholar&load=bundled&mode=gql&gq=${encodeURIComponent(gq)}`);
  await ready();
  const restored = await page.evaluate(() => document.getElementById("gq").value);
  check(restored === gq, `a gq= link restores the GQL query (got ${JSON.stringify(restored)})`);
  r = await run();
  check(r.rows === 4, `the restored query runs (${r.meta})`);
  // What an agent reads after a person ran it: the result line, the rows, the query and its SPARQL.
  rp = await readPage();
  check(rp.mode === "gql" && /^4 row/.test(rp.summary) && rp.summary === r.meta && rp.gql === gq &&
    /^SELECT \?n WHERE/.test(rp.sparql || "") && /LIMIT 4$/.test(rp.sparql || "") && !rp.error && rp.shown.length > 20,
    "read_page in the GQL tab: " + JSON.stringify(rp).slice(0, 300));
  // An edit is read at once, before the box's own re-render.
  await page.evaluate(() => window.PlaygroundEditor.setText("gq", "MATCH (n) RETURN n LIMIT 2"));
  rp = await readPage();
  check(/LIMIT 2$/.test(rp.sparql || ""), "read_page translates the query as it is now: " + (rp.sparql || rp.error));
  await setGql(gq);
  await preview();
  // URLSearchParams writes a space as "+".
  const hash = await page.evaluate(() => decodeURIComponent(location.hash.replace(/\+/g, " ")));
  check(/mode=gql/.test(hash) && hash.includes("gq=" + gq), "the hash carries mode=gql and the query: " + hash.slice(0, 200));

  // History: the run is kept as GQL and reopens in the GQL tab.
  await page.evaluate(() => document.querySelector('#modeTabs button[data-mode="sparql"]').click());
  await page.evaluate(() => document.getElementById("histBtn").click());
  await page.waitForTimeout(300);
  const hist = await page.evaluate(() => (document.querySelector('#histList [data-hist="0"]') || {}).textContent || "");
  check(/GQL/.test(hist) && hist.includes(gq), "History lists the GQL run as GQL: " + hist.slice(0, 120));
  await page.evaluate(() => { const h = document.querySelector('#histList [data-hist="0"]'); if (h) h.click(); });
  await page.waitForTimeout(400);
  const back = await page.evaluate(() => ({
    mode: (document.querySelector("#modeTabs button.active") || {}).dataset?.mode,
    gq: document.getElementById("gq").value,
  }));
  check(back.mode === "gql" && back.gq === gq, "a GQL History entry reopens in the GQL tab: " + JSON.stringify(back));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  console.log(JSON.stringify({ verdict: fails.length ? "FAIL" : "PASS", failures: fails }, null, 2));
  await browser.close();
  process.exit(fails.length ? 1 : 0);
};
main().catch((e) => {
  console.log(JSON.stringify({ verdict: "FAIL", failures: fails.concat([String(e && e.stack || e).slice(0, 400)]) }, null, 2));
  process.exit(1);
});
