// The threaded engine against the single-threaded one, in a real browser.
//
//   node check_engine.mjs            (inside the Playwright image; run.sh does it)
//
// Two servers: one cross-origin isolated (COOP same-origin + COEP require-corp,
// the headers scripts/serve_coi.py sends), one plain. On the isolated one the
// SAME corpus of queries runs on the default engine (docs/engine/) and on the
// threaded one (docs/rete_wasm_threads.js, a pool of THREADS workers) and the
// answers must be identical — to the byte, not "as sets". The corpus covers what
// can go wrong when a grouped query is cut into slices (aggregates, DISTINCT,
// GROUP BY with and without too many groups, joins, OPTIONAL, EXISTS, UNION,
// sub-selects, HAVING, ORDER BY, property paths, ASK, CONSTRUCT), read three
// ways: lazily over HTTP Range (the playground's remote path), from bytes in
// memory, and from a local `File` (which must NOT fan out). Then: a streamed
// `query_rows_stream`, SERVICE (an endpoint and a second .rete, which must not
// fan out), Cypher through `cypher_to_sparql`, `reach` vs `reach_parallel`, a file BUILT by each engine,
// a data host of another origin (CORS, no CORP) under COEP, and the pages
// without isolation, where the threaded engine must not be asked to start.
//
// Fixtures (run.sh builds them): data/ev.rete (gen_events.mjs), data/tiny.rete.
import { launchBrowser } from "../checks/_browser.mjs";
import { expect } from "../checks/_expect.mjs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const THREADS = +(process.env.RETE_THREADS || 4);
const PORT = +(process.env.RETE_THREADS_PORT || 8190);
const P_COI = PORT, P_PLAIN = PORT + 1, P_DATA = PORT + 2;
const t = expect("threads_engine");

const servers = [];
function serve(args) {
  const child = spawn(process.execPath, [join(HERE, "server.mjs"), ...args], { stdio: ["ignore", "ignore", "inherit"] });
  servers.push(child);
  return child;
}
const stopAll = () => servers.forEach((s) => s.kill());

