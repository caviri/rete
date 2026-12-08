// Measurements for docs/parallel-browser.md: the default engine against the
// threaded one, in Chromium, on a cross-origin-isolated page served locally.
//
//   node bench_threads.mjs                      (inside the Playwright image; run.sh --bench)
//   RETE_BENCH_DATA=ev1m.rete  RETE_BENCH_THREADS=1,2,4,8  RETE_BENCH_REPS=5
//   RETE_BENCH_LATENCY=40      milliseconds the data host adds to each Range answer
//   RETE_BENCH_PATH=lazy|mem   lazy (default): the file opened over HTTP Range; mem: its bytes in
//                              the engine's memory (no network, no block cache: the CPU alone)
//   RETE_BENCH_CASES=0,1,3     only these cases (by index)
//   RETE_BENCH_BASELINE=engine-before   also measure the default engine unpacked in
//                              tests/gate/.cache/threads/engine-before/ (rete_wasm.js, rete_wasm_bg.wasm):
//                              an earlier build of docs/engine/, to see what a change cost it
//   RETE_BENCH_LIMITS=1        run every query under the playground's default limits (512 MB fetched,
//                              5,000,000 rows held, 1,000,000 result rows, no time limit)
//
// Configurations, each in a FRESH worker (so the heap is its own):
//   default        the single-threaded engine
//   threads x1     the threaded build with a pool of ONE worker: what the build itself
//                  costs (shared memory, atomic allocator) with no parallelism to pay for it
//   threads xN     N workers
// Cases: GROUP BY / COUNT, a multi-pattern join, ORDER BY over many rows, a
// property path, a batch reach (reach vs reach_parallel), and lazy open + first
// query with latency. Every case is a median of REPS timed runs after one warm-up
// (a lazy graph is cached after the first, so a case is timed on a graph that is
// already open and again cold where it says "cold"). Prints one JSON verdict line
// last, as every check does. A timing is a measurement, never a pass/fail.
import { launchBrowser } from "../checks/_browser.mjs";
import { expect } from "../checks/_expect.mjs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.RETE_BENCH_DATA || "ev1m.rete";
const THREADS = (process.env.RETE_BENCH_THREADS || "2,4,8").split(",").map(Number);
const REPS = +(process.env.RETE_BENCH_REPS || 5);
const LATENCY = +(process.env.RETE_BENCH_LATENCY || 40);
const PORT = +(process.env.RETE_THREADS_PORT || 8290);
const PATH_MODE = process.env.RETE_BENCH_PATH === "mem" ? "mem" : "lazy";
const BASELINE = process.env.RETE_BENCH_BASELINE || "";
const LIMITS = process.env.RETE_BENCH_LIMITS === "1" ? { maxFetchBytes: 512 * 1048576, maxRowsHeld: 5000000, maxResultRows: 1000000 } : null;
const t = expect("threads_bench");
const X = "PREFIX x: <http://ex/> ";

const CASES = [
  ["GROUP BY / COUNT (97 groups)", `${X}SELECT ?c (COUNT(?e) AS ?n) WHERE { ?e x:cat ?c } GROUP BY ?c ORDER BY ?c`],
  ["GROUP BY, SUM/AVG over a value", `${X}SELECT ?c (SUM(?v) AS ?s) (AVG(?v) AS ?a) WHERE { ?e x:cat ?c ; x:val ?v } GROUP BY ?c ORDER BY ?c`],
  ["COUNT DISTINCT per group", `${X}SELECT ?c (COUNT(DISTINCT ?w) AS ?n) WHERE { ?e x:cat ?c ; x:who ?w } GROUP BY ?c ORDER BY ?c`],
  ["join of 3 patterns + GROUP BY", `${X}SELECT ?name (COUNT(?e) AS ?n) WHERE { ?e x:who ?p ; x:cat ?c . ?p x:name ?name } GROUP BY ?name ORDER BY DESC(?n) ?name LIMIT 20`],
  ["ORDER BY over all events", `${X}SELECT ?e ?v WHERE { ?e x:val ?v } ORDER BY DESC(?v) ?e LIMIT 25`],
  ["ORDER BY deep OFFSET", `${X}SELECT ?e ?v WHERE { ?e x:val ?v } ORDER BY ?v ?e OFFSET 900000 LIMIT 10`],
  ["path x:knows+ (reachability)", `${X}SELECT (COUNT(*) AS ?n) WHERE { <http://ex/p/0> x:knows+ ?o }`],
  ["FILTER REGEX + GROUP BY", `${X}SELECT ?c (COUNT(*) AS ?n) WHERE { ?e x:cat ?c ; x:label ?l . FILTER(REGEX(?l, "7$")) } GROUP BY ?c ORDER BY ?c`],
];

