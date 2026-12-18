// The SQL tab: the open graph as tables (one per class, one column per
// predicate), DuckDB-Wasm running the SQL, the rete_* functions of the DuckDB
// extension, and the sql_query agent tool. The graph is the extension's own
// test graph (clients/duckdb/test/data/library.nt), built in the page, and the
// answers are the ones clients/duckdb/test/sql/rete.test expects of the
// extension. Needs the network: DuckDB-Wasm loads from jsDelivr.
// Usage: node check_sql_mode.mjs
import { launchBrowser } from "./_browser.mjs";

const PORT = process.env.PGPORT || "8090";
const fails = [];
const check = (ok, what) => { if (!ok) fails.push(what); };

const EX = "http://example.org/", XSD = "http://www.w3.org/2001/XMLSchema#", TYPE = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const lit = (v, dt) => `"${v}"^^<${XSD}${dt}>`;
const LIBRARY = [
  ["p/ada", TYPE, `<${EX}Person>`], ["p/ada", "name", `"Ada Lovelace"`], ["p/ada", "born", lit("1815-12-10", "date")], ["p/ada", "email", `"ada@example.org"`],
  ["p/alan", TYPE, `<${EX}Person>`], ["p/alan", "name", `"Alan Turing"`], ["p/alan", "born", lit("1912-06-23", "date")],
  ["p/grace", TYPE, `<${EX}Person>`], ["p/grace", "name", `"Grace Hopper"`], ["p/grace", "born", lit("1906-12-09", "date")],
  ["b/notes", TYPE, `<${EX}Book>`], ["b/notes", "title", `"Notes"@en`], ["b/notes", "year", lit("1843", "integer")],
  ["b/notes", "price", lit("12.5", "double")], ["b/notes", "inPrint", lit("true", "boolean")], ["b/notes", "author", `<${EX}p/ada>`],
  ["b/computable", TYPE, `<${EX}Book>`], ["b/computable", "title", `"On Computable Numbers"@en`], ["b/computable", "year", lit("1936", "integer")],
  ["b/computable", "price", lit("30", "double")], ["b/computable", "inPrint", lit("false", "boolean")], ["b/computable", "author", `<${EX}p/alan>`],
  ["b/compilers", TYPE, `<${EX}Book>`], ["b/compilers", "title", `"Compilers"@en`], ["b/compilers", "year", lit("1952", "integer")],
  ["b/compilers", "price", lit("7.25", "double")], ["b/compilers", "inPrint", lit("true", "boolean")],
  ["b/compilers", "author", `<${EX}p/grace>`], ["b/compilers", "author", `<${EX}p/alan>`],
].map(([s, p, o]) => `<${EX}${s}> ${p.startsWith("<") ? p : `<${EX}${p}>`} ${o} .`).join("\n") + "\n";

