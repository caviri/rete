# Comunica — rete in the RDF/JS ecosystem

[Comunica](https://comunica.dev) is the modular JavaScript SPARQL framework
behind LDflex, GraphQL-LD, and much of the Solid ecosystem. rete plugs into
it at three levels — pick by where the joins should run.

## Level 1 — zero code: rete datasets as SPARQL endpoints

Every published dataset — and **any** `.rete` URL on the web — is a
standard SPARQL 1.1 endpoint via the gateway, and Comunica speaks to
endpoints natively (verified, this exact command):

```sh
$ npx -y -p @comunica/query-sparql comunica-sparql \
    "sparql@https://katospiegel-rete.hf.space/sparql/boe" \
    "SELECT ?title WHERE { <https://www.boe.es/eli/es/c/1978/12/27/(1)> <http://data.europa.eu/eli/ontology#title> ?title }"
[{"title":"\"Constitución Española.\""}]
```

```js
import { QueryEngine } from "@comunica/query-sparql";

const engine = new QueryEngine();
const bindings = await (await engine.queryBindings(sparql, {
  sources: [
    { type: "sparql", value: "https://katospiegel-rete.hf.space/sparql/boe" },
    // …mix freely with TPF, RDF files, other endpoints — Comunica federates.
  ],
})).toArray();
```

The whole query is **pushed down** to the rete engine server-side: rete
runs its own optimized joins over the file's indexes and Comunica receives
finished bindings. Use this level for heavy multi-join queries over big
remote files, and to let Comunica federate rete data with everything else
it speaks. Unregistered files work too:
`…/sparql/https://example.org/any.rete`.

## Level 2 — native: `ReteSource` (npm `rete-graph` ≥ 0.2.0)

An [RDF/JS Source](https://rdf.js.org/stream-spec/) over an open graph —
local bytes or a lazy URL — pluggable into any Comunica pipeline with no
server anywhere:

```js
import { QueryEngine } from "@comunica/query-sparql";
import { open, ReteSource } from "rete-graph";

const source = new ReteSource(await open("https://data.graphplaza.com/boe/boe-2026-07-07.rete"));
const bindings = await (await new QueryEngine().queryBindings(
  `SELECT ?who ?label WHERE {
     ?s <urn:x:knows> ?who .
     ?who <http://www.w3.org/2000/01/rdf-schema#label> ?label .
   }`,
  { sources: [source] },
)).toArray();
```

What the source does, precisely:

- **`match(s, p, o, g)`** is one pattern lookup against the file's
  permutation indexes (a fully-bound pattern becomes an `ASK`). Comunica
  then executes the joins itself over the returned quad streams.
- **`countQuads(…)`** is implemented, so Comunica's planner can order
  joins by cardinality.
- **RDF/JS semantics** are honored: a `null` graph argument matches the
  default graph ∪ every named graph, `DefaultGraph`/`NamedNode` narrow it,
  blank-node arguments are matched by their stable labels, datatypes and
  language tags survive round-trips, and RDF-star quoted triples come back
  as nested RDF/JS `Quad`s.
- **Zero dependencies** — the package ships its own minimal RDF/JS terms
  and stream (nothing else enters your bundle).

Because Comunica does the joins, a multi-join query over a big remote file
asks one pattern at a time and is slow: on dblp (2.2 GB) an author's papers
did not finish in 180 s this way (see the measurements below).

## Level 3 — the Comunica engine: `rete-graph-comunica` {#level-3}

`rete-graph-comunica` is Comunica 5 with a query-source-identify actor for
`.rete` files. Comunica plans the query. Every part of it that touches only
one file goes to rete as SPARQL, the way Comunica treats a SPARQL endpoint,
and rete runs it in the same process, reading only the byte ranges it needs.
No server is involved. It is not on npm yet: until its first publish, build it
from [`clients/comunica`](https://github.com/caviri/rete/tree/main/clients/comunica#build-and-test-from-the-repository).

```js
import { QueryEngine } from "rete-graph-comunica";

const bindings = await (await new QueryEngine().queryBindings(
  `PREFIX ror: <https://w3id.org/rete/ror#>
   PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
   SELECT ?org ?name ?city WHERE {
     ?org ror:countryCode "CH" ; rdfs:label ?name ; ror:locationName ?city .
   } LIMIT 10`,
  { sources: ["https://data.graphplaza.com/ror/ror-v1.54.rete"] },
)).toArray();
```

The actor takes a URL or path ending in `.rete`, `{ type: "rete", value: url }`
for a URL without the suffix, and `{ type: "rete", value: graph }` for a graph
already opened with `rete-graph`. Other sources in the same list go to
Comunica's other actors. The package also ships a `comunica-sparql-rete`
command and the actor's Components.js files, for your own Comunica config. Its
[README](https://github.com/caviri/rete/tree/main/clients/comunica) has both.

What it does, precisely:

- **It takes the same shape of work as Comunica's SPARQL endpoint source**:
  any operation on one file (except DISTINCT CONSTRUCT), and bind joins as
  VALUES blocks.
- **The planner's estimates come from the dataset card**, read as VoID: the
  triple count, and the predicate and class counts when the card lists all of
  them. A file without a card answers exact counts by running the subquery.
- **Rows stay ids until Comunica reads them.** A subquery runs to a result
  handle with an exact length, and rows are decoded 1,000 at a time.
- **Options go in the query context**: `rete-graph-comunica:limits` (rete's
  [query limits](javascript.md#limits) for every subquery), `rete-graph-comunica:onQuery`
  (a callback with each subquery's SPARQL, time, rows, bytes and requests), and
  `rete-graph-comunica:mode` (`"pattern"`, for comparison only).

Measured with the prototype of this package (Comunica 5.5.1, rete 0.8 before
release, Node, one machine, 2026-12-09):

| dblp (2.21 GB, remote): one author's papers | Time | Read |
|---|---|---|
| rete alone | 8.5 s | 51 MB |
| Level 3 | 8.9 s | 51 MB |
| Level 3 with `mode: "pattern"` (Comunica joins) | 128 s | 427 MB |
| Level 2, `ReteSource` | did not finish in 180 s | |

Over 12 queries on ROR (31 MB) and dblp, Level 3 stayed within noise of rete
alone, and returned the same rows.

Across files, Comunica does the joins. A query joining dblp with EPFL
Infoscience gave the same answer, but took 148 s and read 254 MB, against 15 s
and 50 MB with rete's own [`SERVICE`](sparql.md#federation-service). Both causes
are on rete's side:

- Comunica writes the dblp part back as nested groups, each with its own
  FILTER, and rete does not join across such groups: 56 s for that subquery,
  against 11 s for the same subquery written flat.
- Every row that crosses into Comunica is decoded to terms: 769 rows cost
  74 MB over HTTP.

Until those are fixed, write heavy joins across `.rete` files as one query
with `SERVICE`.

Limits:

- rete-graph reads remote files with synchronous requests, done by a worker
  thread. While rete answers a subquery, Comunica's event loop waits. In a
  browser, run it in a Web Worker or open the file from bytes.
- It needs Node 22.19 or later, as Comunica 5's HTTP client does.

## Which level, when

| Situation | Use |
|---|---|
| Big remote file, multi-join query, from JavaScript | **Level 3** — rete's own joins, no server |
| Big remote file, from a tool that speaks only SPARQL endpoints | **Level 1** — the gateway runs the query |
| Local or embedded file in a JS app | **Level 3**, or **Level 2** for zero dependencies |
| Mixing rete with TPF, files or other endpoints | **Level 3** (each `.rete` file answers whole subqueries) or **Level 1** |
| LDflex / GraphQL-LD / Solid libraries | **Level 2** — they consume RDF/JS sources |

Tests behind this page: the JavaScript client's suite runs the real
`@comunica/query-sparql` engine over a `ReteSource` (multi-pattern joins,
datatype/language fidelity, named graphs). `clients/comunica`'s suite runs its
engine over files served with HTTP range requests, read from disk and opened
from bytes, and compares the answers with rete alone. See also
[the JavaScript client](javascript.md) and
[triple-store interop](interop.md).