const ONLY = process.env.RETE_BENCH_CASES ? process.env.RETE_BENCH_CASES.split(",").map(Number) : null;
const RUN = ONLY ? CASES.filter((_, i) => ONLY.includes(i)) : CASES;

const servers = [];
const serve = (args) => { const c = spawn(process.execPath, [join(HERE, "server.mjs"), ...args], { stdio: ["ignore", "ignore", "inherit"] }); servers.push(c); };
const log = (m) => console.error(`[bench ${new Date().toISOString().slice(11, 19)}] ${m}`);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };

let report = {};
async function main() {
  serve([`--port=${PORT}`, "--coi"]);
  serve([`--port=${PORT + 1}`, "--cors", `--latency=${LATENCY}`]); // another origin, as R2 is: CORS, no CORP
  await new Promise((r) => setTimeout(r, 1200));
  const browser = await launchBrowser();
  const out = { limits: LIMITS, path: PATH_MODE, data: DATA, reps: REPS, latencyMs: LATENCY, cores: null, rows: [], reach: [], cold: [], memory: [], sizes: {} };
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${PORT}/harness/index.html`);
    await page.waitForFunction(() => window.harnessReady);
    const mk = (key, engine, n) => page.evaluate(([k, e, c, b]) => { window.__w ??= {}; return window.rpcWorker(e, c, { baseline: b }).then((w) => { window.__w[k] = w; return w.info; }); }, [key, engine, n, BASELINE]);
    const call = (key, cmd, args) => page.evaluate(([k, c, a]) => window.__w[k].call(c, a), [key, cmd, args]);
    const drop = (key) => page.evaluate((k) => { window.__w[k].terminate(); delete window.__w[k]; }, key);

    const configs = [...(BASELINE ? [["baseline", "baseline", 1]] : []), ["default", "default", 1], ["threads x1", "threads", 1], ...THREADS.map((n) => [`threads x${n}`, "threads", n])];
    const url = `http://127.0.0.1:${PORT}/data/${DATA}`;
    const slow = `http://127.0.0.1:${PORT + 1}/data/${DATA}`;
    const cell = {}; // case -> config -> median ms
    for (const [label, engine, n] of configs) {
      log(`config ${label}`);
      const info = await mk(label, engine, n);
      out.cores = info.cores;
      const heap0 = info.heap;
      await call(label, "open", { url });
      for (const [name, q] of RUN) {
        log(`  ${name}`);
        const cmd = PATH_MODE === "mem" ? "mem" : "query";
        await call(label, cmd, { url, q, limits: LIMITS }); // warm: the pages the query needs are now cached
        const ms = [];
        let sharded = 0;
        for (let i = 0; i < REPS; i++) { const r = await call(label, cmd, { url, q, limits: LIMITS }); ms.push(r.ms); sharded = r.sharded; }
        (cell[name] ??= {})[label] = { ms: Math.round(median(ms)), sharded };
      }
      // reach: one seed set of 2,000 people, forward over x:knows
      const seeds = Array.from({ length: 2000 }, (_, i) => `http://ex/p/${i * 7}`);
      const rms = [];
      for (let i = 0; i < Math.min(REPS, 3); i++) {
        const r = await call(label, "reachMem", { url, predicate: "http://ex/knows", seeds, parallel: engine === "threads" && n > 1 });
        rms.push(r.ms);
      }
      out.reach.push({ config: label, ms: Math.round(median(rms)) });
      out.memory.push({ config: label, heapStartMB: +(heap0 / 1048576).toFixed(1), heapEndMB: +((await call(label, "heap", {})) / 1048576).toFixed(1) });
      await call(label, "drop", {});
      await drop(label);
    }
    log("rows done");
    for (const [name] of RUN) out.rows.push({ case: name, ...Object.fromEntries(Object.entries(cell[name]).map(([k, v]) => [k, v.ms])), shardedOnLargest: cell[name][configs[configs.length - 1][0]].sharded });

    // Lazy open + the first query, cold, with latency on every Range answer.
    for (const [label, engine, n] of configs) {
      await mk(label, engine, n);
      const q = CASES[0][1];
      const t0 = Date.now();
      await call(label, "open", { url: slow });
      const r = await call(label, "query", { url: slow, q, limits: LIMITS });
      out.cold.push({ config: label, openPlusFirstQueryMs: Date.now() - t0, queryMs: Math.round(r.ms), requests: r.requests });
      await drop(label);
    }
    t.ok("the benchmark ran every configuration", out.rows.length === RUN.length);
    report = out;
  } catch (e) {
    report = out;
    t.threw("bench", e);
  } finally {
    await browser.close();
    servers.forEach((s) => s.kill());
  }
}
main().then(() => t.finish(report, { indent: 1 }));
