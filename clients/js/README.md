# rete-graph — JavaScript client for `.rete` files

Query **local and remote `.rete` graph files with SPARQL** from JavaScript —
in the browser and in Node. A `.rete` file is a single, immutable,
range-queryable RDF graph file ([rete](https://github.com/caviri/rete)): host
it on any HTTP server that supports `Range` requests and query it in place —
the client fetches only the byte ranges a query touches, never the whole
file. This package wraps the same WebAssembly engine that powers the
[rete playground](https://caviri.github.io/rete/docs/playground.html).

## Install

```sh
npm install rete-graph
```

```js
import { open, build } from "rete-graph";

const g = await open(new Uint8Array(await (await fetch("data.rete")).arrayBuffer()));
for (const row of g.query("SELECT ?s ?label WHERE { ?s rdfs:label ?label } LIMIT 5")) {
  console.log(row.s.value, row.label.toJS());
}
```

### Or just a `<script>` tag (p5.js-style)

One self-contained file, engine included — via any npm CDN:

```html
<script src="https://cdn.jsdelivr.net/npm/rete-graph@0.9.0/dist/rete-graph.min.js"></script>
<script>
  (async () => {
    const g = await rete.open(await rete.build("<urn:a> <urn:knows> <urn:b> ."));
    console.log(g.query("ASK { <urn:a> ?p ?o }")); // true
  })();
</script>
```

`dist/rete-graph.js` is the unminified twin.

## Remote graphs (HTTP Range)

```js
const g = await open("https://data.graphplaza.com/boe/boe-2026-07-07.rete"); // 447k triples
g.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 5");
g.stats(); // { fileLength, bytes, requests } — a LIMIT query fetches KBs–MBs, not the file
```

Remote opens use synchronous XHR range reads, so they work:

- **in Node** (≥18) — out of the box, via a built-in sync-fetch bridge, which
  also fetches the engine's batched reads in parallel (16 at once; set
  `globalThis.reteReadMany = null` before the first `open()` to opt out);
- **in browser web workers** — where sync binary XHR is allowed (this is how
  the playground runs its queries).

On a browser **main thread**, open bytes instead, or move the graph into a
worker. The host serving the file must send CORS headers and honor `Range`.

## Persistent browser edits

Use `openLocal` in a secure browser context (HTTPS or localhost) with Web
Locks. It accepts bytes or an HTTP(S) URL. The base file stays immutable.
A page starts a dedicated module worker. Calling from a dedicated worker
uses that worker directly. Remote files still need CORS and range support.

```js
import { build, openLocal } from "rete-graph";

const bytes = await build("<urn:alice> <urn:city> <urn:Basel> .");
const g = await openLocal(bytes); // default storage is "sqlite-opfs"
try {
  await g.update(`
    DELETE { <urn:alice> <urn:city> ?old }
    INSERT { <urn:alice> <urn:city> <urn:Zurich> }
    WHERE  { <urn:alice> <urn:city> ?old }
  `);
  const [row] = await g.query("SELECT ?city WHERE { <urn:alice> <urn:city> ?city }");
  console.log(row.city.value); // urn:Zurich
  console.log(await g.changes()); // added and deleted RDF quads
} finally {
  await g.close(); // keeps the edits
}
```

Choose `await openLocal(bytes, { storage: "indexeddb" })` for IndexedDB,
including on browsers without OPFS synchronous access. SQLite uses the OPFS
sync access handle pool with a rollback journal and needs no cross-origin
isolation headers. IndexedDB only loads SQLite for sidecar import or export.
Each backend keeps its own edits, keyed by base content hash within the
origin and browser profile. A different file at the same URL gets a separate
view. A failed open reports the error and never silently switches stores.

Each `update()` is atomic. A Web Lock covers reading committed edits,
evaluating WHERE and committing the patch across tabs. The result counts
`inserted` and `deleted` quads. INSERT DATA, DELETE DATA, DELETE/INSERT WHERE,
CLEAR and DROP use the native editor's semantics. LOAD and USING are unsupported.
Each `query()` or `queryRaw()` sees a fresh snapshot. Ordinary `open()` sees
only the base. Each operation reads the edits into memory, so keep edits
small enough for the browser even below the 2,000,000-quad limit.

**Back up edits.** Clearing site data deletes local edits. Remote bases still
require connectivity for uncached ranges. `await g.exportSidecar()` returns a
standalone SQLite database as a Uint8Array for either backend. Save it beside
the matching fresh base as `graph.rete.sqlite` to use `rete local`. Avoid
overwriting a live sidecar. `await g.importSidecar(bytes)` replaces all edits
with a trusted layout-2 sidecar for the same base. Close native writers and
checkpoint their WAL before copying the database. `await g.resetChanges()`
discards edits for this base in the selected store.

**Deployment.** Serve the package's `dist/` assets together on the same
origin, including the worker, JS modules and both WASM files. With a bundler
or CDN script, copy `dist/` to a static directory and pass
`{ workerUrl: "/rete/local-worker.js" }` on the page. If the default worker
cannot start, IndexedDB can still edit an in-memory byte buffer on the page.
Large updates may then affect responsiveness. For SQLite, remote files and
custom worker URLs, a worker startup failure still rejects the open. Node users
can use the native CLI or an HTTP update endpoint for persistent edits.

## API sketch

`query()` returns `{var: Term}` rows for SELECT, a boolean for ASK, and
`[s, p, o]` Term triples for CONSTRUCT/DESCRIBE. A `Term` carries `.kind` /
`.value` / `.datatype` / `.lang`, plus `.toJS()` (number/boolean/BigInt for
common XSD types) and `.n3`. `queryRows(q)` runs a SELECT to a result handle: `rows.length`
is exact and `rows.page(offset, limit)` decodes one window on demand, so the first page of a
huge result on a remote file costs its own dictionary chunks, not the result's. With
`queryRows(q, { onRows })` the first rows come while the query still runs (not for an aggregate or
ORDER BY, which have no row before their end). Also: `partitionPlan()` + `queryRaw(q, { partition })` (a long query as
resumable chunks split by one variable), `queryRaw`, `lastWarnings()` (why a FILTER silently dropped rows:
CONTAINS on an IRI, STRSTARTS on a number, … — see the docs), `query(q, {reason: true})`
(OWL 2 QL entailment), `query(q, {unionDefault: true})` (a pattern outside `GRAPH` sees the default graph and every named graph), `prefixSearch`, `textSearch`, `schema`, `graphNames`,
`info`, `card()` / `examples()` (the file's embedded Dataset Card and its
example queries), `shacl(shapes)` (SHACL Core validation), `dump()` /
`nquads()` / `writeNQuads()` / `toNQuads()` (the streaming export below), and
on lazily opened graphs `stats()` / `contentHash()`. `wasm` re-exports the raw
engine for anything this wrapper doesn't wrap.

## Several graphs, one query

`federate(sources, query, { route, disjoint, unionDefault, quotedTripleSyntax, limits })`
runs one query over several graphs and merges the answers. A source is an open
graph or anything `open()` takes. It resolves to `{ result, sources, warnings }`:
`result` is shaped like `query()`'s, `sources` has one
`{ name, pruned, contributed, routingError }` per source.

```js
import { open, federate } from "rete-graph";

const { result, sources } = await federate(
  [await open(bytes), "https://example.org/b.rete"],
  "SELECT ?n WHERE { ?s <http://xmlns.com/foaf/0.1/name> ?n } ORDER BY ?n LIMIT 10",
);
```

It is a union, with no joins across sources. `ORDER BY`, `LIMIT`, `COUNT`, `SUM`,
`MIN` and `MAX` merge (`COUNT` and `SUM` need `disjoint: true`); `AVG` and the
other aggregates that cannot merge throw. `limits` bounds the whole federation
and throws `BudgetExceededError`. Lazy sources need Node or a web worker.
See the [docs](https://caviri.github.io/rete/docs/javascript.html#federation).

## Streaming the whole graph out

`dump()` walks every quad lazily — the engine decodes one triple at a time and
the wrapper never holds more than a batch of them, so memory does not grow with
the graph:

```js
for await (const [s, p, o, g] of graph.dump()) {
  // g is the graph Term, or null in the default graph
}
```

`dump({graph})` narrows it: omit for the default graph followed by every named
graph, `null` for the default graph only, an IRI for one named graph.
`dump({raw: true})` yields the engine's N-Triples tokens instead of `Term`s.

For handing a `.rete` to another store, `nquads()` streams ready-made N-Quads
text (the engine writes the lines; nothing is re-serialized in JavaScript):

```js
import { Store } from "oxigraph";
const store = new Store();
for await (const chunk of graph.nquads()) store.load(chunk, { format: "application/n-quads" });

await graph.writeNQuads(createWriteStream("out.nq"));  // Node stream, WritableStream, or fn
const text = await graph.toNQuads();                   // one string — small graphs only
```

Under the hood each wasm call hands back **10 000 quads** (`batch`), which the
generator yields one at a time: one call per quad would make the boundary the
bottleneck, one call for the graph would rebuild the array these methods exist
to avoid. `heapBytes()` lets you check the claim rather than take it — the
engine heap is flat across a full dump, where materializing the same quads with
`SELECT ?s ?p ?o` costs hundreds of MB (see `test/dump-memory.test.mjs`).

This works on **remote graphs too**, with one honest caveat: a full dump
resolves every term and visits every tile, so it ends up fetching essentially
the whole file (and the tiles stay cached). It is how you *export* a remote
graph, not how you peek at one — for that, run a `LIMIT` query.

## RDF 1.2 and quoted triples

The CLI's `--quoted-triple-syntax` vocabulary and defaults, in both directions:

```js
// Reading: what Turtle/TriG `<< s p o >>` means. "rdf12" (default) = RDF 1.2
// (`<<( s p o )>>` triple terms, `<< … >>` reifiers, `{| … |}` annotations);
// "rdf-star" = a quoted triple, which is what releases before 0.8 did by default.
// N-Triples/N-Quads ignore it. With no option given, text that uses `<< s p o >>`
// and has no `VERSION` directive logs a `console.warn`.
await build(ttlText, "ttl");
await build(trigText, "trig", { quotedTripleSyntax: "rdf-star" });

// Writing: the N-Quads writers spell a quoted triple as the RDF 1.2 triple term
// `<<( s p o )>>` by default — what Oxigraph 0.5 and Jena 5 load. "rdf-star"
// writes rete's stored `<<s p o>>`. RDF 1.2 has no subject-position triple term,
// so such a statement makes the stream throw under "rdf12".
await graph.toNQuads();                                 // rdf12
await graph.toNQuads({ quotedTripleSyntax: "rdf-star" });

// The card says whether a file holds any — from its header, so old files answer:
graph.card().signals.quoted_triples;
// { present: true, export_surfaces: ["rdf12", "rdf-star"], export_default: "rdf12" }
```

`dump()` still yields the stored tokens. A graph with no quoted triples is
written byte-for-byte the same under either value.

## Local files, read lazily (Node)

A `file://` URL is read exactly like a remote one — only the byte ranges a
query touches — so a multi-gigabyte graph on disk is queryable without loading
it into memory:

```js
import { pathToFileURL } from "node:url";
const g = await open(pathToFileURL("/data/huge.rete").href);
g.card().title;            // two small reads, whatever the file's size
g.query("SELECT ?s WHERE { ?s a <urn:Thing> } LIMIT 10");
g.stats();                 // { fileLength, bytes, requests }
```

Passing bytes still works and is right for small files; `file://` is the way
to keep big ones out of memory.

## Threads (opt-in, browser Worker only)

The package ships the single-threaded engine and nothing changes unless you ask. A second,
multi-threaded build (`rete_wasm_threads.js` + `rete_wasm_threads_bg.wasm` + its worker, in the
repo's `docs/` and in each release) can run grouped queries and batch reach on a pool of Web
Workers:

```js
// inside a Web Worker on a cross-origin-isolated page
await init({ threads: "auto", threadsEngine: "/engine/rete_wasm_threads.js" });
console.log(engineInfo()); // { engine: "threads", threads: 4, reason: "..." }
```

It is used only in a Worker (the main thread may not block), with `crossOriginIsolated`
(`Cross-Origin-Opener-Policy: same-origin` plus `Cross-Origin-Embedder-Policy: require-corp` or
`credentialless`) and `SharedArrayBuffer`. Anywhere else, and always on Node, `init` quietly
leaves the default engine in place and `engineInfo().reason` says why. `"auto"` is the core count
capped at 2. The threaded files are not in the npm package (they need a nightly toolchain to
build) and are built without Unicode `REGEX`, which this package has, so a `REGEX` over non-ASCII text
can answer differently on the two engines. Gains and costs:
<https://caviri.github.io/rete/docs/parallel-browser.html>.

## Building from source

The package builds its wasm engine fresh from the repo's crates:

```sh
# from clients/js (needs Rust + wasm-pack; repo convention is Docker)
bash build-wasm.sh     # crates/rete-wasm -> vendor/pkg
npm install && npm test
```

Releases are published to npm by `.github/workflows/js-client-publish.yml`
on the `v*` tag that releases every rete channel.
Docs: <https://caviri.github.io/rete/docs/javascript.html>.
