# JavaScript API

`rete-graph` on npm is the JavaScript client for `.rete` files: the same
WebAssembly engine behind the [playground](playground-guide.md), packaged for
**browsers and Node** with an idiomatic wrapper — parsed `Term` results,
clean IRIs, the same API shape as the [Python client](python.md).

```sh
npm install rete-graph
```

```js
import { open, build } from "rete-graph";

const g = await open("https://data.graphplaza.com/boe/boe-2026-07-07.rete"); // Node / worker
for (const row of g.query(`
    SELECT ?s ?label WHERE {
        ?s <http://www.w3.org/2000/01/rdf-schema#label> ?label
    } LIMIT 5`)) {
  console.log(row.s.value, "→", row.label.toJS());
}
console.log(g.stats()); // { fileLength, bytes, requests } — lazy, not a download
```

## Or a single `<script>` tag — no bundler, no install

p5.js-style: one self-contained file (engine embedded), full and minified,
served by any npm CDN:

```html
<script src="https://cdn.jsdelivr.net/npm/rete-graph@0.9.0/dist/rete-graph.min.js"></script>
<script>
  (async () => {
    const bytes = new Uint8Array(await (await fetch("mydata.rete")).arrayBuffer());
    const g = await rete.open(bytes);
    console.log(g.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 3"));
  })();
</script>
```

`…/dist/rete-graph.js` is the readable twin; pin the version in the URL.

## Where remote opens work

Remote graphs are read with synchronous XHR range requests (that's what lets
the engine stay simple and synchronous):

| Environment | `open(url)` | `open(bytes)` |
|---|---|---|
| Node ≥ 18 | ✅ built-in sync-fetch bridge | ✅ |
| Browser web worker | ✅ native sync XHR | ✅ |
| Browser main thread | ❌ (browsers forbid sync binary XHR) | ✅ |

On a main thread, either fetch the bytes yourself (small files) or run the
graph in a worker — the pattern the playground uses. Hosts must send CORS
headers and honor `Range` ([Hosting your .rete](hosting.md)).

**Threads (opt-in).** In a Web Worker on a cross-origin-isolated page,
`await init({ threads: "auto", threadsEngine: "/engine/rete_wasm_threads.js" })`
loads the multi-threaded engine build, which runs grouped queries and batch
reach on a pool of Web Workers. `engineInfo()` returns `{ engine, threads, reason }`;
wherever the threaded engine cannot run (a main thread, no isolation, no
`SharedArrayBuffer`, Node, a missing file) the ordinary engine runs and `reason`
says why. The npm package does not bundle the threaded build: it needs a nightly
Rust toolchain, which the npm publish job does not have, and the engine in `docs/`
is built without the Unicode `REGEX` the npm engine has (so the two would answer a
`REGEX` with `\w` or `\b` on non-ASCII text differently). Take
`rete_wasm_threads.js`, `rete_wasm_threads_bg.wasm` and `rete_wasm_threads_worker.js`
from the repo's `docs/` or the release assets and serve the three side by side.
See [Parallelism in the browser](parallel-browser.md).

In Node the bridge also serves the engine's **batched reads** in parallel:
when a query needs a set of ranges at once — the dictionary terms a result
decodes, the index tiles a join is about to probe — they are fetched
concurrently (16 in flight) instead of one round trip each. A synchronous
read is still a round trip, so this matters most over a slow link to a large
file: on `crossref.rete` (60 GB) from a residential connection, listing the
4,758 works that cite one paper took 3.5–4.9 s instead of 23–35 s, and title,
venue and year for 100 of them 19–25 s instead of 46–65 s (two runs, cold
cache). Results are identical. To keep reads
strictly sequential, set `globalThis.reteReadMany = null` before the first
`open()`.

## Persistent browser edits

[Try persistent edits in Clover Vet](clinic-guide.md). Step through an update,
inspect the deleted and inserted triples, then download a rebuilt graph.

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
`{ workerUrl: "/rete/local-worker.js" }` on the page. The single-file bundle
alone still supports read-only use. Node users can use the native CLI or an
HTTP update endpoint for persistent edits.

## The graph as integers

`g.edges()`, `g.csr()`, `g.edgeChunks()`, `g.queryEdges()` and `g.nodeTerms()` return
`Uint32Array`s (copies, safe across wasm memory growth) with no term decoded.
See [The graph as integers](edges.md).