const X = "PREFIX x: <http://ex/> ";
const CORPUS = [
  ["count all", `${X}SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }`, true],
  ["group count", `${X}SELECT ?c (COUNT(?e) AS ?n) WHERE { ?e x:cat ?c } GROUP BY ?c ORDER BY ?c`, true],
  ["sum min max avg", `${X}SELECT ?c (SUM(?v) AS ?s) (MIN(?v) AS ?lo) (MAX(?v) AS ?hi) (AVG(?v) AS ?a) WHERE { ?e x:cat ?c ; x:val ?v } GROUP BY ?c ORDER BY ?c`, true],
  ["count distinct", `${X}SELECT ?c (COUNT(DISTINCT ?w) AS ?n) WHERE { ?e x:cat ?c ; x:who ?w } GROUP BY ?c ORDER BY DESC(?n) ?c`, true],
  ["join + group", `${X}SELECT ?name (COUNT(?e) AS ?n) WHERE { ?e x:who ?p . ?p x:name ?name } GROUP BY ?name ORDER BY DESC(?n) ?name LIMIT 20`, true],
  ["order by limit", `${X}SELECT ?e ?v WHERE { ?e x:val ?v } ORDER BY DESC(?v) ?e LIMIT 25`, false],
  ["order by, last rows", `${X}SELECT ?e ?v WHERE { ?e x:val ?v } ORDER BY ?v ?e OFFSET 199990 LIMIT 10`, false],
  ["distinct", `${X}SELECT DISTINCT ?c WHERE { ?e x:cat ?c } ORDER BY ?c`, false],
  ["path +", `${X}SELECT (COUNT(*) AS ?n) WHERE { <http://ex/p/0> x:knows+ ?o }`, false],
  ["path seq", `${X}SELECT ?o WHERE { <http://ex/p/5> x:knows/x:knows/x:knows ?o } ORDER BY ?o`, false],
  ["filter regex group", `${X}SELECT ?c (COUNT(*) AS ?n) WHERE { ?e x:cat ?c ; x:label ?l . FILTER(REGEX(?l, "7$")) } GROUP BY ?c ORDER BY ?c`, true],
  ["optional group", `${X}SELECT ?p (COUNT(?e) AS ?n) WHERE { ?p x:name ?nm . OPTIONAL { ?e x:who ?p } } GROUP BY ?p ORDER BY DESC(?n) ?p LIMIT 10`, true],
  ["having", `${X}SELECT ?c (COUNT(*) AS ?n) WHERE { ?e x:cat ?c } GROUP BY ?c HAVING (COUNT(*) > 2060) ORDER BY ?c`, true],
  ["group_concat", `${X}SELECT ?c (GROUP_CONCAT(STR(?v); SEPARATOR=",") AS ?vs) WHERE { ?e x:cat ?c ; x:val ?v . FILTER(?v < 60) } GROUP BY ?c ORDER BY ?c`, true],
  ["union count", `${X}SELECT (COUNT(*) AS ?n) WHERE { { ?e x:cat <http://ex/c/1> } UNION { ?e x:cat <http://ex/c/2> } }`, true],
  ["not exists", `${X}SELECT (COUNT(*) AS ?n) WHERE { ?e x:who ?p . FILTER NOT EXISTS { ?p x:knows <http://ex/p/1> } }`, false],
  ["sub-select", `${X}SELECT (MAX(?n) AS ?m) WHERE { SELECT ?c (COUNT(*) AS ?n) WHERE { ?e x:cat ?c } GROUP BY ?c }`, true],
  ["aggregate expression", `${X}SELECT ?c (SUM(?v * 2 + 1) AS ?s) WHERE { ?e x:cat ?c ; x:val ?v } GROUP BY ?c ORDER BY ?c`, true],
  ["too many groups", `${X}SELECT ?c ?p (COUNT(*) AS ?n) WHERE { ?e x:cat ?c ; x:who ?p } GROUP BY ?c ?p ORDER BY DESC(?n) ?c ?p LIMIT 15`, true],
  // Depth: a pool worker's stack is smaller than the main thread's, so a deeply nested
  // query is the one that would overflow there. 10 nested sub-selects, a 12-step path.
  ["deep sub-selects", `${X}SELECT (COUNT(*) AS ?n) WHERE {` + "{ SELECT ?e WHERE ".repeat(10) + `{ ?e x:cat <http://ex/c/5> }` + " }".repeat(10) + " }", true],
  ["long path sequence", `${X}SELECT (COUNT(*) AS ?n) WHERE { <http://ex/p/1> ` + Array(12).fill("x:knows").join("/") + ` ?o }`, false],
  ["nested unions", `${X}SELECT (COUNT(*) AS ?n) WHERE { ` + Array.from({ length: 30 }, (_, i) => `{ ?e x:cat <http://ex/c/${i}> }`).join(" UNION ") + " }", true],
  ["ask", `${X}ASK { ?e x:cat <http://ex/c/96> }`, false],
  ["construct limit", `${X}CONSTRUCT { ?e x:label ?l } WHERE { ?e x:cat <http://ex/c/3> ; x:label ?l } LIMIT 5`, false],
];
const TINY = [
  ["tiny: all", "SELECT ?s ?p ?o WHERE { ?s ?p ?o } ORDER BY ?s ?p ?o"],
  ["tiny: count", "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }"],
  ["tiny: group", "SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p ORDER BY ?p"],
];

// What a result must say. The envelope has no timing; strip nothing but compare
// as text, so a drift in number formatting or row order is a failure too.
const same = (name, a, b, note) => t.equal(name, a, b, note);

