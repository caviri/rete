# WASM & JavaScript API

`crates/rete-wasm` compiles the **same** engine (dictionary, permutation indexes,
SPARQL, zstd decode) to WebAssembly, so a web page queries a `.rete` file
client-side with no server. `web/index.html` is a working serverless explorer.

## Build

```sh
docker compose build wasm
docker compose run --rm wasm
```

This runs `scripts/build_wasm.sh`: it builds `web/pkg`, `web/pkg-nomodules`, and
`web/pkg-nomodules-async` from one checkout, regenerates the playground and
the self-contained [Yasgui IDE](yasgui-guide.md) (`docs/yasgui.html`), and
writes [wasm-build.json](wasm-build.json) with the source revision, pinned tool
versions, sizes, and SHA-256 digests. The gitignored embedded `.rete` datasets
listed in `scripts/build_playground.py` must already be staged under `web/`.

When the checkout is a Windows Git worktree mounted into Linux, pass the
revision because the worktree's host `.git` indirection is not visible:

```sh
docker compose run --rm -e RETE_SOURCE_REVISION=$(git rev-parse HEAD) wasm
```

The image carries Binaryen v108 for the Asyncify transform. That version
corrupts modern wasm-bindgen extern-reference tables, so regular `web` and
`no-modules` builds deliberately use `wasm-pack --no-opt`; Rust's release
profile still optimizes them. The Asyncify build disables reference types
before its explicit, pinned Binaryen transform.

zstd's C encoder isn't used on wasm; decoding uses the pure-Rust `ruzstd`, so the
browser reads compressed files fine. `rete-wasm` depends on `rete-core` with
`--no-default-features`.

In these packages, SPARQL `REGEX` classes are ASCII-only. `rete-wasm` keeps the
small `regex-lite` engine by default, whose `\b`, `\w`, `\d` and `(?i)` know
only ASCII, because the Unicode engine adds about 162 KB gzipped to a module
every playground visitor downloads. The npm package `rete-graph` (and the
Claude Desktop extension built on it) is compiled with `--features
unicode-regex` and answers like the CLI. The table is in
[SPARQL support](sparql.md).

## Stable JS API

The 1.0 stable surface is `Graph`, `RemoteGraph`, `build`, `query`,
`query_sparql`, `header_ranges`, `summary_overview`, and the validation and
reasoning functions documented below. `reach_parallel` and the `threads`
feature are experimental; the Asyncify artifact is an alternative transport,
not a different graph/query API.

Functions take file bytes as `Uint8Array` and return JSON strings. Every
Rete-owned JSON **object** envelope includes `"schemaVersion": 1`; compatibility
functions that return a bare array (`graph_names`, `query_triples`,
`query_sparql`, searches, communities, and reachability) remain arrays.
Binding failures throw JavaScript `Error` objects rather than strings.