## Query results

`query()` returns `{variable: Term}` rows for SELECT, a boolean for ASK, and
`[s, p, o]` `Term` triples for CONSTRUCT/DESCRIBE. A `Term` has `.kind`
(`"iri" | "literal" | "bnode" | "triple"`), `.value`, `.datatype`, `.lang`,
plus `.toJS()` (number/boolean/BigInt for the common XSD types) and `.n3`.

```js
g.query(q, { reason: true });   // OWL 2 QL entailment by query rewriting
g.query(q, { unionDefault: true }); // a pattern outside GRAPH sees every graph, each triple once
g.queryRaw(q);                  // the engine's raw JSON envelope
g.prefixSearch("Berl");         // label autocomplete → [{label, subject}]
g.textSearch("volcano");        // full-text (files built with --text-index)
g.schema();                     // { classes: [[iri, n]], relations: [[s,p,o,n]] }
g.graphNames(); g.info(); g.quads;
g.contentHash();                // remote graphs: blake3-16 cache key
await build(ntText, "nt");      // RDF text → .rete bytes (Uint8Array); also "nq", "ttl", "trig"
```

### Paging a big result: `queryRows()`

`query()` decodes every term of every row before it returns, and a dictionary
id is a rank, so the terms of a big result are scattered: a page of 25 rows out
of 650,000 still reads every chunk the other rows touch (181 MB of the nanopub
dump's dictionary for one class). `queryRows()` runs the SELECT to ids and
decodes only the window you ask for:

```js
const rows = g.queryRows(`SELECT ?s ?p ?o WHERE { GRAPH ?g { ?s a <http://example.org/Big> . ?s ?p ?o } }`);
rows.length;             // the exact row count, no term decoded
rows.vars;               // ["s", "p", "o"]
rows.page(0, 25);        // the first page: { s: Term, p: Term, o: Term }[]
rows.page(25, 25);       // the next, one batch of dictionary reads
rows.all();              // every row, as query() would return them
rows.free();
```

An `ORDER BY` still decodes the keys it sorts on, for every row; the other
columns wait for the page. `DISTINCT` and `GROUP BY` work on ids. SELECT
only (ASK, CONSTRUCT and DESCRIBE throw); in the browser the same handle is
`RemoteGraph.query_rows` / `Graph.query_rows` of the wasm engine, with
`.vars()`, `.len()` and `.page(offset, limit)` (the page is the JSON envelope
of `query`, plus `offset` and `total`).

### Rows as they come: `onRows`

A query over a big remote file can read for a long time before it ends.
`onRows` shows its first rows while it runs:

```js
const rows = g.queryRows(query, {
  onRows: ({ vars, rows, total }) => show(vars, rows, total),
  rows: 100,   // how many rows to hand over decoded (default 100)
  every: 250,  // at most how often, in ms (default 250)
});
```

`onRows` gets the first `rows` rows decoded, as `page()` would return them,
in batches that double (1, 2, 4, … rows) or that are `every` ms apart, then
calls with `rows: []` and a growing `total`, the rows found so far. They are
the result's first rows, in order, and the handle it returns is the same as
without `onRows`. Decoding a row reads its terms, which a remote file pays in
requests, so keep `rows` to what you show. A query with an aggregate or an
`ORDER BY` has no row before it has read everything it needs, so it never
calls `onRows`. The callback runs inside the query: it must not call back into
the graph. In the browser engine this is `query_rows_stream(query, reason,
union_default, on_rows, wanted, every_ms)`, where `on_rows` gets each batch as
a JSON string (the envelope of `page`, plus `total` and `"partial": true`).

### Stopping a query that runs away: `limits` {#limits}

```js
import { open, BudgetExceededError } from "rete-graph";
const g = await open("https://example.org/big.rete");
try {
  g.query(q, { limits: { maxFetchBytes: 256 << 20, timeoutMs: 60_000, maxRowsHeld: 5e6, maxResultRows: 1e6 } });
} catch (e) {
  if (!(e instanceof BudgetExceededError)) throw e;
  console.log(e.budget, e.limit, e.reached);   // "maxFetchBytes" 268435456 301989888
}
```

`limits` is an option of `query`, `queryRaw`, `queryRows` (with or without
`onRows`; rows the streamed path holds count too), and of `edges`, `edgeChunks`,
`csr`, `queryEdges` and `nodeTerms`. Each key is optional; `null` or absent is no
limit and `0` is a limit. A query that passes one stops with a
`BudgetExceededError`, whose message is the engine's own (`query budget exceeded:
bytes fetched 301,989,888 > limit 268,435,456`); `budget` names the option to
raise, and `reached` is what the engine saw when it noticed, which can pass the
limit by one batch (it checks per batch). No part of the answer is returned, the
graph answers the next query, and a file's cache keeps what was fetched. The
Python spelling is `limits={"max_rows_held": …, "max_fetch_bytes": …, "timeout":
…, "max_result_rows": …}` on the edge calls, with `timeout` in seconds. A remote
file of up to 8 MiB is fetched whole when it is opened, so a query on it fetches
nothing and `maxFetchBytes` cannot stop it. On the opt-in threaded engine
(`init({ threads })`) limits and threads work together: the pool's workers share
the query's limits, see [Parallelism in the browser](parallel-browser.md#limits-and-threads).
See [Limits in the browser](browser.md#limits).

### Several graphs, one query: `federate()` {#federation}

```js
import { open, federate } from "rete-graph";
const a = await open(bytes);                         // in memory
const got = await federate(
  [a, "https://example.org/b.rete", "file:///data/c.rete"],
  "SELECT ?n WHERE { ?s <http://xmlns.com/foaf/0.1/name> ?n } ORDER BY ?n LIMIT 10",
  { route: true, disjoint: false },
);
got.result;    // the merged rows, as query() returns them
got.sources;   // [{ name, pruned, contributed, routingError }, …], in order
got.warnings;  // FILTER type errors any source raised
```

It is the same union federation as `rete federate` and Python's `rete.federate`
([Federated queries](federation.md)): no joins across sources; a SELECT is a bag;
ASK is true if any source says so; CONSTRUCT triples are a set. A source is an
open graph or anything `open()` takes (bytes, an `http(s)://` URL, in Node a
`file://` URL). `route` (default on) skips a source whose predicates, read from
its summary, cannot match the query. Over two or more sources `ORDER BY`,
`OFFSET`, `LIMIT`, `COUNT`, `SUM`, `MIN` and `MAX` apply to the merged rows;
`COUNT` and `SUM` only with `disjoint: true`. What cannot merge (`AVG`,
`GROUP_CONCAT`, `HAVING`, an `ORDER BY` on an expression) throws, naming why. A
failing source throws too, with nothing partial. `unionDefault` and
`quotedTripleSyntax` are passed to every source.

`limits` bounds the federation as a whole, with the keys of
[`limits`](#limits) and a `BudgetExceededError` when one is spent. A source given
as a URL is opened before the query starts, so the bytes of that open are not
charged to `maxFetchBytes`; open it yourself, or accept that share. Every source
is resident for the call. A lazy source (URL or `file://`) needs Node or a web
worker, as `open()` does; on a browser main thread federate graphs opened from
bytes.

### Why did a FILTER return nothing? `lastWarnings()`

`CONTAINS(?s, "x")` on an IRI, `STRSTARTS(?year, "15")` on an `xsd:integer`,
and `CONTAINS(?label, "x"@fr)` against an `@en` label are SPARQL **type
errors**. The spec says a FILTER treats an error as false, so such a query
returns no rows and no error. The rows are left exactly as they are, but the
graph remembers why ([the rule](sparql.md#warnings)):

```js
const rows = g.query(`SELECT ?s WHERE { ?s rdfs:label ?l FILTER(CONTAINS(?s, "geneva")) }`);
rows.length;                    // 0, as SPARQL requires
g.lastWarnings();
// [{ severity: "type-error", function: "CONTAINS", argument: 1, argKind: "iri",
//    count: 1, sample: "<http://ex.org/map/geneva-1572>",
//    hint: "wrap it in STR() to match the IRI's text", message: "CONTAINS received an IRI …" }]
```

`lastWarnings()` describes the most recent `query()` / `queryRaw()` on that
graph, and is `[]` when there is nothing to report. It works for every result
form, including ASK's boolean, and the row array is the same as before. The
raw envelope carries the same list as `warnings` when it is non-empty. An
empty result can also come with a case-sensitivity hint (`severity: "hint"`).

### A long query in chunks: `partitionPlan()`

Per-entity details for thousands of entities on a remote graph can run as
many short queries, split by the values of one variable, each retried or
resumed on its own ([the rule](sparql.md#partition)):

```js
const plan = g.partitionPlan(q, "?work");   // throws, saying why, if the split would change the answer
const keys = g.queryRaw(plan.keys_query).rows.map((r) => r[plan.var]);
let rows = [];
for (let i = 0; i < keys.length; i += 200) {
  const part = g.queryRaw(q, { partition: { var: plan.var, keys: keys.slice(i, i + 200) } });
  rows.push(...part.rows);                  // CONSTRUCT: part.triples
}
// dedupe if plan.dedupe, then apply plan.offset / plan.limit — the chunks drop them
```

Each chunk's rows are term tokens, as in `queryRaw`. The Claude Desktop
extension's `partition_by` does this with checkpoints on disk.

### GQL

`g.gql(q)` runs a GQL read query (`MATCH … RETURN …`) and returns the same
rows as `query()`. `gqlRows()` returns a result handle, and `gqlToSparql()`
returns the SPARQL it becomes. Labels, edge labels and properties are looked
up in the file by local name. See [GQL](gql.md).

```js
g.gql("MATCH (p:Person)-[:knows]->(f) RETURN p.name AS who, count(f) AS friends");
```

### Jelly

Jelly is a binary RDF format, so it goes in as bytes:
`build(await readFile("data.jelly"), "jelly")`. `build` takes a `Uint8Array`
or `ArrayBuffer` for any format (text formats are read as UTF-8).

### JSON-LD and YAML-LD

`build(text, format, { blobs })` is `rete build --blobs[=MIN]`: every
`xsd:base64Binary` object of at least MIN decoded bytes goes into the file's blob
section, raw and once per content, and `fn:blobRef` gives its byte range for one
HTTP range request (see [rete build](cli.md)). `true` means 16 KiB, a number sets
MIN, and it is off by default. Queries return the same literals.

To seal the values of chosen predicates, each under its own key, give
`{ sealKeys: { 0: k0, 1: k1 }, sealPredicates: { "http://schema.org/email": 1 }, sealBase64: 0 }`
(`sealBase64: null` leaves the other base64 values in clear), and open with
`{ keys: [k0, k1] }`; a slot whose key is missing reads as `rete:sealed` terms
([Sealed values](sealed.md#seal-chosen-predicates-under-several-keys)).

`build(text, format, { sealKey })` is `rete build --seal-key`: 64 hex characters (or
32 bytes). Every canonical `xsd:base64Binary` object is encrypted into the blob
section. Open the file with `open(source, { keys: [hex] })`, for bytes and for
`http(s)://` URLs alike: the keys belong to that graph, so two graphs with different
keys work in one process. A key that fits no slot throws at open, and a sealed item
that does not open makes the query that reads it throw, naming the item. `isSealed`
and `blobRef` are SPARQL functions (see [Sealed values](sealed.md)). To read an item
from a page without the engine there are `openSealed(bytes, { key } or { itemKey }, rel)`,
`sealedSegmentRange(ref, p0, p1)`, `openSealedSegments`, `sealedItemKey` and
`parseSealedRef`, which use WebCrypto only.

`open(source, { identity, passphrase })` opens an **age-encrypted** `.rete.age` ([Encrypted
files](encrypted-files.md)): bytes, an `http(s)://` URL read by range, or a Node `file://` URL.
`identity` is an `AGE-SECRET-KEY-1...` string (the text of an identity file works) or an array
of them; `passphrase` is for a file encrypted to one. They belong to that graph alone, and a
sealed file inside an age file needs `identity` and `keys`. A remote file fetches and decrypts
only the 64 KiB chunks a query touches. Without a key the open throws, naming the reason (no
identity, a failed MAC, a damaged chunk, a truncation, an armored file). The browser engine
opens scrypt work factors up to 2^20 (the CLI opens up to 2^22).

`build(text, "jsonld")` and `build(text, "yamlld")` read documents whose contexts are
inline. A document that names a remote `@context` fails with an error naming the IRI;
the browser engine fetches nothing. Use the CLI's `--context` for that.

### RDF 1.2 and quoted triples

The CLI's `--quoted-triple-syntax` vocabulary and defaults, in both directions.
`build(text, "ttl" | "trig", { quotedTripleSyntax })` reads Turtle/TriG
`<< s p o >>` as RDF 1.2 under `"rdf12"` (the default since 0.8.0: `<<( s p o )>>`
triple terms, `<< … >>` reifiers, `{| … |}` annotations) or as a quoted triple
under `"rdf-star"`. With the option left out, text that uses `<< s p o >>` and
has no `VERSION` directive logs a `console.warn`. `nquads()` / `writeNQuads()` / `toNQuads()` take
`{ quotedTripleSyntax }` too, defaulting to `"rdf12"`: a quoted triple is
written as the RDF 1.2 triple term `<<( s p o )>>`, which Oxigraph 0.5 and
Jena 5 load, and a subject-position one (no RDF 1.2 spelling) makes the stream
throw; `"rdf-star"` writes rete's stored `<<s p o>>`. `card().signals.quoted_triples`
says whether a file holds any, measured from its header on read, so files built
before the signal existed answer it too. In a query, `<< s p o >>`, `~ r` and
`{| … |}` are SPARQL 1.2 reifiers; for a file built with `"rdf-star"` start the
query with `VERSION "1.1"`. See [Interop](interop.md).

## Comunica (and the RDF/JS ecosystem) {#comunica-and-the-rdfjs-ecosystem}

From **0.2.0** the package ships `ReteSource`, an RDF/JS Source that plugs
`.rete` files into [Comunica](https://comunica.dev), LDflex, GraphQL-LD,
and the Solid ecosystem:

```js
import { open, ReteSource } from "rete-graph";
const source = new ReteSource(await open(bytesOrUrl));
// → sources: [source] in any Comunica QueryEngine
```

For multi-join queries, `rete-graph-comunica` (built from `clients/comunica`;
not on npm yet) is a Comunica engine that sends every subquery on one `.rete`
file to rete, so rete's own joins run, with no server. Comunica also talks to rete **with zero code**
through the gateway's SPARQL endpoints. The three levels, the exact semantics,
measurements and the which-level-when table live on the dedicated page:
**[Comunica — rete in the RDF/JS ecosystem](comunica.md)**.

## Feature matrix

| Capability | JS | Notes |
|---|---|---|
| SPARQL SELECT / ASK / CONSTRUCT / DESCRIBE | ✅ | `query()` |
| Lazy remote open (HTTP Range) | ✅ | Node + browser workers |
| OWL 2 QL reasoned queries | ✅ | `query(q, {reason: true})` |
| Union default graph | ✅ | `query(q, {unionDefault: true})` |
| GQL read queries | ✅ | `gql()`, `gqlRows()`, `gqlToSparql()` |
| Schema profile, prefix & text search | ✅ | clean IRIs everywhere |
| Build from RDF text | ✅ | `build()` — uncompressed, like the playground |
| Script-tag single-file build | ✅ | `dist/rete-graph(.min).js`, global `rete` |
| TypeScript types | ✅ | bundled `index.d.ts` |
| RDF/JS Source (Comunica, LDflex, GraphQL-LD) | ✅ 0.2.0 | `ReteSource` — see [Comunica](#comunica-and-the-rdfjs-ecosystem) |
| Comunica engine with whole subqueries in rete | ✅ | npm `rete-graph-comunica` — see [Comunica](comunica.md#level-3) |
| Union federation over several graphs | ✅ | `federate()` — see [federation](#federation) |
| `SERVICE` federation | ✅* | via the engine; same worker/Node constraint |
| Dataset Card / embedded examples | ✅ | `card()` (with `signals.quoted_triples`), `examples()` |
| RDF 1.2 Turtle/TriG in, triple terms out | ✅ | `quotedTripleSyntax` on `build()` and the N-Quads writers |
| Stored files (blob section) | ✅ 0.8.1 | `blobs` on `build()` |
| Sealed values | ✅ 0.9.0 | `sealKey` on `build()`, `keys` on `open()`, `openSealed()` |
| Encrypted files (age) | ✅ 0.9.0 | `identity`, `passphrase` on `open()` |
| Custom headers / custom readers | ⏳ | planned |
| Builder (card, pyramid options) | ⏳ | use `build()` or the Python/CLI builders |
| Persistent SPARQL Update | Browser | `openLocal()` uses SQLite in OPFS or IndexedDB. See [Persistent browser edits](#persistent-browser-edits). |

For contributors — how the package builds its engine from the crates, the
sync-XHR bridge, and the release procedure:
[Client development & releases](clients-dev.md).
