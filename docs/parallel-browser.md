# Parallelism in the browser

rete has two browser engines. The default one is single-threaded, needs no
special server, and works from a `file://` page. The second one,
`docs/rete_wasm_threads.js`, is the same engine built with WebAssembly threads:
a pool of Web Workers over one shared memory, which splits grouped queries
(`GROUP BY` with `COUNT`, `SUM`, ...) into slices. It is **opt-in and off by
default**. On a big grouped scan it is faster with two to four threads; on
everything else it is the same speed or a little slower. This page says what it
does, how to turn it on, what it needs, and what we measured.

## Turning it on

You need three things: a Chromium, Edge or Firefox on a desktop; a page that is
cross-origin isolated (see below); and to ask for it, because nothing starts it
on its own.

- **In the playground.** Open **Settings**, find **Threads**, and choose
  "Threads, when the page allows". The next query against a remote graph runs on
  a pool of workers (the count is automatic, 2, or a number you type).
  The same panel says which engine is running and, when it is not the threaded
  one, why. The playground reloads itself once into isolation the first time,
  where the browser allows it (Chrome, Edge, Firefox; not Safari or iOS, and not
  in an automated browser). `?parallel=1` asks for that on one visit.
- **In your own page or worker.** Serve it with the two isolation headers below,
  copy the three `rete_wasm_threads*` files from `docs/` (or a release) next to
  each other, and call `init({ threads: "auto", threadsEngine: "..." })` from a
  Web Worker. See "In the JS client".
