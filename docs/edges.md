# The graph as integers

Graph analysis and graph ML want two integer columns, source and target. A
`.rete` file already stores its terms as dictionary ids and its triples as
sorted id permutations, so the engine can hand those ids over without decoding
a single term. Going through strings (a SPARQL query, every term decoded, then
mapped back to integers on the other side) costs far more than the analysis
that follows. [Measurements](#measurements) are at the end.

This page covers the edge projection in the CLI, Python, JavaScript and Rust.
For which algorithm to run on the arrays, see [Graph algorithms](graph-algorithms.md).

## What you get

- **Edges**: every triple whose object is a node (an IRI, a blank node or a
  quoted triple, not a literal), as two `uint32` columns, optionally a third
  with the predicate id. Optionally only some predicates.
- **From a query**: the columns of any `SELECT` as node ids.
- **A CSR** (`indptr`, `indices`), forward or reverse.
- **Terms on demand**: `node_terms(ids)` decodes only the ids you ask for.

All of it works on a remote file read with range requests, and reports what it
fetched.

## Which graph

The same flags as a query. Without any, the file's **default graph**. A file
converted from a single named graph often has an empty default graph, so use:

| | Python | JavaScript | CLI |
|---|---|---|---|
| default graph | (nothing) | (nothing) | (nothing) |
| default + every named graph | `union_default_graph=True` | `unionDefault: true` | `--union-default-graph` |
| one or several named graphs, merged | `graph="<iri>"` or a list | `graph` | `--graph IRI` (repeat) |
| some predicates | `predicate="<iri>"` or a list | `predicate` | `--predicate IRI` (repeat) |

IRIs can be bare or in `<>`. A predicate the file does not have gives no edges
and is listed in `missing_predicates`. A triple that is in several graphs of a
union counts once.

## Node ids: dense or the file's own

The file numbers its nodes `0..N` in one space: terms that are both subject and
object first, then subject-only, then object-only. That space is **sparse for a
projection**: `N` counts every literal and every node your edges never touch,
and a PageRank over `0..N` would count them as isolated nodes.

So there are two numberings, `ids=` in every call:

- **`"dense"` (default)**: `0..n`, one id per node that is an endpoint of a
  returned edge, in the order of the file's ids. The result carries
  `nodes`, with `nodes[dense_id] = the file's id`. Costs a bitmap of `N/8 + N/16`
  bytes and 4 bytes per node for `nodes`; no hash map.
- **`"dictionary"`**: the file's own ids, `0..node_count`, no map, one pass. Use
  it to stream, or when you only join on ids.

Predicate ids are a separate space (`1..predicate_count`); `predicate_terms`
decodes them. Nothing here changes the file format. (A stored dense numbering of
the nodes that have edges would remove the bitmap pass; that would be a format
change and is only a proposal.)

## Python

```python
import rete_graph as rete
g = rete.open("https://example.org/data.rete")

e = g.edges(predicate="http://xmlns.com/foaf/0.1/knows")   # e.src, e.dst: uint32 arrays
e.node_count, len(e), e.fetched                            # n, edges, {"bytes", "requests"}
g.node_terms(top_ids, nodes=e.nodes)                       # decode just these (dense ids)
```

Arrays are read-only numpy views over the bytes the engine wrote (no copy). Without
numpy they are `memoryview`s of unsigned integers; numpy is optional, never a
dependency. `e.to_arrow()` gives a `pyarrow.Table` (optional too).

```python
import numpy as np, scipy.sparse as sp, networkx as nx

# SciPy: COO or CSR
A = sp.coo_matrix((np.ones(len(e), "f4"), (e.src, e.dst)), shape=(e.node_count,) * 2).tocsr()
c = g.csr(predicate="http://xmlns.com/foaf/0.1/knows")   # no sort needed when the index gives the rows in order
A = sp.csr_matrix((np.ones(len(c), "f4"), c.indices, c.indptr), shape=(c.node_count,) * 2)

# NetworkX
G = nx.DiGraph(); G.add_nodes_from(range(e.node_count)); G.add_edges_from(zip(e.src.tolist(), e.dst.tolist()))

# PyTorch Geometric
import torch
edge_index = torch.from_numpy(np.stack([e.src, e.dst]).astype("int64"))
```

More:

```python
g.edges(with_predicate=True)                  # e.pred; g.predicate_terms(e.pred)
g.edges(union_default_graph=True, ids="dictionary")
for src, dst in g.edge_chunks(1 << 20):       # one chunk in memory at a time
    ...                                       # dense numbering reads the index twice
q = g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/p> ?o }")   # q["s"], q["o"], q.nodes
g.csr(direction="in"); c.transpose(); g.csr(simple=True)
g.edges(limits={"max_result_rows": 50_000_000, "timeout": 60, "max_fetch_bytes": 2 << 30})
```

## JavaScript (browser and Node)

```js
import { open } from "rete-graph";
const g = await open("https://example.org/data.rete");
const e = g.edges({ predicate: "http://xmlns.com/foaf/0.1/knows" });  // e.src, e.dst: Uint32Array
const top = g.nodeTerms(topIds, { nodes: e.nodes });
for (const { src, dst } of g.edgeChunks(1 << 20)) { /* a chunk at a time */ }
const c = g.csr({ direction: "in" });                                   // c.indptr, c.indices
const q = g.queryEdges("SELECT ?s ?o WHERE { ... }", { nulls: "drop" });
```

Every array is a **copy** out of wasm memory, so it stays valid when the module's
memory grows and can be sent to a Worker (transfer `array.buffer`). The cost is
the copy: 4 bytes per edge endpoint, once. `edgeChunks` bounds memory by chunk,
and every call takes `limits: { maxRowsHeld, maxFetchBytes, timeoutMs,
maxResultRows }` (as `query()` does) and throws a `BudgetExceededError`
past one.

## CLI

```sh
rete edges graph.rete --predicate http://xmlns.com/foaf/0.1/knows -o edges.npy --format npy --nodes nodes.npy
rete edges https://example.org/data.rete --union-default-graph --format csv --nodes nodes.tsv > edges.csv
rete edges graph.rete --query 'SELECT ?s ?o WHERE { ?s <http://ex/p> ?o }' --nulls drop
```

`--format`: `csv` (header, then `src,dst[,pred]`), `bin` (raw little-endian
`uint32`, row after row) or `npy` (a NumPy `uint32` array of shape `(edges,
columns)`, loaded with `numpy.load`). `--nodes FILE` writes the dense map: with
`csv` a TSV of id, file node id and term (the only place terms are decoded),
with `bin` and `npy` the file node ids. `--ids dictionary` streams in one pass;
`dense` reads the index twice and holds only a chunk (`--chunk`). Budgets:
`--max-result-rows`, `--max-fetch-mb`, `--timeout-s`, `--max-rows-held`. Over a
URL it prints the bytes and requests. Arrow IPC is not offered: writing it
needs a dependency the engine does not otherwise have; read `npy` or `bin`, or
use the Python `to_arrow()`.

## From a query

`query_edges` (Python), `queryEdges` (JS), `--query` (CLI) and `rete_core::edges::query_edges`
run a `SELECT` and return its projected variables as id columns (all of them, or
`vars=`; two or three for edges, any number is allowed). The query's own
`FROM`, `reason` and union flag apply, and so do its budgets.

A cell that is not a stored node cannot have an id: an unbound `OPTIONAL`, a
literal, a value computed by `BIND` or an aggregate, a term the file uses only as
a predicate. It is **an error by default**, naming the row, the variable and
why, because a silent null in an adjacency list becomes a silent wrong answer.
`nulls="keep"` leaves `NO_NODE` (`4294967295`) in the cell; `nulls="drop"` leaves
the row out. A `BIND` that yields a term the file has is that term's id.

The answer is held whole (it is a query result): for a very large one, use
`edges` or page the query.

## CSR

`csr` returns `indptr` (`n + 1` offsets, 64-bit, since a graph may have more than
2^32 edges; a `Uint32Array` in JS) and `indices`. **No sort is needed when the
file gives the rows in order**: the scan comes from the file's SPO (all
predicates) or PSO (one predicate) permutation for `direction="out"`, and OSP or
POS for `"in"`; offsets are counted in one pass and targets copied in order.
With several predicates, a union, or a file that does not store the permutation,
the edges are placed by a counting sort, still linear; `rows_in_index_order` says
which happened. Rows come in index order (for one predicate, sorted by target);
`simple=True` sorts each row and drops repeats (the same pair under two
predicates, or one triple in two graphs). `transpose()` gives the other direction
from memory, with no second scan.