| Function | Returns |
|---|---|
| `info(bytes)` | `{ schemaVersion, quads, terms, pyramidLevels, namedGraphs }` |
| `graph_names(bytes)` | array of named-graph IRIs |
| `query_triples(bytes, s?, p?, o?)` | `[[s,p,o], …]` (omit a position for a wildcard) |
| `why_triples(bytes, s?, p?, o?)` | `{ pattern, resultCount, results:[{ terms, ids, provenance }] }` for triple-pattern provenance |
| `query_sparql(bytes, query)` | SELECT-only compatibility wrapper; array of solution objects `{ var: value, ... }` |
| `prefix_search(bytes, prefix, limit)` | label-prefix autocomplete from the label index: `[{ label, subject }]` (no literal scan) |
| `text_search(bytes, words, prefix, limit)` | full-text (`--text-index`) word/AND search: `[{ subject }]`; `words` is a JSON array string, `prefix` an optional token-prefix |
| `schema(bytes)` | `{ classes: [["<iri>",count]], relations: [["s","p","o",count]] }` |
| `shacl(bytes, shapes, graph?, format?)` | SHACL Core validation against Turtle `shapes`; report as text/json/ttl per `format` |
| `file_layout(bytes)` | the physical section map (offsets/lengths of header, dictionary, index, pyramid, …) behind the playground's layout view |
| `header_ranges(headerBytes)` | `{ schemaVersion, dictOffset, dictLen, pyramidOffset, pyramidLen, indexOffset, indexLen }` |
| `summary_overview(bytes)` | `{ schemaVersion, round, communities, predicateTotals: [["<iri>",count]] }` |
| `progressive_query(bytes, query)` | SELECT/ASK envelope for summary-safe COUNT/ASK shapes, plus `progressive` metadata |
| `query(bytes, query, format)` | any SPARQL form, tagged by `kind` (see below) |
| `cypher_to_sparql(query, names)` | the SPARQL `SELECT` string for a read-only [Cypher subset](compatibility.md#could-it-speak-cypher-too) query; reads no file. `names` is a JSON string: `"{}"` or `{"base":"http://ex/"}` maps a bare name `X` to `<base + X>`, and `{"classes":[…],"predicates":[…],"labels":{iri:label},"typePredicate":iri}` looks names up in a schema, as the playground's Cypher tab does. A query outside the subset, or a name that matches nothing or more than one term, throws an `Error` whose message starts with `Cypher error:` |
| `gql_to_sparql(query, names)` | the SPARQL `SELECT` string for a read-only [GQL](gql.md) query; reads no file. `names` is the JSON `cypher_to_sparql` takes (`{"classes":[…],"predicates":[…],"labels":{iri:label},"typePredicate":iri}`), and a name is looked up by the same routine, so it means the same in both. A query GQL does not read, or a name that matches nothing or more than one term, throws an `Error` whose message starts with `GQL`. With a file in hand, `new Graph(bytes).gql_to_sparql(query)` (and `RemoteGraph`) read the names from the file itself |
| `communities(bytes, round?)` | `[{ community, size, triples }, …]` (Louvain decomposition) |
| `query_communities(bytes, query, round?)` | a SELECT evaluated with the community-split strategy (stars per community, global joins — exact rows), plus `communities: [{ community, subjects, rows }]` |
| `pyramid_tree(bytes)` | the full community pyramid: per dendrogram round, every community's node/triple counts and its parent at the next-coarser round |
| `reach(bytes, predicate, seeds, reverse)` | `[{ seed, count, reached:["<iri>",…] }, …]` (serial transitive reach) |
| `build(text, format)` | a complete `.rete` file image (`Uint8Array`) built from RDF text |
| `sparql_url(url, query, format)` | **worker-only**: the `query` envelope evaluated against a remote URL via lazy HTTP range reads, plus `remote: { fileLength, bytes, requests }` |
| `why_url(url, s?, p?, o?)` | **worker-only**: triple-pattern provenance over a remote URL (`why_triples` lazily), plus `remote:{…}` |
| `reach_url(url, predicate, seeds, reverse)` | **worker-only**: transitive reachability over a remote URL, faulting only the traversed tiles, plus `remote:{…}` |
| `schema_url(url)` | **worker-only**: the Schema view (`classes`/`relations`) from a remote file's schema pyramid, plus `remote:{…}` |
| `shacl_url(url, shapes, format?)` | **worker-only**: lazy SHACL — validates the remote default graph, range-reading only each shape's targets, plus `remote:{…}` |
| `shacl_construct_url(url, shapes, construct)` | **worker-only**: SHACL over just the subgraph a CONSTRUCT selects (only its tiles fetched), plus `remote:{…}` |
| `new Graph(bytes)` → `.query`, `.query_reasoned`, `.query_opts`, `.query_rows`, `.query_triples`, `.prefix_search`, `.text_search`, `.why_triples`, `.schema`, `.reach`, `.shacl`, `.reason`, `.query_communities`, `.pyramid_tree`, `.file_layout`, `.info`, `.graph_names` | a file opened **once** and kept resident in memory, so repeated calls reuse the decoded dictionary/index — the stateful local mirror of the free functions |
| `new RemoteGraph(url)` → `.query(query, format)`, `.query_reasoned`, `.query_opts`, `.query_rows`, `.prefix_search`, `.text_search`, `.stats()`, `.content_hash()` | **worker-only**: a remote URL opened **once** and kept resident, so repeated queries reuse the block cache + faulted tiles + decoded dictionary (see [Caching remote reads](#caching-remote-reads)) |
| `Graph.query_rows(query, reason, union_default)` / `RemoteGraph.query_rows(…)` → `QueryRows` | a SELECT run to a **result handle**: the rows stay dictionary ids. `.len()` is the exact row count, `.vars()` the variables (JSON array), `.page(offset, limit)` the envelope of `query` for that window (`kind`, `vars`, `rows`, plus `offset`, `total`, and `warnings` when there are any), decoded as one batch of dictionary reads. `query` decodes every term of every row first: a first page of 25 rows of a 653,639-row result costs 181 MB of dictionary over the network, through a handle 0.2 MB. An `ORDER BY` still decodes its sort keys for every row. SELECT only (anything else throws); `.free()` it when done. In the Asyncify build the driven calls are `reteQueryRowsRemote(g, query, reason, union)` and `reteRowsPageRemote(h, offset, limit)` |
| `Graph.query_rows_stream(query, reason, union_default, on_rows, wanted, every_ms)` / `RemoteGraph.query_rows_stream(…)` → `QueryRows` | as `query_rows`, and while the query runs `on_rows(json)` gets its first `wanted` rows decoded (the envelope of `page`, plus `total`, the rows found so far, and `"partial": true`), in batches that double or come `every_ms` apart, then the count alone. Never called by a query with an aggregate or `ORDER BY`, which has no row before its end. `on_rows` must not call back into the graph. In the Asyncify build the driven call is `reteQueryRowsStreamRemote(g, query, reason, union, on_rows, wanted, every_ms)`; `on_rows` runs once per batch however often the query suspends |
| `reason(bytes, graph?)` | OWL RL / RDFS coherence over an in-memory graph: `{ kind:"reasoning", coherent, inferredCount, inconsistencies:[{kind,detail}] }` |
| `check_schema(bytes)` | index-free Tier-0 schema coherence: `{ kind:"schemaCoherence", coherent, schemaPoints:[{kind,detail}], readsIndex:false }` |
| `check_schema_url(url)` | **worker-only**: Tier-0 schema coherence over a remote URL from ~2–3 ranges (header + dictionary + pyramid-meta, never the triple index), plus `remote:{…}` |
| `reason_construct_url(url, construct)` | **worker-only**: Tier-1 *selective* coherence — reason over just the subgraph a CONSTRUCT selects (only its tiles are fetched), plus `remote:{…}` |
| `reason_url(url, graph?)` | **worker-only**: Tier-2 *full* coherence over a remote URL (materializes the whole graph), plus `remote:{…}` |
| `register_local_file(url, blob)` / `forget_local_file(url)` | **worker-only**: map a `rete-local:…` address onto a `File`/`Blob`, so every `*_url` entry point above reads it lazily — see [Local files, read lazily](#local-files-read-lazily) |

### Local files, read lazily

A `File` the user picked can be range-read exactly like a URL. Register the blob
under an address whose scheme is `rete-local:`, then pass that address to any
`*_url` function or to `new RemoteGraph(…)`:

```js
// inside a Web Worker (register_local_file's reads use FileReaderSync)
wasm_bindgen.register_local_file("rete-local:1/graph.rete", file);
const g = new wasm_bindgen.RemoteGraph("rete-local:1/graph.rete");
JSON.parse(g.query("SELECT ?p ?o WHERE { <…/s42> ?p ?o }", "table"));
g.stats();   // {fileLength, bytes, requests} — how little was actually read
```

It is the same reader as the HTTP one with a different bottom transport:
`Blob.slice()` + a synchronous `FileReaderSync` instead of a ranged `GET`. The
header-window cache, range batching, block cache and polyglot detection all
apply unchanged, and `stats()` counts blob reads the way it counts requests.

Three things follow from that, and all three matter:

- **Worker-only**, like every other lazy read here — `FileReaderSync` does not
  exist on the main thread.
- **Both engine builds work.** A local read never suspends, so the asyncify
  variant never routes it through `env.rete_fetch_ranges`.
- **A registration belongs to one wasm instance.** Rebuild the worker (an engine
  switch, a trap, a memory reclaim) and the map starts empty — re-register the
  same address before opening again.

`register_local_file` rejects an address that does not begin with `rete-local:`,
so an ordinary URL can never be silently answered from a blob.

Below ~128 MB the playground still reads a local file whole: that path is faster
when the query touches everything, and the tabs needing a resident graph
(Explore, Map, Build) depend on it. Above it, the whole-file read is what kills
the tab, so lazy is the default. Override with
`localStorage.localLazyAboveMB` (`0` forces lazy for every local file) — the
browser's counterpart to the CLI's `RETE_LOCAL_LAZY_ABOVE_MB`.

`query` runs SELECT / ASK / CONSTRUCT / DESCRIBE via `eval_query` and returns a
single JSON envelope with a `kind` field:

- SELECT → `{ "schemaVersion":1, "kind":"select", "vars":[…], "rows":[ {var:value,…} ] }`
- ASK → `{ "schemaVersion":1, "kind":"ask", "boolean": true|false }`
- CONSTRUCT/DESCRIBE → `{ "schemaVersion":1, "kind":"construct", "format":"ttl"|"jsonld", "text":"…" }`
  when `format` is `"ttl"`/`"jsonld"`, else
  `{ "schemaVersion":1, "kind":"construct", "triples":[[s,p,o],…] }`.

A **quoted triple** in a CONSTRUCT result is written the way
[`rete export`](cli.md#rete-export-file---format-nqttltrigjsonldhdt---graph-g---subject-s---predicate-p---object-o---sanitize-iris---no-prefixes---quoted-triple-syntax-rdf12rdf-star---compress-nonezstdgzip---compress-level-n---in-memory---key-file---allow-sealed)
writes it. `"ttl"` uses the RDF 1.2 triple term `<<( s p o )>>`, which current
Turtle 1.2 parsers read. They would read the stored `<< s p o >>` as a reifier,
a different graph. `"ttl;quotedTripleSyntax=rdf-star"` keeps the stored
RDF-star token `<<s p o>>`, the counterpart of `--quoted-triple-syntax
rdf-star`. RDF 1.2 allows a triple term in object position only, so under the
default a quoted triple used as a subject makes the query fail by name, rather
than write Turtle that no parser accepts. `"jsonld"` has no term kind for a
quoted triple and refuses a result holding one, as `--format jsonld` does. A
result with no quoted triple is written byte-for-byte as before. The `"table"`
form lists every term as stored.

`Graph.query_reasoned(query, format)` is `query` with OWL 2 QL entailment on
(see [Reasoning](reasoning.md)); `Graph.query_opts(query, format, reason,
union)` — and the same two methods on `RemoteGraph` — makes both opt-in
evaluation toggles explicit: `reason` is the entailment switch, `union` the
non-standard [union default graph](sparql.md#union-default-graph) mode, where
a pattern outside `GRAPH` matches the merge of the default graph and every
named graph. Both default to off, and plain `query` never applies either. One
cost to know: on a file with a quad index the union is read in place, a few tiles
for a selective query; on any other layout, a union query on a `RemoteGraph` may
fault the index tiles of **every** named graph the merge touches (the
empty-default + single-named-graph shape stays a zero-copy borrow), so the
merge is strictly per-query opt-in.

`communities` recomputes the Louvain community decomposition (optionally at a
given dendrogram `round`) and returns per-community member and triple counts —
the data behind the playground's "split by community" view.

`reach` computes multi-source transitive reachability over one `predicate`.
`seeds` is a JSON array string of seed IRI tokens (e.g. `'["<http://ex/app>"]'`);
a single bare IRI is also accepted. With `reverse=true` it traverses edges
backward ("who reaches the seed?" — impact analysis). It returns one entry per
seed in input order: `{ seed, count, reached }`, or `{ seed, error }` for a seed
not in the graph (so one unknown seed never fails the whole call). It runs
**serially** — the browser engine is single-threaded; the native CLI's
`rete reach --parallel` fans one task per seed for a real speedup.

`build` is the ingest path in reverse direction from everything above: it takes
RDF *text* (`format`: `"nt"` N-Triples, `"nq"` N-Quads — named graphs become a
dataset — or `"ttl"` Turtle) and assembles a complete `.rete` file image in the
browser: dictionary, permutation indexes, and the community pyramid. The bytes
it returns are immediately queryable by every other function, and downloadable
as a file. One caveat: the wasm engine ships only the pure-Rust zstd *decoder*,
so in-browser builds write uncompressed sections (codec `NONE`) — every reader
accepts them, but `rete build` produces a smaller file from the same input.
This powers the playground's **Build** tab.

`build` also takes `"trig"`. Turtle and TriG are read as **RDF 1.2** (`<<( s p o )>>`
triple terms, `<< s p o >>` reifiers, `{| … |}` annotations, `"…"@lang--dir`
literals) since 0.8.0. For a file written for RDF-star, where `<< s p o >>` is a
quoted triple, call `build_with_card_syntax(text, format, cardJson, "rdf-star")`,
the browser half of `rete build --quoted-triple-syntax`; under `"rdf12"` or `""`
it is byte-identical to `build_with_card`. `reifier_notice(text)` says whether a
text uses `<< s p o >>` with no `VERSION` directive, which is the case worth
warning about. N-Triples and N-Quads read both spellings either way.

`build_with_card_syntax` and `build_bytes` take an optional fifth argument,
`blobs`, which is `rete build --blobs[=MIN]`: `true` for the 16 KiB default, a
number for MIN, left out for no blob section.

They take a sixth, `seal_key` (64 hex characters), which is `rete build --seal-key`, or the JSON of a
plan `{"keys": {"0": hex, "1": hex}, "predicates": {iri: slot}, "base64": 0}` to seal chosen predicates
under several keys. The `Graph` and
`RemoteGraph` constructors take an optional `keys` array of seal keys as their last argument: the
keys belong to that handle, and a sealed item that does not open makes the query, page or dump
that reads it throw, naming the item. See [Sealed values](sealed.md).

`Graph` and `RemoteGraph` also take `identity` (an array of `AGE-SECRET-KEY-1...` strings) and
`passphrase` as their third and fourth arguments, to open an age-encrypted `.rete.age`
([Encrypted files](encrypted-files.md)). A `RemoteGraph` decrypts the chunks it fetches, below
the block cache, and an engine opens scrypt work factors up to 2^20. The identities are used for
that open alone. The persistent range caches (the playground's and the landing page's) store what
the network returned, which is ciphertext; the landing page's does not keep an age file at all.

`sparql_url` runs full SPARQL against a **remote `.rete` URL without
downloading it**: it reads the header, the dictionary chunk directories and
index tile directories, then faults in only the dictionary chunks and index
tiles the query touches — and full scans coalesce adjacent tiles into batched
range reads, so even `?s ?p ?o` costs a handful of requests, not one per
tile. The result envelope is the same as `query`, plus a `remote` object
reporting exactly how little of the file was fetched.

The design constraint, honestly: the engine is synchronous, and wasm cannot
block on `fetch`. Instead of an async engine refactor, the byte-range reads
use **synchronous XHR — which browsers permit only inside Web Workers**. So
call `sparql_url` from a worker (see `web/sparql-url-worker.js` and the
"Remote SPARQL" section of the demo page); on the main thread the browser
throws. The host must answer `Range` requests with `206 Partial Content`
and send CORS headers when cross-origin. A range fetch that fails mid-query
is an error — never a silently incomplete result.

**The length probe needs no exposed header.** It is one ranged `GET` of the
first KiB: a `.rete` header's section directory fixes the file length, and a
4-byte read of the closing `RETE` footer confirms it, unless a readable
`Content-Range` already agrees. That matters because a browser sees
`Content-Range` only when the host lists it in
`Access-Control-Expose-Headers`, and some hosts do not: Zenodo's file API
(`…/api/records/<id>/files/<name>/content`) answers `206` with
`Access-Control-Allow-Origin: *` but exposes only `Content-Type`, `ETag`,
`Link` and its rate-limit headers, and GitHub Pages sends no expose list at
all. `HEAD`'s `Content-Length` is always readable, but it can be the size of a
compressed representation (GitHub Pages HEADs a 71 MB `.rete` as its 58 MB
gzip, #95), so it is only the fallback for a resource that is not a plain
`.rete` (a polyglot page). The opt-in persistent range cache below takes its
total from `HEAD` in the same situation.

**A host that ignores `Range`** answers with `200` and the whole file. Both
engines treat that body as the file: up to 256 MiB it is kept and every later
read is a slice of it (the file then behaves like an in-memory one, downloaded
once per open, and the whole download is counted in the bytes the result line
reports), and a bigger one is refused with a message that names the cause,
without retrying the download. The body is never taken for the range
that was asked for. (Chromium can hide this case for a cacheable body, by
answering later range requests from its HTTP cache as `206`; a `no-store`
host cannot be hidden that way, which is what
`tests/gate/checks/check_zenodo_host.mjs` serves.)

## Caching remote reads

Range reads are **cached**, so re-running or refining a query on a remote dataset
re-fetches almost nothing. Two layers:

- **Within a query — a block cache.** The lazy reader wraps the raw HTTP-range
  backend in a `BlockCacheReader`: every read is served from a 64 KiB aligned
  block, fetched once and kept. A query's scattered tile reads that fall in the
  same block cost a single fetch (and a multi-range host coalesces the block
  fetches further). This works over any single-range backend — S3, a CDN — not
  just a multi-range gateway.
- **Across queries — a resident session.** `RemoteGraph` opens a URL once and
  keeps the `Rete` resident, so the block cache **and** the faulted index tiles
  **and** the decoded dictionary chunks all survive between queries. The
  playground's worker holds one `RemoteGraph` per URL, so exploring a remote
  dataset — refining a filter, paging entity tables, re-running — reuses
  everything already fetched: a fully cached re-run fetches **0 bytes**, and the
  result line shows *"0 new bytes, all served from this session's cache"* with
  the cache's size. (The free `sparql_url`
  opens a fresh file each call, so it gets only the within-query block cache —
  use `RemoteGraph` for cross-query reuse.)

`RemoteGraph.stats()` returns the session's cumulative `{ schemaVersion,
fileLength, bytes, requests, base, serviceBytes, serviceRequests }`; the worker
diffs successive calls to report one query's physical traffic versus the running
session total. `serviceBytes` and `serviceRequests` are what the `.rete` files
named in `SERVICE` blocks have read, kept apart from the graph's own `bytes` and
`requests`.

- **Across reloads and sessions — an opt-in persistent range cache.** The
  playground's **Settings → Persist fetched ranges across reloads** toggle installs
  a tiny `XMLHttpRequest` shim in each engine worker that mirrors fetched bytes
  into IndexedDB in 1 MiB blocks (keyed by the file's origin + path) and warms them
  back on the next load — so a reload re-fetches nothing already held, and the
  cache survives browser sessions until cleared. Settings shows a **per-file
  breakdown** — each cached `.rete` with how much of it is held (e.g. *16 MB /
  1.04 GB · 1.6%*) and a fill bar — plus per-file and global **Clear**. It is off
  by default, so the default read path is byte-identical with the shim absent.
- **Whole-file cache mode — one download, then local.** Choosing **Cache** for a
  catalog dataset downloads that complete `.rete` once and stores it in the
  playground's IndexedDB whole-file store. Queries open those bytes in memory;
  reloads and later browser sessions reuse the stored file with zero network
  reads. The entry appears under **Settings → Whole-file caches**, where it can be
  removed. If IndexedDB is unavailable or quota is exhausted, the current page
  still uses its in-memory copy, but a later reload must download it again.

**Host CORS, in practice.** Range-querying from the browser needs a host that
serves the bytes *directly* to a cross-origin browser request. A plain static
server with CORS works; an S3/R2/GCS bucket with CORS works; same-origin always
works. What does **not** work is Hugging Face's `buckets/.../resolve` endpoint:
it returns `405` to a cross-origin browser `GET` even though it serves the
`rete` CLI fine (the CLI sends no `Origin`). The bytes themselves are reachable
— the resolved signed CDN URL answers `206` to the browser — but the `resolve`
hop refuses browser requests, so the lazy backends can't follow it. A client
should probe its data URL on load and surface a clear banner when the
host isn't browser-reachable; point at a CORS-enabled direct host to light up
the remote backends.

**Production catalog contract.** Playground datasets are served directly from
`https://data.graphplaza.com` (Cloudflare R2), one folder per dataset, without a
redirect or token. Every published `.rete` must use stable format generation 1
(header byte `0x05`) and expose `Content-Range`, `Content-Length`,
`Accept-Ranges`, and `ETag` to CORS callers. `web/datasets.lock.json` pins each
catalog object's size, content hash, and format byte. Run
`uv run python scripts/check_dataset_catalog.py --all` before a release to probe
all URLs with a browser-style Range request and verify the lock.

**Parallel range reads.** Sequential synchronous XHR serialises a
query's round trips. With cross-origin isolation the explorer can read the
faulted ranges in parallel: a pool of fetch workers pulls them (each a
synchronous XHR, parallel across the pool) into a `SharedArrayBuffer`,
`Atomics`-coordinated, and the engine blocks until they land — `read_at` falls
back to sequential when isolation is unavailable, so there is never a
regression. Static hosts don't send COOP/COEP, so a bundled
`coi-serviceworker.js` injects the headers and the page reloads once. It is
on by default except in Safari (no COEP `credentialless`) and in automated
browsers; turning it off in Settings is remembered, and `?parallel=0` or
`?parallel=1` decides for one visit. The CDN-loaded DuckDB-Wasm and SQLite
backends (the SQL tab, Explore) work under it.

**Threaded engine (opt-in, same switch).** On an isolated page the playground
can run a second engine build, `docs/rete_wasm_threads*`, which cuts a grouped
query (`GROUP BY` / `COUNT` / `SUM` ...) into slices over a pool of Web Workers
that share one memory. It is **off by default**: it helps big grouped scans and
does nothing for other queries. Turn it on in **Settings, Threads**; where the page is not
isolated or the browser has no `SharedArrayBuffer`, the ordinary engine runs
anyway and Settings says which engine it is and why. Nothing is
different on the default page. What it gains and costs, with numbers:
[Parallelism in the browser](parallel-browser.md).

`why_triples` exposes the same result-provenance path as `rete why`. It resolves
the optional triple pattern through `Rete::query_with_provenance` and returns
browser-style camelCase fields: `resultCount`, `matchedPattern`,
`indexPermutation`, `indexSection`, `dictionaryRange`, `indexRange`,
`indexSectionRange`, and `pyramidRange`. `indexRange` is the full permutation
container; `indexSectionRange` is the selected permutation payload inside it.
Tile provenance reports the physical tile holding each match —
`{ "available": true, "id": "SPO/3", "range": { … } }`.

What the session keeps is bounded: a remote file is opened with a memory budget
of 1024 MiB, shared between the block cache, the decoded tiles and the decoded
dictionary chunks. Past it the least recently used entries are dropped and read
again when a query touches them, so a long session stays inside the 4 GiB a
wasm heap can hold. `set_memory_budget_mb(n)`, called before a file is opened,
changes the budget, and `0` removes it.

## Limits {#limits}

A tab that fetches 500 MB, or holds fifty million rows in a join, dies with no
message. A query can carry four limits instead, the same four `rete sparql` has
([Query limits](sparql.md#limits)), and a query that passes one stops with an
error that names it. The browser build cannot unwind, so the engine *marks* the
query stopped and every scan, build loop and request ends; what it had is thrown
away, and the error is returned in its place, never a part of the answer.

| Option | Counts | Error's `budget` |
| --- | --- | --- |
| `maxRowsHeld` | rows one intermediate relation holds: a join's build side, a sort, a `DISTINCT` set, the groups of an aggregate | `"maxRowsHeld"` |
| `maxFetchBytes` | bytes the query fetched from the file | `"maxFetchBytes"` |
| `timeoutMs` | milliseconds since the query began | `"timeoutMs"` |
| `maxResultRows` | rows of the final answer | `"maxResultRows"` |

They are the last argument of `query_opts`, `query_rows`, `query_rows_stream` and
`query_partition` on both `Graph` and `RemoteGraph`, as a JSON object
(`'{"maxFetchBytes": 268435456, "timeoutMs": 60000}'`), a `"limits"` member of the
options of `edges`, `edge_chunks`, `csr` and `query_edges`, and the last
argument of `node_terms`. The failure is a thrown `Error` named
`BudgetExceededError` with `budget`, `limit` and `reached`; the
[JavaScript client](javascript.md#limits) wraps this as `limits:` and
`BudgetExceededError`. A time limit reads `Date.now()`, which the build installs the first
time a limit is set. The checks run per batch, so the amount reached can pass the
limit a little. A file of up to 8 MiB is fetched whole when it is opened (before
any query), so the fetch limit is about what a query reads past that.

**In the playground** they are in Settings, under Limits, **on by default**:
512 MB fetched, 5,000,000 rows held and 1,000,000 result rows, and no time limit;
type a number into a box (the time one included) to set it, empty a box for no
limit on that one, or turn them all off. They apply to the
editor, to the Cypher tab, to federated sources and to the agent tools
(`get_settings` shows them, `set_settings` changes them, and a stopped
`run_sparql` says so). A stopped query shows which limit it was, what it reached,
and a button that opens the limits; the page, the worker and the file's cache are
as they were, and Cancel and Esc work as before.

**Limits and the threaded engine.** Limits do not turn threads off. On the
opt-in [threaded engine](parallel-browser.md#limits-and-threads) a grouped query
still runs on the pool, and every worker counts against the same limits: the bytes
they fetch add up, the rows they hold are summed over the threads (so the rows
limit is the query's, not each worker's), and a limit spent on any of them stops
all of them and gives the one error.

Why these numbers. The catalog's own examples were run over HTTP from the
command line (323 examples, a sample of 90 datasets): the median fetches 1.9 MB,
the 99th percentile 111 MB and the largest 143 MB, so 512 MB leaves 3.5 times
room over every one and stops a scan of a multi-gigabyte file at a fraction of
it. Rows held follow the memory a tab has: a row costs about 100 to 200 bytes, so
5 million is some 0.5 to 1 GB beside the 1 GiB cache budget above, inside what a
desktop wasm heap holds; the heaviest 62 examples, rerun under these limits,
were stopped by none of them: 55 finished, and the other seven were still
running at the test's 100 s cap without having reached one (the result is capped
at a million rows because the page decodes every row of one). There is no time
limit by default. Those seven ran past 90 s from the command line and a browser
is several times slower, so any default short of many minutes would stop the
catalog's own examples; in a worker **Cancel** ends a long query, and the one query that Cancel
cannot interrupt, on a graph held in the page itself, is caught by the rows it
holds long before the clock matters. Set `timeoutMs` where a limit on time is what
you want.

### Minimal example

```js
import init, { info, query_sparql } from "./pkg/rete_wasm.js";
await init();
const bytes = new Uint8Array(await (await fetch("/data.rete")).arrayBuffer());
console.log(JSON.parse(info(bytes)));
const rows = JSON.parse(query_sparql(bytes,
  `PREFIX e: <http://ex/> SELECT ?y WHERE { e:Alice e:knows ?y }`));
```

## Progressive loading (overview without the index)

<img src="img/progressive-fetch.svg" alt="The overview-first path: a client makes three byte-range reads — the 1024-byte header at bytes 0 to 1023, then the dictionary, then the pyramid summary — and computes the coarse community graph without ever fetching the permutation indexes. Drawn to scale on the published davidrumsey.rete, 74.8 MB: the three reads total 17.4 MB, 23.3 percent of the file, while the permutation indexes alone are 42.6 MB, 56.9 percent, and are never requested. The share depends on how large the dictionary is relative to the rest of the file.">

*Three small range requests — header + dictionary + summary — build the coarse graph. On the published `davidrumsey.rete` that is 17.4 MB of 74.8 MB (23.3%); the 42.6 MB of permutation indexes are never downloaded.*

`header_ranges` + `summary_overview` implement the "overview first" path in the
browser: read the 1 KB header (bytes `0..1024`), learn where the dictionary and
pyramid summary live, range-fetch **only those**, and compute the coarse graph —
the large triple index is never downloaded.

```js
import init, { header_ranges, summary_overview } from "./pkg/rete_wasm.js";
await init();

const range = async (off, len) => new Uint8Array(await (await fetch(url, {
  headers: { Range: `bytes=${off}-${off + len - 1}` }
})).arrayBuffer());

const total  = +(await fetch(url, { method: "HEAD" })).headers.get("content-length");
const header = await range(0, 1024);
const r      = JSON.parse(header_ranges(header));

const buf = new Uint8Array(total);                 // index region left zero
buf.set(header, 0);
buf.set(await range(r.dictOffset, r.dictLen), r.dictOffset);
buf.set(await range(r.pyramidOffset, r.pyramidLen), r.pyramidOffset);

const overview = JSON.parse(summary_overview(buf)); // index never fetched
```

This is the same path as `rete summary-url` natively. It's verified end-to-end in
`rete-wasm`'s Node test: with the index region zero-filled, the overview still
computes — 3 ranges, and 23.3 % of the file on `davidrumsey.rete`.

`progressive_query` uses the same summary-only path for query answering. It is
intentionally conservative and returns an error unless the query is exactly one
of these shapes:

- `SELECT (COUNT(*) AS ?n) WHERE { ?s <predicate> ?o }`
- `SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }`
- `SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p`
- `SELECT DISTINCT ?p WHERE { ?s ?p ?o }`
- `SELECT (COUNT(DISTINCT ?p) AS ?n) WHERE { ?s ?p ?o }`
- `ASK { ?s ?p ?o }`
- `ASK { ?s <predicate> ?o }`

Successful responses reuse the normal `query` envelopes and add
`progressive`, for example:

```json
{
  "schemaVersion": 1,
  "kind": "select",
  "vars": ["n"],
  "rows": [{ "n": "\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>" }],
  "progressive": {
    "stage": "summary",
    "exact": true,
    "readsIndex": false,
    "queryShape": "predicate_count",
    "bytes": 9182,
    "requests": 3,
    "fileBytes": 37210
  }
}
```

## The demo page / playground

`docs/playground.html` is the static console build. It is generated from
`web/playground.template.html` plus the source fragments in
`web/playground-src/`, then inlines the no-modules WASM glue, WASM bytes, and
bundled `.rete` datasets. It opens directly from `file://`, defaults to SPARQL,
and keeps SHACL, reachability, schema, and provenance modes available without a
runtime server or bundler. The WASM initializer receives embedded bytes; the
generator removes wasm-bindgen's URL/fetch fallback so app boot cannot silently
go to the network.

Beyond the bundled datasets it also opens **remote** `.rete` files lazily over
HTTP range (a 120 MB / 1 GB graph stays interactive because only the touched
tiles cross the wire), caches those reads across queries (above), and federates a
query across **several** sources via the SPARQL console's **+ Add source** button
— see [Federated queries](federation.md#in-the-playground).

### Rich result cells and focused cards

Every Table column and Card field has the same explicit render-type menu. In
addition to Auto, Text, Link, Button, Image, IIIF, PDF viewer, Map, 3D, Audio,
Video, Spin, and Number, two opt-in types handle values that Auto deliberately
does not guess:

- **Page preview** lazily embeds a desktop-shaped thumbnail as the cell nears
  the viewport. The iframe uses `sandbox="allow-scripts"` and
  `referrerpolicy="no-referrer"`; it cannot gain same-origin access or navigate
  the parent. A site's `X-Frame-Options` or CSP `frame-ancestors` policy can
  still block it, so the cell always retains an **Open page ↗** link.
- **Markdown** renders an RDF literal as headings, paragraphs, lists,
  blockquotes, emphasis, links, and inline/fenced code. Raw HTML remains escaped,
  and only `http:`, `https:`, and `mailto:` links become anchors. The RDF
  language badge is preserved.

Every media cell keeps a contextual source link below the preview—**Open image,
PDF, audio, video, 3D, viewer, manifest,** or **page**—even when its inline
preview fails. Clicking an inline PDF page opens a larger paged modal without
opening the document a second time; the modal reuses the same PDF.js document
and current page. A linearized (Fast Web View) PDF on a server with byte-range
support gives the quickest first page. Ordinary PDFs remain compatible: PDF.js
may first fetch the file tail or fall back to downloading the complete file.
Cross-origin range streaming also requires suitable CORS response headers.

On a fine-pointer desktop, image hover previews grow up to the available
viewport but are disabled inside the focused-card dialog. The focused Card view
is wider and leaves neighboring cards visible. Navigate it with Prev/Next,
Left/Right, native horizontal trackpad scrolling, Shift+wheel, dragging a
non-interactive card area, or the visible horizontal scrollbar. Touch devices
retain native swipe and vertical scrolling inside long cards.

### Find a term

The console's **🔎 Find a term** button opens a picker so you don't have to know
a graph's IRIs by heart. It opens on the schema card's **classes and predicates**
(instant, from the resident card) and, as you type, also searches **entities by
label** — synchronously for an embedded graph, and over HTTP-range reads (with a
spinner) for a remote-lazy one, using the file's label index. Click any result
to drop its `<IRI>` at the cursor. The label index is the LABEL_INDEX section of
a file built with `--label-index` (every labelled subject, read a section head,
one node per level and one block at a time), or, in a file built before 0.4.0,
the label block inside its pyramid-meta, capped at 8,192 entries.

Each predicate row also carries a **values ›** drill: click it for a faceted
browse of the distinct objects that predicate takes — IRIs resolved to their
human labels, literals shown verbatim — then click one to insert it into the
query. The values for a predicate are read once and cached, so re-opening is
instant; on a remote graph the read is a single bounded range query. The **Label**
selector at the top chooses which predicate is read as the human label
(`rdfs:label`, `skos:prefLabel`, `schema:name`, … or `auto`), and the same choice
drives the editor's inline **Labels** decode chips.

## Media & companions

Inline rendering of images / IIIF / 3D / audio / geo cells in playground
results — and the asset-preparation pipelines behind them — moved to their own
page: [Media & SQL companions](media-companions.md).