- **Nothing else changes.** Until you do this, the page never requests a
  threaded file, and it runs the single-threaded engine everywhere. Where the
  threaded engine cannot run (no isolation, Safari and iOS, a `file://` page, Node,
  the browser's main thread, a missing file, a pool that fails to start) the
  single-threaded engine runs, with the same answers, and the playground's
  Settings or `engineInfo().reason` says why.

## What runs in parallel

- A grouped query whose scan can be cut into slices (the same code the native
  `parallel` feature uses): `GROUP BY` aggregates, with joins, `FILTER`s,
  `OPTIONAL` and `UNION` on the way.
- `reach_parallel`: batch reachability, one task per seed.

Everything else (a plain `SELECT`, `ORDER BY`, a property path, `ASK`,
`CONSTRUCT`, streamed rows) runs on one thread, as before. Some things are kept
on one thread on purpose, because they would be wrong or would deadlock:

- A local `File` opened in the page. A `Blob` belongs to the worker that holds
  it, so a pool worker cannot read it.
- Decoding dictionary terms in parallel (rayon on the calling thread would block
  the page).
- A query with a `SERVICE` block, to an endpoint or to another `.rete`. The
  block is a synchronous request made from the worker that runs the query; it is
  never made from inside a slice.
- A query run under a limit guard, and any query started from inside a pool
  worker. (Query limits cannot be set from the browser API at all: `rete-core`
  refuses them on every `wasm32` build, the threaded one included, with "query
  limits are not available on wasm32", because they stop a query by unwinding and
  wasm aborts on panic. We checked this in the source; the browser API has no way
  to ask for one, so there is nothing to run.)

The answers are the same either way. The harness below checks that, to the byte,
over a corpus that includes `SERVICE` to an endpoint and to a second `.rete`,
streamed rows and a Cypher query.

Two things are different on the threaded engine and are not in the answers:

- The live request and byte meter in the playground counts what the worker that
  runs the query reads. A query cut into slices reads from the pool's threads, so
  the meter does not move until the query ends; the totals in the result line are
  correct.
- Parallel range reads (the playground's fetch-worker pool) serve the queries
  that are not cut into slices. The slices of a grouped query read from their own
  threads instead.

## What we measured

Chromium (headless, Playwright), a cross-origin-isolated page, a local server,
a graph of 5.15 million triples (1,000,000 events, 50,000 people), the file
opened lazily over HTTP Range. The machine reports 32 logical CPUs and was shared
with other jobs while this ran, so a single cell can be 20 percent off. Median of
5 timed runs after one warm-up, milliseconds; the engine runs in a Web Worker.

| Query | default | threaded, pool of 1 | 2 threads | 4 threads | 8 threads |
|---|---|---|---|---|---|
| `GROUP BY` / `COUNT` (97 groups) | 99 | 93 | 67 | 53 | 73 |
| `GROUP BY`, `SUM` / `AVG` | 396 | 408 | 266 | 251 | 306 |
| `COUNT(DISTINCT)` per group | 223 | 208 | 154 | 269 | 608 |
| join of 3 patterns + `GROUP BY` | 2,004 | 2,174 | 1,596 | 1,689 | 1,622 |
| `FILTER REGEX` + `GROUP BY` | 943 | 1,212 | 668 | 565 | 416 |
| `ORDER BY ... LIMIT 25` | 294 | 269 | 273 | 264 | 259 |
| `ORDER BY` deep `OFFSET` | 17,485 | 17,772 | 16,750 | 15,388 | 16,020 |
| `x:knows+` property path | 59 | 73 | 84 | 74 | 74 |
| reach, 2,000 seeds (in memory) | 9 | 15 | 11 | 13 | 10 |
| open + first query, 40 ms per request | 319 | 287 | 245 | 243 | 247 |

How to read it:

- Only the `GROUP BY` rows are split across threads; the `ORDER BY`, path and
  reach rows ran on one thread in every column, so their differences are noise
  or the cost of the threaded build itself (shared memory, atomics).
- **Grouped scans are faster with 2 threads, by 20 to 35 percent** on the plain
  aggregates, the join and `REGEX` (`COUNT` 99 to 67, `SUM` 396 to 266, the join
  2,004 to 1,596, `REGEX` 943 to 668). More threads help `COUNT` and `REGEX` a bit
  more and hurt `COUNT(DISTINCT)`, whose workers hand every row to one fold.
  Measured on bytes in memory (no network), 2 threads cut `COUNT` from 99 to 45
  and `SUM` from 429 to 262. That is a gain, not a multiple: these queries are short.
- A pool of one costs 0 to 20 percent over the default engine on the same query
  (the threaded build itself); the playground never runs it.
- Memory: the engine's linear memory ended at 472 to 488 MB for the threaded
  configurations against 382 MB for the default engine on this run, about a
  quarter more. The pool itself adds little (the figure is the same for 1 and 8
  threads); the rest is the allocator below. Each worker also holds its own stack
  and its own copy of the glue.
- Artifact size: the threaded `.wasm` is 7.4 MB against 6.2 MB for the default engine,
  plus about 145 KB of glue and a 4.6 KB worker.

### Why it used to be slower

An earlier build of this engine was slower with every added thread: the same
`COUNT` took 124 ms on one thread, 219 on two and 812 on four (bytes in memory). We measured where
the time went rather than guessing.

- **Not the network and not the block cache.** The same slowdown shows on bytes
  already in memory (`RETE_BENCH_PATH=mem`), where no read happens at all.
- **Not the pool or the slicing.** The allocation counts are the same on one, two and four
  threads (a counting allocator in the threaded build: 2.0 million allocations for
  the `COUNT` over a million rows, 4.3 million for `SUM`/`AVG`, 9.4 million for the
  join, about two to nine small blocks per row), and one thread of the threaded
  build is as fast as the default engine on `COUNT` and `SUM`.
- **The allocator.** With atomics, wasm32's allocator (dlmalloc) is one global
  lock, and a thread that finds it taken sleeps in `Atomics.wait`. Several
  million allocations from several threads queue on it. Replacing it with a
  small-block allocator that has a lock per thread's slot
  (`crates/rete-wasm/src/slot_alloc.rs`, the threaded build only) took the same
  in-memory `COUNT` to 100 ms on one thread, 45 on two and 51 on four, with
  everything else in the engine unchanged. That is the evidence: it is the lock.

What we did not try: fewer allocations per row in `rete-core` (the join still
allocates 9 million small blocks, and the single-thread engine would gain too: the
new allocator made one thread faster as well, 124 to 100 ms on `COUNT`, which
suggests the default engine would gain from a faster allocator; that was not
measured on the default build and not changed, since the default engine must not
get slower), a coarser
slice split, and a dedicated fetcher so a lazy remote scan reads its tiles ahead
without a synchronous XHR from each worker.

So: the threaded engine is correct and, on big grouped scans, 20 to 35 percent faster
at two threads, for about a quarter more memory; it does nothing for other queries,
and for short ones it can cost. It stays opt-in, and the playground ships with
**Settings, Threads** set to "Single thread". Try it on your own query before
keeping it on.

## Using it

**Build.** `bash scripts/build_wasm.sh` builds every browser artifact, including
the threaded one, in the dev image (`docker compose run --rm wasm`). It needs the
pinned nightly with `rust-src` (`scripts/wasm_nightly_pin.sh`), `-Z build-std`,
and a shared, imported, bounded memory (2 GiB). The threaded build alone is
`scripts/build_wasm_threads.sh`. Output: `docs/rete_wasm_threads.js`,
`docs/rete_wasm_threads_bg.wasm` and `docs/rete_wasm_threads_worker.js`, stamped
like the others in `docs/wasm-build.json`, and checked by the same CI parity step.
No `wasm-opt`: the image's Binaryen cannot parse a current nightly's module.

**In the playground.** Settings, Threads: "Threads, when the page allows". The
playground is isolated by default in Chrome, Edge and Firefox (its parallel range
reads need that, through `coi-serviceworker.js`, see below), so on those the
choice is enough; elsewhere `?parallel=1` asks for isolation on one visit.
Settings and the Diagnostics panel say which engine runs and why not, if it does
not. The thread count is automatic (the CPU's thread count, at most 2: in the
table below 2 threads beat the default engine on every grouped row, while 4 and 8
are slower on `COUNT(DISTINCT)`, and every extra worker costs a stack and a startup) or a
number you type.

**In the JS client**, inside a Web Worker on an isolated page:

```js
await init({ threads: "auto", threadsEngine: "/engine/rete_wasm_threads.js" });
engineInfo(); // { engine: "threads", threads: 4, reason: "..." }
```

It is browser-only. Node is not supported (`wasm-bindgen-rayon` targets
the browser's Worker model and we did not try it there), and the main thread is
refused because a pool cannot block it. Any refusal falls back to the bundled
engine and `engineInfo().reason` says why.

**Not in the npm package.** The publish job builds the package with the stable
toolchain, and the threaded engine needs the pinned nightly with `rust-src`
(`-Z build-std`). Adding a nightly build to the npm job would make the stable
package depend on it, and we could not run that job here to prove it. There is a
second reason: the engines in `docs/` are built without the `unicode-regex`
feature (it adds about 160 KB gzip), while the npm engine has it, so a threaded
engine taken from `docs/` answers a `REGEX` with `\w` or `\b` over non-ASCII text
differently from the npm engine it replaces. The package therefore leaves it
out. Copy the three files from `docs/` or from a release (`rete-wasm-<version>.tar.gz`
carries them under `docs/`) and mind that difference.

## Cross-origin isolation

`SharedArrayBuffer` exists only on a page served with both:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp      (or: credentialless)
```

What that breaks:

- Every cross-origin subresource has to opt in. With `require-corp` a
  cross-origin `fetch()` needs CORS (`Access-Control-Allow-Origin`); an `<img>`,
  `<script>` or worker script without CORS needs
  `Cross-Origin-Resource-Policy: cross-origin`. With `credentialless`, no-CORS
  requests go out without cookies instead, and need nothing.
- `COOP: same-origin` cuts the page off from cross-origin popups it opens, so
  OAuth popups and `window.opener` stop working.
- The cross-origin DuckDB-WASM and SQLite backends in the playground load worker
  scripts from a CDN. They work under `credentialless`, which is what the
  service worker sends.
- A `file://` page cannot be isolated at all.

**Our data host.** `curl -sI` on `https://data.graphplaza.com/...` (R2) answers
`Accept-Ranges: bytes`, `Access-Control-Allow-Origin: *` and
`Access-Control-Expose-Headers: Content-Range,Content-Length,Accept-Ranges,ETag`,
and the preflight allows `Range`. It sends no `Cross-Origin-Resource-Policy`.
Reading a `.rete` from there is a CORS `fetch`/XHR, so it loads under COEP
`require-corp` and `credentialless` alike; the harness checks exactly that
against a local server that behaves the same way. A file served without CORS
would not load under `require-corp`, isolated or not.

**`coi-serviceworker.js`** is how a static host that cannot set headers (GitHub
Pages, Hugging Face) gets isolated anyway. It registers a service worker that
re-serves the top-level page with COOP `same-origin` and COEP `credentialless`,
and the page reloads once. The playground loads it by default (its parallel range
reads use it), except in Safari, on iOS, in automated browsers, or when you turn
parallel reads off in Settings or with `?parallel=0`. The risks: a first load that reloads itself, a
service worker that outlives the experiment (the page offers a "deregister"
message and the landing page has a kill switch), caching that keeps an old page
(it revalidates every navigation to avoid that), and the COOP effects above. It
is **not enabled on the default playground**, and nothing here changes that.

**Making the default site isolated** would take three things: response headers on
the host (GitHub Pages cannot send them, so a host change, or the service worker
for everyone); dropping or isolating the CDN-hosted DuckDB and SQLite backends;
and a decision that a first-visit reload is acceptable. Given the measurements
above, we would not do it for threads. It stays an isolated route, which any
host that sets the two headers (or `?parallel=1`) already is.

## The check

`bash tests/gate/gate.sh --threads` (or `tests/gate/threads/run.sh`) is its own
tier and is not part of a full gate run. In Chromium it opens a lazily read
200,000-event graph on the default and the threaded engine and compares
the answers to the byte over a corpus of aggregates, `DISTINCT`, joins,
`OPTIONAL`, `EXISTS`, `UNION`, sub-selects, `HAVING`, `ORDER BY`, paths, `ASK`,
`CONSTRUCT` and deeply nested queries, read lazily, from bytes in memory and from
a local `File` (which must not fan out). It also checks the pool at several
sizes, streamed rows, `SERVICE` to an endpoint and to a second `.rete` (in a
grouped scan, on its own, in a `UNION`, in a sub-select, in memory and streamed),
a Cypher query through `cypher_to_sparql`, `reach` against `reach_parallel`, a file
built by each engine, a data host of another origin under COEP, and the plain page,
where the threaded engine must refuse to start. `--playground` adds the
playground's own choice (isolated, plain, setting off), a `SERVICE` query in each,
and that only the page that asked fetched a threaded file; `--bench` prints the
table above (`RETE_BENCH_PATH=mem` runs it on bytes in memory, which takes the
network and the block cache out; `RETE_BENCH_CASES=0,1,3` picks cases).
The allocator has its own unit tests, run natively: `cargo test -p rete-wasm --lib slot_alloc`.

Stable parallelism stays where it was proven: the native `parallel` feature
(`rete reach --parallel`, [Benchmarks](BENCHMARK.md)) and the offline
[playground](playground.html).
