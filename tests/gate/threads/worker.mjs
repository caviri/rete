// One engine in one module worker, driven by messages: { id, cmd, ...args } -> { id, ok, r | error }.
// The engine is the default ES-module build (docs/engine/) or the threaded one
// (docs/rete_wasm_threads.js, with its pool). Used by check_threads.mjs and
// bench_threads.mjs, which compare the two.
let W = null;
const graphs = new Map();
const bytesCache = new Map();
const memGraphs = new Map(); // url -> W.Graph over the bytes, for a limited in-memory query
const now = () => performance.now();

const H = {
  // engine "baseline": another build of the default engine (the files of docs/engine/ as
  // they were at some commit), unpacked under .cache/threads/<baseline> and served as
  // /data/<baseline>/: what a change to the default engine is measured against.
  async init({ engine, base, threads, baseline }) {
    if (engine === "threads") {
      W = await import(`${base}/docs/rete_wasm_threads.js`);
      await W.default({ module_or_path: `${base}/docs/rete_wasm_threads_bg.wasm` });
      if (threads > 1) {
        await W.initThreadPool(threads);
        W.set_query_threads(threads);
      }
    } else if (engine === "baseline") {
      W = await import(`${base}/data/${baseline}/rete_wasm.js`);
      await W.default({ module_or_path: `${base}/data/${baseline}/rete_wasm_bg.wasm` });
    } else {
      W = await import(`${base}/docs/engine/rete_wasm.js`);
      await W.default({ module_or_path: `${base}/docs/engine/rete_wasm_bg.wasm` });
    }
    return {
      engine,
      isolated: !!self.crossOriginIsolated,
      sab: typeof SharedArrayBuffer !== "undefined",
      threads: typeof W.query_threads === "function" ? W.query_threads() : 1,
      cores: navigator.hardwareConcurrency,
      heap: W.heap_bytes(),
    };
  },
  open({ url }) {
    const t = now();
    const g = new W.RemoteGraph(url);
    graphs.set(url, g);
    return { ms: now() - t, hash: g.content_hash() };
  },
  // `limits` is the engine's option object ({ maxRowsHeld, maxFetchBytes, timeoutMs,
  // maxResultRows }); a spent one throws a BudgetExceededError (see `attempt`).
  query({ url, q, format = "json", reason = false, union = false, limits = null }) {
    const g = graphs.get(url) || (graphs.set(url, new W.RemoteGraph(url)), graphs.get(url));
    const before = JSON.parse(g.stats());
    const sharded0 = typeof W.sharded_queries === "function" ? W.sharded_queries() : 0;
    const t = now();
    const out = limits ? g.query_opts(q, format, reason, union, JSON.stringify(limits)) : union || reason ? g.query_opts(q, format, reason, union) : g.query(q, format);
    const ms = now() - t;
    const after = JSON.parse(g.stats());
    const sharded1 = typeof W.sharded_queries === "function" ? W.sharded_queries() : 0;
    return { out, ms, requests: after.requests - before.requests, bytes: after.bytes - before.bytes, sharded: sharded1 - sharded0, heap: W.heap_bytes() };
  },
  // Cypher: translate in the engine, then run the SPARQL it returns like any query.
  cypher({ url, q, names = "", format = "json" }) {
    const sparql = W.cypher_to_sparql(q, names);
    return { sparql, ...H.query({ url, q: sparql, format }) };
  },
  async mem({ url, q, format = "json", limits = null }) {
    let bytes = bytesCache.get(url);
    if (!bytes) {
      bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      bytesCache.set(url, bytes);
    }
    const sharded0 = typeof W.sharded_queries === "function" ? W.sharded_queries() : 0;
    const t = now();
    let out;
    if (limits) {
      if (!memGraphs.has(url)) memGraphs.set(url, new W.Graph(bytes));
      out = memGraphs.get(url).query_opts(q, format, false, false, JSON.stringify(limits));
    } else {
      out = W.query(bytes, q, format);
    }
    const ms = now() - t;
    const sharded1 = typeof W.sharded_queries === "function" ? W.sharded_queries() : 0;
    return { out, ms, sharded: sharded1 - sharded0, heap: W.heap_bytes() };
  },
  // Any command, with a thrown budget error handed back as data: { error: { name,
  // message, budget, limit, reached } }, or { r } when it did not throw.
  async attempt({ run, input }) {
    try {
      return { r: await H[run](input) };
    } catch (e) {
      return { error: { name: e && e.name, message: String(e && e.message), budget: e && e.budget, limit: e && e.limit, reached: e && e.reached } };
    }
  },
  rows({ url, q, wanted = 20 }) {
    const g = graphs.get(url) || (graphs.set(url, new W.RemoteGraph(url)), graphs.get(url));
    const batches = [];
    const h = g.query_rows_stream(q, false, false, (json) => { batches.push(json); }, wanted, 0);
    const total = h.len();
    const page = h.page(0, 50);
    h.free();
    return { total, page, batches };
  },
  async reachMem({ url, predicate, seeds, reverse = false, parallel = false }) {
    let bytes = bytesCache.get(url);
    if (!bytes) {
      bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      bytesCache.set(url, bytes);
    }
    const t = now();
    const out = parallel ? W.reach_parallel(bytes, predicate, JSON.stringify(seeds), reverse) : W.reach(bytes, predicate, JSON.stringify(seeds), reverse);
    return { out, ms: now() - t };
  },
  async build({ text }) {
    const t = now();
    const bytes = W.build_bytes(new TextEncoder().encode(text), "nt", "", "");
    return { ms: now() - t, len: bytes.length, sha: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("") };
  },
  registerLocal({ url, blob }) {
    W.register_local_file(url, blob);
    return true;
  },
  setThreads({ n }) { W.set_query_threads(n); return W.query_threads(); },
  threads() { return typeof W.query_threads === "function" ? W.query_threads() : 1; },
  heap() { return W.heap_bytes(); },
  drop() { for (const g of [...graphs.values(), ...memGraphs.values()]) { try { g.free(); } catch (e) { /* gone */ } } graphs.clear(); memGraphs.clear(); bytesCache.clear(); return true; },
};

self.onmessage = async (e) => {
  const { id, cmd, ...args } = e.data;
  try {
    postMessage({ id, ok: true, r: await H[cmd](args) });
  } catch (err) {
    postMessage({ id, ok: false, error: String((err && err.stack) || err) });
  }
};