async function main() {
  serve([`--port=${P_COI}`, "--coi"]);
  serve([`--port=${P_PLAIN}`, "--plain"]);
  serve([`--port=${P_DATA}`, "--cors"]);
  await new Promise((r) => setTimeout(r, 1200));
  const browser = await launchBrowser();
  const report = { threads: THREADS, queries: CORPUS.length, tiny: TINY.length };
  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));
    page.on("console", (m) => { if (m.type() === "error") pageErrors.push(m.text().slice(0, 200)); });
    await page.goto(`http://127.0.0.1:${P_COI}/harness/index.html`);
    await page.waitForFunction(() => window.harnessReady);
    const isolated = await page.evaluate(() => ({ coi: self.crossOriginIsolated, sab: typeof SharedArrayBuffer }));
    t.equal("the isolated page is cross-origin isolated", isolated.coi, true);
    t.equal("the isolated page has SharedArrayBuffer", isolated.sab, "function");

    // One worker per engine, in the page.
    const mk = (engine, threads) => page.evaluate(([e, n]) => { window.__w ??= {}; return window.rpcWorker(e, n).then((w) => { window.__w[e + n] = w; return w.info; }); }, [engine, threads]);
    const call = (key, cmd, args) => page.evaluate(([k, c, a]) => window.__w[k].call(c, a), [key, cmd, args]);
    const infoSingle = await mk("default", 1);
    const infoThreads = await mk("threads", THREADS);
    report.engines = { single: infoSingle, threaded: infoThreads };
    t.equal("the threaded engine reports its thread count", infoThreads.threads, THREADS);
    t.equal("the default engine has no query threads", infoSingle.threads, 1);
    t.equal("the threaded worker is isolated", infoThreads.isolated, true);

    const base = `http://127.0.0.1:${P_COI}`;
    const ev = `${base}/data/ev.rete`;
    const tiny = `${base}/data/tiny.rete`;
    const S = "default1", T = `threads${THREADS}`;

    // --- lazily, over HTTP Range --------------------------------------------
    await call(S, "open", { url: ev });
    await call(T, "open", { url: ev });
    let shardedLazy = 0;
    const timings = [];
    for (const [name, q, aggregate] of CORPUS) {
      let a, b;
      try { a = await call(S, "query", { url: ev, q }); } catch (e) { t.threw(`lazy: ${name}: default engine`, e); continue; }
      try { b = await call(T, "query", { url: ev, q }); } catch (e) { t.threw(`lazy: ${name}: threaded engine`, e); continue; }
      same(`lazy: ${name}`, b.out, a.out);
      t.equal(`lazy: ${name}: the default engine never fans out`, a.sharded, 0);
      if (b.sharded > 0) shardedLazy++;
      timings.push({ name, single: Math.round(a.ms), threaded: Math.round(b.ms), sharded: b.sharded, aggregate });
    }
    report.lazy = { sharded: shardedLazy };
    t.ok("lazy: at least one query really ran on the pool", shardedLazy > 0, `no query reported sharded_queries() > 0`);
    for (const [name, q] of TINY) {
      const a = await call(S, "query", { url: tiny, q });
      const b = await call(T, "query", { url: tiny, q });
      same(`lazy: ${name}`, b.out, a.out);
    }

    // --- from bytes in memory ----------------------------------------------
    let shardedMem = 0;
    for (const [name, q] of CORPUS) {
      const a = await call(S, "mem", { url: ev, q });
      const b = await call(T, "mem", { url: ev, q });
      same(`memory: ${name}`, b.out, a.out);
      if (b.sharded > 0) shardedMem++;
    }
    report.memory = { sharded: shardedMem };
    t.ok("memory: at least one query really ran on the pool", shardedMem > 0);

    // --- the same answers whatever the thread count ---------------------------
    // (one pool, the number of threads a query may use turned down to 1 and back.)
    await call(T, "setThreads", { n: 1 });
    for (const [name, q] of CORPUS.slice(0, 5)) {
      const a = await call(S, "query", { url: ev, q });
      const b = await call(T, "query", { url: ev, q });
      same(`one thread of the pool: ${name}`, b.out, a.out);
      t.equal(`one thread of the pool: ${name}: no fan-out`, b.sharded, 0);
    }
    await call(T, "setThreads", { n: Math.max(2, THREADS >> 1) });
    for (const [name, q] of CORPUS.slice(0, 5)) {
      const a = await call(S, "query", { url: ev, q });
      const b = await call(T, "query", { url: ev, q });
      same(`half the pool: ${name}`, b.out, a.out);
    }
    await call(T, "setThreads", { n: THREADS });

    // --- query limits armed, on both engines -------------------------------------
    // The playground arms limits on every query, so a visitor who turns Threads on
    // must still get the pool. First: generous limits change no byte of any answer
    // and a query that fanned out without limits fans out with them (lazily, and
    // from bytes in memory). Then: each limit, spent on the threaded engine with
    // the whole pool, stops the query with the engine's own named error, never a
    // partial answer, and leaves the page and the pool working.
    const GENEROUS = { maxRowsHeld: 1e9, maxFetchBytes: 1e12, timeoutMs: 3600000, maxResultRows: 1e9 };
    const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms (a worker is stuck?)`)), ms))]);
    const attempt = (key, run, input) => within(call(key, "attempt", { run, input }), 120000, `${key} ${run}`);
    let shardedLimited = 0;
    for (const mode of ["query", "mem"]) {
      for (const [name, q] of CORPUS) {
        const base = await call(S, mode, { url: ev, q });
        const free = await call(T, mode, { url: ev, q });
        const a = await call(S, mode, { url: ev, q, limits: GENEROUS });
        const b = await call(T, mode, { url: ev, q, limits: GENEROUS });
        same(`limits armed (${mode}): ${name}: the default engine answers as without limits`, a.out, base.out);
        same(`limits armed (${mode}): ${name}: the threaded engine answers as the default engine`, b.out, a.out);
        t.equal(`limits armed (${mode}): ${name}: the default engine never fans out`, a.sharded, 0);
        t.equal(`limits armed (${mode}): ${name}: it fans out exactly when it does without limits`, b.sharded > 0, free.sharded > 0);
        if (b.sharded > 0) shardedLimited++;
      }
    }
    report.limitsArmed = { sharded: shardedLimited };
    t.ok("limits armed: queries really ran on the pool", shardedLimited > 0);

    // Spent limits, on the threaded engine and (the same names) on the default one.
    const GROUPS = CORPUS[1][1];       // 97 groups
    const MANY = CORPUS[18][1];        // many groups per slice: partial aggregates of thousands
    const AGG = CORPUS[17][1];         // an aggregate over an expression: runs on the pool over HTTP Range
    const fat = `${base}/data/evfat.rete`; // past the 8 MiB a lazy open fetches whole
    const stillWorks = async (label) => {
      // The pool is not stuck and the page is usable: the same worker fans out again, and the answers are right.
      const r = await within(call(T, "query", { url: ev, q: AGG }), 120000, `${label}: the pool after a stopped query`);
      const want = await call(S, "query", { url: ev, q: AGG });
      same(`${label}: the next query is right`, r.out, want.out);
      t.ok(`${label}: the pool still fans out`, r.sharded > 0);
      t.deepEqual(`${label}: no page error`, pageErrors, []);
    };
    const trips = [
      ["rows held", "maxRowsHeld", { maxRowsHeld: 500 }, MANY],
      ["result rows", "maxResultRows", { maxResultRows: 3 }, GROUPS],
    ];
    for (const [label, option, limits, q] of trips) {
      const a = await attempt(S, "query", { url: ev, q, limits });
      const b = await attempt(T, "query", { url: ev, q, limits });
      t.ok(`${label}: the default engine stops with the named error`, a.error && a.error.name === "BudgetExceededError" && a.error.budget === option, JSON.stringify(a));
      t.ok(`${label}: the threaded engine stops with the same error`, b.error && b.error.name === "BudgetExceededError" && b.error.budget === option && b.error.limit === a.error.limit, JSON.stringify(b));
      t.ok(`${label}: no result came back with it`, !b.r);
      await stillWorks(`after ${label}`);
    }
    // The fetch limit: half of what a cold run of the query reads. (Each run opens the file afresh.)
    const cold = async (key, limits) => {
      await call(key, "open", { url: fat });
      return attempt(key, "query", { url: fat, q: AGG, limits });
    };
    const full = await cold(T, null);
    t.ok("fetched: the cold query reads something", full.r && full.r.bytes > 100000, JSON.stringify(full).slice(0, 200));
    t.ok("fetched: the cold query ran on the pool", full.r.sharded > 0);
    const half = Math.floor(full.r.bytes / 2);
    const fa = await cold(S, { maxFetchBytes: half });
    const fb = await cold(T, { maxFetchBytes: half });
    t.ok("fetched: the default engine stops at half of what it reads", fa.error && fa.error.budget === "maxFetchBytes" && fa.error.limit === half, JSON.stringify(fa).slice(0, 300));
    t.ok("fetched: the threaded engine stops at half of what it reads", fb.error && fb.error.budget === "maxFetchBytes" && fb.error.limit === half && fb.error.reached > half, JSON.stringify(fb).slice(0, 300));
    await stillWorks("after fetched");
    // The time limit: a third of what the query takes on the pool.
    await call(T, "open", { url: fat });
    const warm = await call(T, "query", { url: fat, q: AGG });
    t.ok("time: the query runs on the pool over a file read with Range", warm.sharded > 0);
    const ta = await attempt(S, "query", { url: fat, q: AGG, limits: { timeoutMs: 1 } });
    const tb = await attempt(T, "query", { url: fat, q: AGG, limits: { timeoutMs: Math.max(1, Math.floor(warm.ms / 3)) } });
    t.ok("time: the default engine stops with the named error", ta.error && ta.error.budget === "timeoutMs", JSON.stringify(ta).slice(0, 300));
    t.ok("time: the threaded engine stops with the named error", tb.error && tb.error.budget === "timeoutMs", JSON.stringify(tb).slice(0, 300));
    await stillWorks("after time");
    // Several stops in a row on one pool, and a query that is fine in between.
    for (let i = 0; i < 5; i++) {
      const r = await attempt(T, "query", { url: ev, q: MANY, limits: { maxRowsHeld: 500 } });
      t.ok(`repeated stop ${i + 1}: still the named error`, r.error && r.error.budget === "maxRowsHeld", JSON.stringify(r).slice(0, 200));
    }
    await stillWorks("after repeated stops");
    // The same from bytes in memory.
    const mr = await attempt(T, "mem", { url: ev, q: MANY, limits: { maxRowsHeld: 500 } });
    t.ok("rows held (memory): the threaded engine stops with the named error", mr.error && mr.error.budget === "maxRowsHeld", JSON.stringify(mr).slice(0, 200));
    await stillWorks("after memory");

    // --- a local File: bound to the worker that holds it, so never split ----
    const localUrl = "rete-local:1/ev.rete";
    for (const key of [S, T]) {
      await page.evaluate(async ([k, url, src]) => {
        const blob = await (await fetch(src)).blob();
        await window.__w[k].call("registerLocal", { url, blob });
      }, [key, localUrl, ev]);
    }
    for (const [name, q] of CORPUS.slice(0, 6)) {
      const a = await call(S, "query", { url: localUrl, q });
      const b = await call(T, "query", { url: localUrl, q });
      same(`local file: ${name}`, b.out, a.out);
      t.equal(`local file: ${name}: not split over threads`, b.sharded, 0);
    }

    // --- streaming rows ------------------------------------------------------
    const streamQ = `${X}SELECT ?e ?v WHERE { ?e x:val ?v . FILTER(?v < 30) }`;
    const sa = await call(S, "rows", { url: ev, q: streamQ, wanted: 15 });
    const sb = await call(T, "rows", { url: ev, q: streamQ, wanted: 15 });
    same("streamed rows: total", sb.total, sa.total);
    same("streamed rows: first page", sb.page, sa.page);
    t.ok("streamed rows: the callback was called", sb.batches.length > 0 && sa.batches.length > 0);
    const aggQ = `${X}SELECT ?c (COUNT(*) AS ?n) WHERE { ?e x:cat ?c } GROUP BY ?c`;
    const ga = await call(S, "rows", { url: ev, q: aggQ, wanted: 15 });
    const gb = await call(T, "rows", { url: ev, q: aggQ, wanted: 15 });
    same("streamed aggregate: total", gb.total, ga.total);
    same("streamed aggregate: page", gb.page, ga.page);
    t.equal("streamed aggregate: the same number of early batches", gb.batches.length, ga.batches.length);

    // --- SERVICE: an endpoint and a second .rete, from the page's worker -----------
    // The block is a sync XHR (endpoint) or a lazily range-read file (.rete), made
    // where the query started: a grouped query that holds one never fans out, or the
    // call would run inside a pool worker (and a `rete-local:` file there is not found).
    // The endpoint and the second file sit on the data host (CORS, no CORP) under COEP.
    const epUrl = `http://127.0.0.1:${P_DATA}/sparql`;
    const svcTiny = `http://127.0.0.1:${P_DATA}/data/tiny.rete`;
    const SERVICES = [
      ["endpoint joined to a grouped scan", `${X}SELECT ?lab (COUNT(?e) AS ?n) WHERE { ?e x:cat ?c . SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } } GROUP BY ?lab ORDER BY ?lab`],
      ["endpoint on the right of a grouped join", `${X}SELECT ?lab (COUNT(?e) AS ?n) WHERE { SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } ?e x:cat ?c } GROUP BY ?lab ORDER BY ?lab`],
      ["endpoint in a UNION branch of a grouped scan", `${X}SELECT (COUNT(*) AS ?n) WHERE { { ?e x:cat <http://ex/c/1> } UNION { SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } } }`],
      ["endpoint in a UNION branch next to a long scan", `${X}SELECT (COUNT(*) AS ?n) WHERE { { ?e x:cat ?c } UNION { SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } } }`],
      ["endpoint in a UNION branch of a join", `${X}SELECT ?c (COUNT(*) AS ?n) WHERE { { ?e x:cat ?c } UNION { SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } } } GROUP BY ?c ORDER BY ?c LIMIT 5`],
      ["endpoint inside a sub-select", `${X}SELECT (MAX(?n) AS ?m) WHERE { SELECT ?lab (COUNT(?e) AS ?n) WHERE { ?e x:cat ?c . SERVICE <${epUrl}> { ?c <http://ex/lab> ?lab } } GROUP BY ?lab }`],
      [".rete file joined to a grouped scan", `${X}SELECT ?nm (COUNT(?e) AS ?n) WHERE { ?e x:cat <http://ex/c/1> . SERVICE <${svcTiny}> { ?s <http://schema.org/name> ?nm } } GROUP BY ?nm ORDER BY ?nm`],
      [".rete file on the outside", `SELECT ?nm (COUNT(*) AS ?n) WHERE { ?s <http://schema.org/name> ?nm . SERVICE <${ev}> { ?e <http://ex/cat> <http://ex/c/1> } } GROUP BY ?nm ORDER BY ?nm`, tiny],
    ];
    let shardedService = 0;
    for (const [name, q, url = ev] of SERVICES) {
      let a, b;
      try { a = await call(S, "query", { url, q }); } catch (e) { t.threw(`service: ${name}: default engine`, e); continue; }
      try { b = await call(T, "query", { url, q }); } catch (e) { t.threw(`service: ${name}: threaded engine`, e); continue; }
      same(`service: ${name}`, b.out, a.out);
      t.ok(`service: ${name}: the answer has rows`, (JSON.parse(a.out).rows || []).length > 0, a.out.slice(0, 120));
      shardedService += b.sharded;
    }
    t.equal("service: no query with a SERVICE block ran on the pool", shardedService, 0);
    // The same through the memory path (bytes in the page) and streamed.
    for (const [name, q] of SERVICES.slice(0, 2)) {
      const a = await call(S, "mem", { url: ev, q });
      const b = await call(T, "mem", { url: ev, q });
      same(`service (memory): ${name}`, b.out, a.out);
    }
    const sq = SERVICES[0][1];
    const va = await call(S, "rows", { url: ev, q: sq, wanted: 15 });
    const vb = await call(T, "rows", { url: ev, q: sq, wanted: 15 });
    same("service (streamed): total", vb.total, va.total);
    same("service (streamed): first page", vb.page, va.page);
    const endpointCalls = (await (await fetch(`http://127.0.0.1:${P_DATA}/__stats`)).json()).sparql;
    t.ok("service: the endpoint was really called", endpointCalls > 0, `calls: ${endpointCalls}`);
    report.service = { queries: SERVICES.length, endpointCalls };

    // --- Cypher: translated in the engine, run as SPARQL --------------------------
    const names = JSON.stringify({ base: "http://ex/" });
    for (const q of [
      "MATCH (a)-[:knows]->(b) RETURN a, b LIMIT 30",
      "MATCH (e)-[:cat]->(c) RETURN e, c LIMIT 20",
    ]) {
      const a = await call(S, "cypher", { url: ev, q, names });
      const b = await call(T, "cypher", { url: ev, q, names });
      same(`cypher: ${q}: the translation`, b.sparql, a.sparql);
      same(`cypher: ${q}: the rows`, b.out, a.out);
    }

    // --- reach vs reach_parallel ---------------------------------------------
    const seeds = Array.from({ length: 200 }, (_, i) => `http://ex/p/${i * 7}`);
    const ra = await call(S, "reachMem", { url: ev, predicate: "http://ex/knows", seeds });
    const rb = await call(T, "reachMem", { url: ev, predicate: "http://ex/knows", seeds, parallel: true });
    same("reach_parallel equals reach", rb.out, ra.out);

    // --- a file built by each engine is the same file -------------------------
    let nt = "";
    for (let i = 0; i < 3000; i++) nt += `<http://ex/s${i}> <http://ex/p${i % 7}> <http://ex/o${i % 13}> .\n<http://ex/s${i}> <http://ex/l> "label ${i}" .\n`;
    const ba = await call(S, "build", { text: nt });
    const bb = await call(T, "build", { text: nt });
    same("a file built in the threaded engine has the same bytes: length", bb.len, ba.len);
    same("a file built in the threaded engine has the same bytes: sha256", bb.sha, ba.sha);

    // --- a data host of another origin under COEP require-corp ---------------
    const cross = `http://127.0.0.1:${P_DATA}/data/ev.rete`;
    const xa = await call(S, "query", { url: cross, q: CORPUS[1][1] }).catch((e) => ({ err: String(e).slice(0, 200) }));
    const xb = await call(T, "query", { url: cross, q: CORPUS[1][1] }).catch((e) => ({ err: String(e).slice(0, 200) }));
    t.ok("cross-origin data (CORS, no CORP) loads under COEP require-corp", !xb.err && xb.out === xa.out, xb.err || "answers differ");
    report.crossOrigin = { ok: !xb.err && xb.out === xa.out, err: xb.err || null };

    t.deepEqual("no page errors on the isolated page", pageErrors, []);

    // --- no isolation: the pages must still answer, on the default engine ------
    const plain = await browser.newPage();
    await plain.goto(`http://127.0.0.1:${P_PLAIN}/harness/index.html`);
    await plain.waitForFunction(() => window.harnessReady);
    const noIso = await plain.evaluate(() => ({ coi: self.crossOriginIsolated, sab: typeof SharedArrayBuffer }));
    t.equal("the plain page is not isolated", noIso.coi, false);
    const pw = await plain.evaluate(() => window.rpcWorker("default", 1).then((w) => { window.__p = w; return w.info; }));
    t.equal("plain page: the default engine starts", pw.engine, "default");
    const pr = await plain.evaluate(([u, q]) => window.__p.call("query", { url: u, q }), [`http://127.0.0.1:${P_PLAIN}/data/ev.rete`, CORPUS[1][1]]);
    const pa = await call(S, "query", { url: ev, q: CORPUS[1][1] });
    same("plain page: the default engine answers like the isolated page", pr.out, pa.out);
    // The threaded module must refuse, not hang, where there is no shared memory.
    const refused = await plain.evaluate(async (opts) => {
      try { const w = await Promise.race([window.rpcWorker("threads", 2), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout: the worker pool never started")), 20000))]); return { started: true, info: w.info }; }
      catch (e) { return { started: false, error: String(e).slice(0, 300) }; }
    }, {});
    report.plainThreadedStart = refused;
    t.equal("plain page: the threaded engine does not start a pool", refused.started, false, "a page without cross-origin isolation has no shared memory");
    report.timings = timings;
  } catch (e) {
    t.threw("harness", e);
  } finally {
    await browser.close();
    stopAll();
  }
  t.finish(report, { indent: 1 });
}
main();