const main = async () => {
  const browser = await launchBrowser();
  const page = await (await browser.newContext()).newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e).slice(0, 200)));
  await page.goto(`http://localhost:${PORT}/playground.html#dataset=scholar&load=bundled&mode=sparql`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.retePlaygroundTools && window.reteWebMCP, null, { timeout: 60000 });
  const call = (name, args) => page.evaluate(
    ([n, a]) => window.retePlaygroundTools.call(n, a).then((v) => ({ v }), (e) => ({ err: String(e.message || e) })),
    [name, args || {}]);
  const sql = async (q, extra) => (await call("sql_query", { sql: q, limit: 500, ...(extra || {}) }));
  const rows = (r) => (r.v ? r.v.rows.map((x) => x.map((c) => (c == null ? "NULL" : String(c))).join("|")) : ["ERR " + r.err]);
  const same = (r, want, what) => {
    const got = rows(r);
    check(JSON.stringify(got) === JSON.stringify(want), `${what}: got ${JSON.stringify(got).slice(0, 300)}`);
  };

  // The tab, its sidebar and its examples on a bundled graph; nothing loads
  // DuckDB until a query runs.
  await call("set_settings", { follow_agent: false });
  let r = await call("open_tab", { tab: "sql" });
  check(r.v && r.v.mode === "sql", "open_tab sql");
  await page.waitForFunction(() => document.querySelectorAll("#sqlTables .sql-table").length > 0, null, { timeout: 30000 });
  const side = await page.evaluate(() => ({
    tables: [...document.querySelectorAll("#sqlTables .sql-tname")].map((e) => e.textContent),
    visible: !document.querySelector('.library-panel section[data-modes="sql"]').classList.contains("hidden"),
    chips: [...document.querySelectorAll("#sqlModeExamples .ex-quick-chip")].map((e) => e.textContent),
    editor: document.getElementById("sqlQ").value,
  }));
  check(side.visible && side.tables.length > 1, "the Tables section lists the classes: " + JSON.stringify(side).slice(0, 200));
  check(side.chips.length >= 3 && /rete_tables\(\)/.test(side.editor), "examples and a first query: " + JSON.stringify(side.chips));

  // A click on a table queries it in the page.
  await page.click("#sqlTables .sql-table");
  await page.waitForFunction(() => (/row/.test(document.getElementById("sqlModeMeta").textContent) && !document.getElementById("sqlModeRun").classList.contains("running")) ||
    document.querySelector("#sqlModeOut .error-box"), null, { timeout: 120000 });
  const shown = await page.evaluate(() => ({
    meta: document.getElementById("sqlModeMeta").textContent,
    head: [...document.querySelectorAll("#sqlModeOut thead th")].map((e) => e.textContent),
    rows: document.querySelectorAll("#sqlModeOut tbody tr").length,
    err: (document.querySelector("#sqlModeOut .error-box") || {}).textContent || "",
    q: document.getElementById("sqlQ").value,
    read: (document.querySelector("#sqlModeOut .sql-read") || {}).textContent || "",
  }));
  check(!shown.err && shown.head[0] === "_id" && shown.rows > 0 && /LIMIT 10/.test(shown.q) && /Read from the graph/.test(shown.read),
    "a table click runs SELECT * … LIMIT 10: " + JSON.stringify(shown).slice(0, 300));

  // The sidebar now shows the table's column types.
  check(await page.evaluate(() => [...document.querySelectorAll("#sqlTables .sql-col i")].length > 0), "a table read shows its column types");

  // Every example chip runs.
  for (let i = 0; i < side.chips.length; i++) {
    await page.click(`#sqlModeExamples .ex-quick-chip[data-i="${i}"]`);
    await page.waitForFunction(() => !document.getElementById("sqlModeRun").classList.contains("running") && !document.querySelector("#sqlModeOut .file-meter:not(.fm-done)"), null, { timeout: 120000 });
    const ex = await page.evaluate(() => ({ err: (document.querySelector("#sqlModeOut .error-box") || {}).textContent || "", meta: document.getElementById("sqlModeMeta").textContent }));
    check(!ex.err && /row/.test(ex.meta), `example ${side.chips[i]} runs: ${ex.err.slice(0, 200)}`);
  }

  // The extension's test graph, built in the page.
  r = await call("build_rete", { data: LIBRARY, format: "nt", title: "SQL library" });
  check(r.v && r.v.triples === 29, "build_rete library: " + JSON.stringify(r).slice(0, 200));

  r = await sql("SELECT table_name, class, row_count, column_count FROM rete_tables() ORDER BY table_name");
  same(r, [`book|${EX}Book|3|5`, `person|${EX}Person|3|3`], "rete_tables");
  r = await sql("SELECT table_name, column_name, value_count, nullable, multi_valued, links_to FROM rete_columns() WHERE column_name <> '_id' ORDER BY table_name, column_name");
  same(r, [
    `book|author|4|false|true|${EX}Person`, "book|inprint|3|false|false|NULL", "book|price|3|false|false|NULL",
    "book|title|3|false|false|NULL", "book|year|3|false|false|NULL",
    "person|born|3|false|false|NULL", "person|email|1|true|false|NULL", "person|name|3|false|false|NULL",
  ], "rete_columns");
  r = await sql("SELECT column_name, column_type FROM (DESCRIBE SELECT * FROM book) ORDER BY column_name");
  same(r, ["_id|VARCHAR", "author|VARCHAR[]", "inprint|BOOLEAN", "price|DOUBLE", "title|VARCHAR", "year|BIGINT"], "book's column types");
  check(r.v && r.v.tables.length === 1 && r.v.tables[0].table === "book" && r.v.tables[0].complete === true, "the result says which tables were read");
  r = await sql("SELECT title, year, (price * 100)::BIGINT, inprint::VARCHAR FROM rete_table('book') ORDER BY year");
  same(r, ["Notes|1843|1250|true", "On Computable Numbers|1936|3000|false", "Compilers|1952|725|true"], "typed values");
  r = await sql("SELECT name, born::VARCHAR FROM person WHERE email IS NULL ORDER BY born");
  same(r, ["Grace Hopper|1906-12-09", "Alan Turing|1912-06-23"], "dates and a sparse column");
  r = await sql("SELECT _id, len(author) FROM book ORDER BY _id");
  same(r, [`${EX}b/compilers|2`, `${EX}b/computable|1`, `${EX}b/notes|1`], "a LIST column");
  r = await sql(`SELECT p.name, count(*)
FROM rete_table('https://example.org/any.rete', 'book') b, unnest(b.author) AS t(a)
JOIN rete_table('https://example.org/any.rete', 'person') p ON p._id = t.a
GROUP BY 1 ORDER BY 1`);
  same(r, ["Ada Lovelace|1", "Alan Turing|2", "Grace Hopper|1"], "a join across a LIST, written for the extension");
  r = await sql("SELECT count(*) FROM rete_table('http://example.org/Book')");
  same(r, ["3"], "a class IRI as the table name");
  r = await sql("SELECT * FROM rete_table('nosuch')");
  check(r.err && /no table nosuch/.test(r.err), "an unknown table: " + r.err);
  r = await sql("SELECT * FROM rete_sparql('SELECT ?n WHERE { ?p <http://example.org/name> ?n } ORDER BY ?n')");
  same(r, ["Ada Lovelace", "Alan Turing", "Grace Hopper"], "rete_sparql SELECT");
  r = await sql("SELECT ask::VARCHAR FROM rete_sparql('ASK { ?b <http://example.org/author> <http://example.org/p/ada> }')");
  same(r, ["true"], "rete_sparql ASK");
  r = await sql("SELECT count(*) FROM rete_sparql('CONSTRUCT { ?b <http://example.org/by> ?a } WHERE { ?b <http://example.org/author> ?a }')");
  same(r, ["4"], "rete_sparql CONSTRUCT");
  r = await sql("SELECT * FROM rete_sparql('SELECT nonsense')");
  check(!!r.err, "a SPARQL error comes back");
  r = await sql("SELECT o, o_datatype, o_lang FROM rete_triples(s := 'http://example.org/b/notes') ORDER BY o");
  same(r, [
    `12.5|${XSD}double|NULL`, `1843|${XSD}integer|NULL`, "Notes|http://www.w3.org/1999/02/22-rdf-syntax-ns#langString|en",
    `${EX}Book|NULL|NULL`, `${EX}p/ada|NULL|NULL`, `true|${XSD}boolean|NULL`,
  ], "rete_triples");
  r = await sql("CREATE TABLE cheap AS SELECT title FROM book WHERE price < 20; SELECT count(*) FROM cheap");
  same(r, ["2"], "several statements, the last one's rows");
  r = await sql("SELECT count(*) FROM book; -- a comment after the last statement");
  same(r, ["3"], "a trailing comment");
  r = await sql("SELECT 'it''s', $$a 'quoted' text$$");
  same(r, ["it's|a 'quoted' text"], "strings with quotes");
  r = await sql("SELECT nonsense FROM nowhere");
  check(!!r.err, "a DuckDB error comes back");

  // The agent tool with the page following: the query and its rows in the tab.
  await call("set_settings", { follow_agent: true });
  await call("open_tab", { tab: "schema" });
  r = await sql("SELECT title FROM book ORDER BY title", { limit: 2 });
  check(r.v && r.v.shownInPage && r.v.returned === 2 && r.v.total === 3 && r.v.truncated, "sql_query while following: " + JSON.stringify(r).slice(0, 200));
  const followed = await page.evaluate(() => ({
    mode: document.querySelector(".panel.active").dataset.panel,
    q: document.getElementById("sqlQ").value,
    rows: document.querySelectorAll("#sqlModeOut tbody tr").length,
  }));
  check(followed.mode === "sql" && /ORDER BY title/.test(followed.q) && followed.rows === 3, "the page shows the agent's SQL: " + JSON.stringify(followed));
  r = await call("read_page");
  check(r.v && r.v.mode === "sql" && /3 rows/.test(r.v.summary) && /Compilers/.test(r.v.shown), "read_page reads the SQL result: " + JSON.stringify(r).slice(0, 200));
  r = await call("run_tab");
  check(r.v && r.v.finished && /Compilers/.test(r.v.shown) && /3 rows/.test(await page.evaluate(() => document.getElementById("sqlModeMeta").textContent)),
    "run_tab in SQL: " + JSON.stringify(r).slice(0, 200));

  // A long result streams: the first rows are drawn, the rest as the table
  // scrolls; past 100,000 rows the page keeps the first ones and counts.
  r = await sql("SELECT range AS n FROM range(250000)", { limit: 5 });
  check(r.v && r.v.returned === 5 && r.v.total === 250000 && r.v.truncated && r.v.rows[4][0] === "4", "a long result: " + JSON.stringify(r).slice(0, 200));
  const view = () => page.evaluate(() => ({
    rows: document.querySelectorAll("#sqlModeOut tbody tr").length,
    last: (document.querySelector("#sqlModeOut tbody tr:last-child td") || {}).textContent,
    more: (document.querySelector("#sqlModeOut .sql-more:not(.hidden)") || {}).textContent || "",
    note: (document.querySelector("#sqlModeOut .sql-note") || {}).textContent || "",
    meta: document.getElementById("sqlModeMeta").textContent,
  }));
  let v = await view();
  // Rows are drawn 200 at a time, and the next 200 as the table's end comes into
  // view, which in a short box can happen before this first look: a whole
  // number of pages, counted down from the 100,000 kept.
  const drawn = v.rows;
  const notDrawn = (100000 - drawn).toLocaleString("en-US");
  check(drawn >= 200 && drawn % 200 === 0 && v.last === String(drawn - 1) && v.more === `Show 200 more (${notDrawn} not drawn)` && /first 100,000 of 250,000 rows/.test(v.note) && /^250,000 rows/.test(v.meta),
    "the first rows are drawn, 200 at a time: " + JSON.stringify(v));
  await page.evaluate(() => { const box = document.querySelector("#sqlModeOut .sql-result"); if (box) box.scrollTop = box.scrollHeight; });
  await page.waitForFunction((n) => document.querySelectorAll("#sqlModeOut tbody tr").length > n, drawn, { timeout: 10000 }).catch(() => {});
  v = await view();
  check(v.rows > drawn && v.rows % 200 === 0, "scrolling to the end draws more: " + JSON.stringify(v));
  const before = v.rows;
  if (v.more) await page.click("#sqlModeOut .sql-more");
  v = await view();
  check(v.rows === before + 200 && v.last === String(before + 199), "Show more draws the next 200: " + JSON.stringify(v));

  // Stop: a query DuckDB is still working on is cancelled, and the next runs.
  await page.evaluate(() => {
    window.__slow = window.retePlaygroundTools.call("sql_query", { sql: "SELECT sum(a.range * b.range) FROM range(300000) a, range(300000) b" })
      .then((v) => ({ v }), (e) => ({ err: String(e.message || e) }));
  });
  await page.waitForFunction(() => document.getElementById("sqlModeRun").textContent === "Stop", null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  const t0 = Date.now();
  await page.click("#sqlModeRun");
  r = await page.evaluate(() => Promise.race([window.__slow, new Promise((ok) => setTimeout(() => ok({ err: "still running 30 s after Stop" }), 30000))]));
  const stopMeta = await page.evaluate(() => ({ meta: document.getElementById("sqlModeMeta").textContent, run: document.getElementById("sqlModeRun").textContent }));
  check(r.v && r.v.stopped && /stopped/.test(stopMeta.meta) && stopMeta.run === "Run SQL", `Stop ends the run (${Date.now() - t0} ms): ` + JSON.stringify([r, stopMeta]).slice(0, 300));
  r = await sql("SELECT 42 AS n");
  same(r, ["42"], "a query after a Stop");

  // Another graph drops the tables of the last one.
  r = await call("open_dataset", { key: "linked-jazz" });
  await call("open_tab", { tab: "sql" });
  r = await sql("SELECT count(*) FROM book");
  check(!!r.err, "the library's tables are gone with the library");
  r = await sql("SELECT count(*) AS n FROM rete_tables()");
  check(r.v && Number(r.v.rows[0][0]) > 0, "linked-jazz has tables: " + JSON.stringify(r).slice(0, 200));

  // A remote file (the extension's hello_world graph): the catalog from the
  // file, a table read over HTTP range up to the row cap, and what it cost.
  r = await call("open_dataset", { url: "https://data.graphplaza.com/linked-jazz/linked-jazz-2026-06-13.rete" });
  check(r.v && r.v.source === "remote", "open the remote file: " + JSON.stringify(r).slice(0, 200));
  r = await sql("SELECT table_name, catalog_source FROM rete_tables() WHERE table_name = 'person'");
  check(r.v && r.v.rows.length === 1, "the remote catalog lists person: " + JSON.stringify(r).slice(0, 200));
  // A plain SELECT … FROM one table LIMIT n reads n rows of it, not the cap.
  // While it reads, a strip of the file under the live line shows the parts fetched.
  await page.evaluate(() => {
    window.__sqlStrip = { shown: false, painted: false };
    const look = () => {
      const w = document.querySelector("#sqlModeOut .file-meter");
      if (!w) return;
      window.__sqlStrip.shown = true;
      const end = w.querySelector(".fm-cap-r");
      if (end && /\d/.test(end.textContent)) window.__sqlStrip.painted = true;
      const t = (w.querySelector(".fm-text") || {}).textContent || "";
      if (/^Read .* of a .* file \(/.test(t)) window.__sqlStrip.text = t;
    };
    window.__sqlStripObs = new MutationObserver(look);
    window.__sqlStripObs.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  r = await sql("SELECT _id FROM person LIMIT 3", { rows_per_table: 100 });
  const sqlStrip = await page.evaluate(() => { window.__sqlStripObs.disconnect(); return window.__sqlStrip; });
  check(sqlStrip.shown && sqlStrip.painted && !!sqlStrip.text, "a remote table read shows the file meter: " + JSON.stringify(sqlStrip));
  check(r.v && r.v.rows.length === 3 && r.v.requests > 0 && r.v.bytesRead > 0 && r.v.tables[0].rowsRead === 3 && r.v.tables[0].complete === false,
    "LIMIT 3 reads 3 rows over range: " + JSON.stringify(r).slice(0, 300));
  // An ORDER BY needs every row the cap allows: the table is read again, up to
  // it (from the blocks the first read cached, so maybe with no new requests).
  r = await sql("SELECT _id, influencedby FROM person ORDER BY len(influencedby) DESC NULLS LAST LIMIT 5", { rows_per_table: 100 });
  check(r.v && r.v.rows.length === 5 && r.v.tables[0].rowsRead === 100 && r.v.tables[0].complete === false,
    "a remote table, 100 rows: " + JSON.stringify(r).slice(0, 300));
  r = await sql("SELECT count(*) FROM person", { rows_per_table: 100 });
  check(r.v && r.v.rows[0][0] === "100" && !r.v.requests, "a table read once is not read again: " + JSON.stringify(r).slice(0, 200));

  check(errs.length === 0, "no page errors: " + errs.join(" | "));
  const pass = fails.length === 0;
  console.log(JSON.stringify({ verdict: pass ? "PASS" : "FAIL", fails }, null, 2));
  await browser.close();
  process.exit(pass ? 0 : 1);
};
main();
