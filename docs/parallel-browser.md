# Parallelism in the browser

rete has two browser engines. The default one is single-threaded, needs no
special server, and works from a `file://` page. The second one,
`docs/rete_wasm_threads.js`, is the same engine built with WebAssembly threads:
a pool of Web Workers over one shared memory, which splits grouped queries
(`GROUP BY` with `COUNT`, `SUM`, ...) into slices. It is opt-in, and today it is
**not faster**. This page says what it does, what it needs, and what we measured.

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
- A query run under a limit guard, and any query started from inside a pool
  worker.

The answers are the same either way. The harness below checks that, to the byte.

## What we measured

Chromium (headless, Playwright), a cross-origin-isolated page, a local server,
a graph of 5.15 million triples (1,000,000 events, 50,000 people), the file
opened lazily over HTTP Range. The machine reports 32 logical CPUs. Median of 3
timed runs after one warm-up, milliseconds; the engine runs in a Web Worker.

| Query | default | threaded, pool of 1 | 2 threads | 4 threads | 8 threads |
|---|---|---|---|---|---|
| `GROUP BY` / `COUNT` (97 groups) | 90 | 122 | 253 | 321 | 223 |
| `GROUP BY`, `SUM` / `AVG` | 414 | 494 | 486 | 1,825 | 3,329 |
| `COUNT(DISTINCT)` per group | 213 | 286 | 1,022 | 1,435 | 2,810 |
| join of 3 patterns + `GROUP BY` | 1,911 | 2,175 | 1,694 | 1,697 | 2,104 |
| `FILTER REGEX` + `GROUP BY` | 1,205 | 1,119 | 1,443 | 2,681 | 8,548 |
| `ORDER BY ... LIMIT 25` | 292 | 296 | 279 | 405 | 411 |
| `ORDER BY` deep `OFFSET` | 20,526 | 17,262 | 16,417 | 17,054 | 23,959 |
| `x:knows+` property path | 56 | 58 | 63 | 58 | 95 |
| reach, 2,000 seeds (in memory) | 10 | 10 | 16 | 9 | 12 |
| open + first query, 40 ms per request | 420 | 409 | 495 | 563 | 551 |

How to read it:

- Only the `GROUP BY` rows are split across threads; the `ORDER BY`, path and
  reach rows ran on one thread in every column, so their differences are noise
  or the cost of the threaded build itself (shared memory, atomic allocator).
- **No query got meaningfully faster.** The join gained about 11 percent at 2 and
  4 threads, and lost it at 8. Grouped scans got slower as threads were added,
  `REGEX` by a factor of seven at 8 threads. We have not found why; the likely
  suspect is the allocator, which every thread shares, and we have not proven it.
- A pool of one costs 0 to 30 percent over the default engine on the same query.
- Memory: the engine's linear memory ended at 382 to 397 MB for every
  configuration (the default: 414 MB), so the pool adds almost nothing to the
  heap. Each worker also holds its own stack and its own copy of the glue.
- Artifact size: the threaded `.wasm` is 7.05 MB (1.90 MB gzip) against 5.97 MB
  (1.84 MB gzip) for the default engine, plus 145 KB of glue and a 4.6 KB worker.

So the honest summary is: the threaded engine is correct and measured, and on
this workload it does not pay. It stays opt-in, and the playground ships with
**Settings, Threads** set to "Single thread". If you try it, count on a loss for
short queries and look at your own query before keeping it on. What would need
to change in `rete-core` for a real gain: the slice workers have to stop
contending on the shared allocator (per-thread arenas or fewer, larger
allocations), and a lazy remote scan has to read its tiles ahead from a
dedicated fetcher instead of a synchronous XHR from each worker.

## Using it

**Build.** `bash scripts/build_wasm.sh` builds every browser artifact, including
the threaded one, in the dev image (`docker compose run --rm wasm`). It needs the
pinned nightly with `rust-src` (`scripts/wasm_nightly_pin.sh`), `-Z build-std`,
and a shared, imported, bounded memory (2 GiB). The threaded build alone is
`scripts/build_wasm_threads.sh`. Output: `docs/rete_wasm_threads.js`,
`docs/rete_wasm_threads_bg.wasm` and `docs/rete_wasm_threads_worker.js`, stamped
like the others in `docs/wasm-build.json`, and checked by the same CI parity step.
No `wasm-opt`: the image's Binaryen cannot parse a current nightly's module.

**In the playground.** Open `playground.html?parallel=1` (that registers
`coi-serviceworker.js` and reloads once, see below), then Settings, Threads:
"Threads, when the page allows". Settings and the Diagnostics panel say which
engine runs and why not, if it does not. The thread count is automatic (the
CPU's thread count, at most 4: there was no gain beyond 2, and every extra
worker costs a stack and a startup) or a number you type.

**In the JS client**, inside a Web Worker on an isolated page:

```js
await init({ threads: "auto", threadsEngine: "/engine/rete_wasm_threads.js" });
engineInfo(); // { engine: "threads", threads: 4, reason: "..." }
```

It is browser-only. Node is not supported (`wasm-bindgen-rayon` targets
the browser's Worker model and we did not try it there), and the main thread is
refused because a pool cannot block it. Any refusal falls back to the bundled
engine and `engineInfo().reason` says why. The npm package does not bundle the
threaded build; copy the three files from `docs/` or the release assets.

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
  scripts from a CDN, which is why the default page is not isolated.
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
and the page reloads once. Today only `?parallel=1` loads it (the explorer's
parallel range reads use it). The risks: a first load that reloads itself, a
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
sizes, streamed rows, `reach` against `reach_parallel`, a file built by each
engine, a data host of another origin under COEP, and the plain page, where the
threaded engine must refuse to start. `--playground` adds the playground's own
choice (isolated, plain, setting off); `--bench` prints the table above.

Stable parallelism stays where it was proven: the native `parallel` feature
(`rete reach --parallel`, [Benchmarks](BENCHMARK.md)) and the offline
[playground](playground.html).