## Remote files and limits

A projection of one predicate reads the tiles that predicate lives in, plus the
dictionary chunks of the ids you decode. A whole-graph projection reads the whole
index and no dictionary at all. `fetched` (Python, JS) and the CLI line report
the bytes and requests of the call.

The four budgets of a query apply on every target (`max_rows_held`,
`max_result_rows`, `max_fetch_bytes`, `timeout`); a call that passes one fails
with the budget named and returns nothing in part. `max_rows_held` is the edges
buffered at once (the chunk, when streaming). `max_fetch_bytes` counts what the
call fetched through the range reader, with a block cache or without one and
for every file generation. A remote file of up to 8 MiB is fetched whole when it
is opened, before the call, so the call itself fetches nothing from it; the CLI's
`sparql-url` counts what its open fetched too. In the browser and in Pyodide the
engine cannot unwind, so a spent budget marks the call stopped and the call
returns the same error instead of its columns (see
[Query limits](sparql.md#limits)); `timeout` needs the clock the browser build
installs.

## Rust

```rust
use rete_core::edges::{edges, csr, node_terms, EdgeSpec, GraphScope, IdSpace, CsrOpts};

let spec = EdgeSpec::new().predicate("http://xmlns.com/foaf/0.1/knows").graph(GraphScope::Union);
let e = edges(&rete, &spec, IdSpace::Dense)?;               // e.src, e.dst: Vec<u32>; e.nodes
let c = csr(&rete, &spec, CsrOpts::default())?;             // c.indptr: Vec<u64>, c.indices
let terms = node_terms(&rete, &e.nodes[..10], Default::default())?;
```

`for_each_edge_chunk` streams in chunks of file ids, `edge_nodes` gives the node
set first for a streamed dense numbering, and `EdgeCursor` is the pull form the
Python and JS iterators use. Ids are `u32` (the format's node ids are), offsets
`u64`.

## Measurements

Generated graphs: `g1M`, `g10M`, `g50M` have 1.0 M, 10.0 M and 50.0 M node-to-node edges
(random sources, skewed targets, three predicates, one literal label per node;
0.4 M, 4 M and 20 M nodes in the file, of which 0.2 M, 2.0 M and 10.0 M are endpoints of an
edge), built with `rete build --no-pyramid`: 21 MB, 236 MB and 1.28 GB. A Docker
container capped at 4 GB, one release build, one run each, wall clock and peak RSS of the whole
process. "Strings" is what one does without the projection: a SPARQL `SELECT ?s ?o … FILTER(!isLiteral(?o))`
with every term decoded, then (Python, Node) each term mapped to an integer with a dictionary.
"Ids" is `edges` with dense numbering. HTTP is a local range server on loopback, so it shows
the request pattern, not network time.

| | edges | Rust CLI, strings | Rust CLI, ids (dictionary / dense) | Python, strings | Python, ids | Node (wasm), strings | Node (wasm), ids |
|---|---|---|---|---|---|---|---|
| local, 1 M | 1.0 M | 169 s, 765 MB | 0.09 s, 38 MB / 0.11 s, 48 MB | 1.8 s, 1,002 MB | 0.05 s, 55 MB | 2.7 s, 837 MB | 0.08 s, 193 MB |
| local, 10 M | 10.0 M | stopped at 600 s, 4 GB | 0.83 s, 141 MB / 1.08 s, 151 MB | killed at 4 GB | 0.60 s, 289 MB | wasm out of memory | 0.75 s, 1.2 GB (includes the 236 MB file) |
| local, 50 M | 50.0 M | not run | 4.7 s, 407 MB / 6.8 s, 437 MB | not run | 2.7 s, 1.2 GB | not run | 4.3 s, 4.2 GB (includes the 1.3 GB file) |
| HTTP, 1 M | 1.0 M | 134 s, 766 MB | 0.13 s / 0.16 s | 1.9 s, 1,001 MB | 0.06 s, 57 MB | 2.8 s, 916 MB | 0.11 s, 249 MB |
| HTTP, 10 M | 10.0 M | not run | 0.85 s / 1.03 s | not run | 0.54 s, 291 MB | not run | 0.89 s, 1.4 GB |
| HTTP, 50 M | 50.0 M | not run | 4.5 s / 6.9 s | not run | 2.8 s, 1.2 GB | not run | 5.8 s, 4.2 GB |

(The CLI `sparql` row is slow in absolute terms at 1 M, 169 s against 1.8 s for the same query in
Python; that is the existing query printer path and not part of this change. The same query without the FILTER takes 156 s.)

One predicate (`p0`, a third of the edges): 0.04 s / 0.35 s / 1.9 s in the CLI for 1 M / 10 M / 50 M, reading 1.0 MB,
11.5 MB and 61.9 MB of the 21 MB, 236 MB and 1.28 GB files over HTTP (3, 6 and 9 requests); a whole-graph
projection reads 3.9 MB, 41.4 MB and 218 MB (5, 8 and 14 requests): the index, no dictionary.
Decoding the terms of ten dense ids after that adds one or two requests.

CSR (Python, which includes the scan): 0.05 s, 0.53 s and 2.7 s for 1 M, 10 M and 50 M edges, the same as
`edges` itself, because the index gives the rows in order (`rows_in_index_order` is true, for all predicates
and for one) and no sort or scatter runs. With the reverse CSR (`transpose()`, a counting sort in memory):
0.06 s, 0.61 s, 3.6 s, and a peak of 1.6 GB at 50 M edges.

The memory of `edges` at 50 M edges is 1.2 GB in Python: the two `uint32` columns (400 MB), the node set and
the map, the dictionary-chunk and tile caches, and one copy into the Python `bytes`; the CLI streams and stays
at 440 MB.
