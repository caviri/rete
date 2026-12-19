# SPARQL support

The engine lives in `rete-core::sparql`. Queries are parsed with
[`spargebra`](https://crates.io/crates/spargebra) and lowered to a small plan
algebra (`Bgp`/`Join`/`Union`/`Minus`/`LeftJoin`/`Filter`/`Path`/`Values`/
`Graph`), evaluated in the unified integer node space and resolved back to terms
only for final bindings.

Run via the CLI (`rete sparql <file> "<query>" [--json]`) or in the browser
(`query` in `rete-wasm` for any query form; `query_sparql` is the older
SELECT-only wrapper). A query too long for the command line — a large
`VALUES` block passes the 128 KiB a Linux argument may hold, or Windows'
32,767-character command line — goes in a file: `rete sparql <file>
--query-file q.rq`, or `--query-file -` to read standard input (every CLI
command that takes a query accepts it; see [the CLI](cli.html)).

Spatial queries over `geo:wktLiteral` geometry — point-in-polygon, intersection,
distance — are covered by a focused set of GeoSPARQL functions; see
[GeoSPARQL (geometry + time)](geosparql.html).

<figure class="fig-right">
  <img src="img/bgp-join.svg" alt="A basic graph pattern is a join on a shared variable. The pattern ?p :knows ?f and the pattern ?f :age ?age both mention ?f, so the engine joins them on it: it walks each pattern through a permutation index and intersects the two streams on ?f. The result is a binding table with one column per variable — ?p, ?f and ?age — here :ann :bob 31 and :ann :cleo 27.">
  <figcaption>A basic graph pattern is a join on shared variables: patterns that share <code>?f</code> are intersected via the permutation indexes.</figcaption>
</figure>

## Supported

| Area | Details |
|---|---|
| **Query forms** | `SELECT`, `ASK`, `CONSTRUCT`, `DESCRIBE` |
| **Patterns** | Triple patterns and BGPs evaluated as integer-space hash joins on shared variables; blank nodes as non-distinguished variables |
| **Algebra** | `OPTIONAL` (left join), `UNION`, `MINUS`, `EXISTS` / `NOT EXISTS` (in a `FILTER` and anywhere else an expression goes: `BIND`, a projected expression, an aggregate's argument, `GROUP BY`, `ORDER BY`), nested `SELECT` **subqueries** (evaluated independently, then joined on shared projected variables) |
| **Filters** | Comparisons, `&&`/`\|\|`/`!`, arithmetic, `BOUND`, `COALESCE`; built-ins incl. `CONTAINS`, `STRLEN`, `SUBSTR`, `CONCAT`, `STR`, `isIRI`/`isLiteral`/`isBlank`, `DATATYPE`, `LANG`, `REGEX` |
| **Numbers** | Exact arithmetic with XSD type promotion: integers (128-bit), decimals (exact `+ - *`, 34-digit `/`), IEEE `float` and `double`; `SUM`/`AVG` and `ABS`/`CEIL`/`FLOOR`/`ROUND` keep the type. The XPath `math:` functions (`math:sqrt`, `math:pow`, `math:log`, …) and OpenMath symbols (`arith1#plus`, `transc1#log`, `minmax1#min`, …) as functions. See [Numbers](#numbers). |
| **Property paths** | `p+`, `p*`, `p?` (zero-length included for `*`/`?`), reverse `^p`, sequence `a/b`, alternative `a\|b` — evaluated goal-directed from a bound endpoint |
| **Solution modifiers** | `DISTINCT`, `ORDER BY` (ASC/DESC), `LIMIT`, `OFFSET`, `VALUES`, `BIND` |
| **Aggregation** | `GROUP BY`, `HAVING`, `COUNT`/`SUM`/`AVG`/`MIN`/`MAX` (incl. `COUNT(DISTINCT …)`) |
| **Datasets** | `GRAPH <iri>` / `GRAPH ?g`, `FROM` (RDF-merge default graph), `FROM NAMED` (scope which graphs `GRAPH` sees); `EXISTS`, sub-`SELECT`s and `DESCRIBE` honor the active graph. The full-text index (`--text-index`) speeds up `FILTER(CONTAINS(…))` only where it covers the query — the default graph, or every graph with `--text-index-graphs all` — and only over literals: through `STR()` an IRI's text can match too, so `CONTAINS(STR(?o), …)` uses the index only where `?o` is provably a literal (`isLiteral(?o)`, a test on `LANG(?o)`/`DATATYPE(?o)`, or a constant predicate whose objects are all literals); everywhere else the filter scans, with the same rows. Plus an **opt-in, non-standard** [union default graph](#union-default-graph) mode for named-graph-heavy files. |
| **Full-text search** | Jena's `text:query` property function over the `--text-index` postings section: `(?s ?score ?literal) text:query (prop "data AND science" 10)`, with `AND`/`OR`/`NOT`, phrases and `prefix*`. See [below](#text-query). |
| **Output** | SPARQL Results JSON (`--json`), with correct `uri`/`literal`/`bnode` typing, datatype, and `xml:lang`; literal values are properly unescaped |
| **RDF 1.2 and RDF-star** | Triple terms `<<( s p o )>>`, reifiers `<< s p o >>` / `~ r` / `{\| … \|}` (SPARQL 1.2 sugar for `?r rdf:reifies <<( s p o )>>`), base directions, `LANGDIR` / `hasLANG` / `hasLANGDIR` / `STRLANGDIR`, `isTRIPLE` / `TRIPLE` / `SUBJECT` / `PREDICATE` / `OBJECT`; RDF-star quoted triples with `VERSION "1.1"`. See [below](#rdf-star). |
| **Reasoning (OWL 2 QL)** | Opt-in ontology-mediated answering by **query rewriting** — no materialization: `rdfs:subClassOf` / `subPropertyOf` hierarchy + `rdfs:domain` / `range` type inference, computed over the raw data. `rete sparql … --entail`, or the playground **🧠 Reason** toggle. See [below](#reasoning-owl-2-ql). |

**`REGEX` and non-ASCII text.** A pattern without metacharacters is a substring
test, with full Unicode case folding under the `i` flag, in every build. With no
flags, `^lit`, `lit$`, `[^/#]*$` (the tail after the last `/` or `#`) and `^.*[/#]`
(the head up to the last one) also run as plain string searches in `REGEX` and
in `REPLACE` (with a replacement free of `$` and `\`), with the engine's results. Any
other pattern goes to a regex engine, and which one depends on the build:

| Build | Engine | `\b` `\w` `\d` and the `i` flag |
|---|---|---|
| native — the CLI, `rete serve`, Python, R, the File Explorer | `regex` (feature `unicode-regex`, on by default) | Unicode: `REGEX(?name, "\\bsvobodová\\b", "i")` finds "Jitka Svobodová" and "SVOBODOVÁ" |
| the npm package `rete-graph` (`rete-wasm`, built by `clients/js/build-wasm.sh`) and the Claude Desktop extension `rete.mcpb` built on it | `regex` (`rete-wasm` built with `--features unicode-regex`) | Unicode, as native |
| the browser playground and the other packages `scripts/build_wasm.sh` builds (`docs/engine/`, `web/pkg*`, the release's browser bundle) | `regex-lite` (`rete-wasm`'s default) | ASCII only: no boundary after "á", so the same pattern misses both names (and finds one *inside* "Svobodováová"); `(?i)` does not fold "Á" |

The playground's engine keeps `regex-lite` for its size: the Unicode engine adds
about 489 KB to the 4.74 MB wasm module (162 KB of its 1.33 MB gzipped), which
every visitor downloads. The npm package and the extension run mostly in Node,
where that size matters less than an answer that agrees with the CLI.
Neither engine knows `\p{…}` classes. XPath regular expressions, which SPARQL
names, have no `\b` at all; rete follows the Perl meaning, as Oxigraph does.

## Property paths

Property paths are evaluated goal-directed from a bound endpoint and support
`p+`, `p*`, `p?`, reverse `^p`, sequence `a/b`, and alternative `a|b`.

### Duplicates

Paths follow SPARQL 1.1's bag semantics (§9.3, §18.4). An alternative `a|b` is
the union of its branches, so a pair that both branches connect is returned
twice: with `:x :cites :t` and `:x :references :t`, `?s (:cites|:references)
:t` returns `:x` twice. A sequence `a/b` is a join through a hidden variable,
so it returns a pair once per intermediate node. The connectivity operators
`*`, `+` and `?`, and a negated property set `!(…)`, return each reachable
node once, however many ways it is reached. Use `SELECT DISTINCT` (or
`COUNT(DISTINCT …)`) to count nodes rather than paths.

### Zero-length semantics

`*` and `?` include the zero-length path (a node reaches itself); `+` does not.
This holds in every binding direction:

```sparql
# Alice plus everyone she transitively knows (includes Alice herself):
SELECT ?y WHERE { ex:Alice ex:knows* ?y }
# Everyone who reaches Carol in ≤1 hop (includes Carol):
SELECT ?x WHERE { ?x ex:knows? ex:Carol }
```

### Index-free aggregates

Exact per-predicate totals come straight from the pyramid summary's superedge
counts, without reading the triple index:

```sh
rete predicates data.rete            # CLI
```

The same per-predicate totals back the playground's index-free aggregate path.

### Evaluation model

The algebra evaluates as a lazy pull pipeline over integer slot rows: joins,
`MINUS`, `DISTINCT`, filters, and `GRAPH` stream, so `LIMIT` and `ASK` stop the
underlying index scans early, and under a small known demand joins switch to
index-nested-loop probes. Aggregation, `ORDER BY` (a bounded top-k when `LIMIT`
is present), and hash-join build sides are the only blocking points — and
*blocking* is about ordering, not memory: aggregation folds rows through
per-group accumulators, so resident memory is **O(groups), not O(rows)** — a
bare `COUNT(*)` is a single counter, and a `GROUP BY` over the 1.38 billion
`rdf:type` rows of the 9.83 B-triple DataCite graph completes inside a 4 GiB
container (numbers on the [benchmark page](BENCHMARK.md)). What still
materializes its input: a no-`LIMIT` `ORDER BY`, and a multi-graph `FROM` (a
single `FROM <g>` borrows that graph's index without copying). Terms are
resolved to strings only at projection.

**Join order and join method.** A basic graph pattern is joined most selective
pattern first, keeping the join connected. The size of each pattern comes from
the pyramid's exact per-predicate statistics when the pyramid is resident, and
otherwise from the index's tile directory, which every file has and which a
lazy open already holds: the number of tiles a pattern routes to, times the
average triples per tile. That second figure needs no read and counts a class's
own instances, so on a 9.53 B-triple file `?s a :Service ; :publicationYear
?y` starts from the 517 services, not from the 109 M years. Then, per pattern:

- when the rows found so far are few next to the pattern (at least 16 times
  fewer, and the pattern above 65,536 triples), each row **looks the pattern
  up** in the index instead of scanning it — a bound subject becomes an SPO
  range read, so `<doi> :p ?r . ?r ?q ?o` reads the handful of `?r` rows and
  never the whole graph. Not when the pattern is small (at most about a
  million triples), the rows are many (more than 512, and more than a 512th
  of the pattern) and they do not bind its subject: it is then scanned once
  and hash-joined;
- patterns on one subject variable, a **star** (`?s :a ?x ; :b ?y ; :c ?z`),
  are one merge join over their subject-sorted streams when each is estimated
  above 65,536 triples and none is far larger than the first. A pattern that
  is one star streams, holding only the current subject's rows; a star inside
  a larger pattern is built once and joined as one relation. See
  [Star joins](star-joins.md);
- when even the most selective pattern is large (above about two million
  matches), the join **streams**: that pattern, or the star it leads, is read
  from its index cursor and every later pattern is joined per row, through a
  hash table when it is small and by lookup otherwise. Nothing proportional
  to the large pattern is held;
- when the next pattern would multiply the rows found so far (16 or more per
  row, past about a million) and the patterns behind it have a constant of
  their own, those patterns are joined **on their own** and hashed to the
  rows on every shared variable. See
  [Two halves](star-joins.md#two-halves-each-with-its-own-constant);
- otherwise the small side is materialized and hash-joined, as before.

The same rule applies between a basic graph pattern and what joins it from the
outside — a property path, an `OPTIONAL`, another block: the outside rows are
pulled first, and if there are few of them next to the pattern's most selective
triple pattern (16 times fewer, that pattern above 65,536 triples), the pattern
is looked up once per row instead of being evaluated whole and hash-joined.
`<work> frbr:partOf+ ?j . ?j a fabio:Journal ; dcterms:title ?t` reads the
three containers of one work, not every journal of the file.

**`EXISTS` groups.** The group of a `FILTER (NOT) EXISTS { … }` is evaluated
once, and each row is tested against its solutions (a large single pattern is
looked up per row instead). A group with an expression that names a variable
bound outside it is different, because that expression has no value without the
row: `?x :v ?v FILTER NOT EXISTS { ?o :v ?w FILTER(?w > ?v) }`, and the same in
a `BIND`, in the condition of an `OPTIONAL`, or in an `EXISTS` nested in one.
When such a group is one `FILTER` over patterns, the patterns are still
evaluated once, their solutions grouped by the variables they share with the
rows, and each row runs the `FILTER` over its group until a solution passes.
On a million values the query above takes 1.5 s (a sub-select with `MAX`
0.05 s), and the largest value of each item, `?x :item ?i ; :v ?v FILTER NOT
EXISTS { ?o :item ?i ; :v ?w FILTER(?w > ?v) }`, 2.2 s. Any other such group
(the expression in a `BIND`, in an `OPTIONAL`'s condition, in a nested group)
is evaluated for each distinct row, with the row's values put in first (SPARQL
§18.6): fine for thousands of rows, slow for millions.

A sub-select's rows enter the outer query as dictionary ids, never resolved to
strings in between. It is still not a cost-based optimizer over the whole
algebra (only within a basic graph pattern), and the benchmark page separates
correctness coverage from latency and calls out the shapes where Oxigraph
still wins.

### Grouped queries on several threads {#threads}

A `GROUP BY` (or a bare aggregate) over millions of rows spends its time per
row: decoding a term, a string function, a lookup in the row's graph, a probe
of a join. A native build runs that on several threads when the scan that
drives the pattern can be cut into slices: each thread evaluates the same plan
over one slice at a time, and the rows are the ones a single thread returns,
in the same order.

What can be the driving scan:

- a basic graph pattern. With one triple pattern its index tiles are sliced.
  With several, the pattern the join streams is sliced, and what the others
  join against (the prefix, a small pattern's hash table) is built once and
  read by every thread. Two large patterns that share their subject are
  merge-joined, both in subject order: there the slice is a range of
  subjects, the same on both sides;
- a block under `GRAPH ?g`: a one-pattern scan, the subjects of a class
  probe, the graphs the block's required pattern is found in, or every graph.

Above it the pattern may have `FILTER` and `BIND`, `UNION` (a branch that
cannot be sliced runs once), joins, `OPTIONAL`s, `MINUS`, and a sub-select that
only projects. The right side of a join or a `MINUS` is looked up per row
where the single thread does that, and otherwise built once into the table
every slice probes; the solutions of an `EXISTS` in a `FILTER` are evaluated
once, by the first slice that needs them. Rows are shared between threads, so
there is one copy of each.

Aggregates are merged from per-slice partial results when they can be
(`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `SAMPLE`, `GROUP_CONCAT`). When they keep
a set of values (`COUNT(DISTINCT …)`, `GROUP_CONCAT(DISTINCT …)`) or a slice
has more than 100,000 groups, the threads do the per-row work and send their
rows to one fold, which uses the memory the single thread uses.

Not sliced: a pattern whose path to the scan goes through `VALUES`, a
sub-select that aggregates, sorts or slices (it runs on several threads
itself when it groups), or an `EXISTS` inside a `BIND` or an aggregate's
argument; a join whose large
scan is on its right side; a query under a memory guard.

`SUM` and `AVG` add the slices' sums. The slices are fixed by the file (at most
64), not by the machine, so the result is the same on any number of threads;
it is the single thread's result whenever the additions are exact, as they are
for integers.

Over HTTP a slice reads its tiles in one batch, so a remote file is cut into
at most 16 slices of at least 8 tiles each, and a short scan stays one scan
with its few requests. A join that looks something up per row is not sliced
there (several threads' lookups read half as many bytes again as one thread's
in order), nor is a walk of every graph, nor a pattern with `EXISTS`. A reader
says whether its reads are local with `RangeReader::is_local`.

The thread count is the machine's cores, at most 16. `RETE_QUERY_THREADS=N`
sets it, `1` turns it off, and a library caller uses
`rete_core::query::set_query_threads`. The default browser engine has one thread;
the opt-in threaded build runs the same slicing on a pool of Web Workers
([Parallelism in the browser](parallel-browser.md)).

**Under [query limits](#limits)** a sliced query keeps its threads. Each worker
works for the query's limits: the bytes they fetch are one count; the rows they
hold are added up (two workers that each hold 3 million rows trip a limit of 5
million, since both are in memory at once); the clock is read by every thread; and
a limit that runs out on any thread is *marked*, never unwound, so the others stop
at their next check and the calling thread reports the one error. A budget spent
on a worker therefore gives the same error, and no partial answer, as one spent on
the calling thread. Only a query under a memory guard (`rete card
--memory-budget-mb`, which watches one thread) stays on one thread.

On the 2018 nanopublication dump (378.7 M quads, 43.2 M graphs, a local file,
`--memory 4g`, 16 threads), the same rows each time:

| query | 0.6.1 | one thread | 16 threads |
|---|---|---|---|
| nanopublications per IRI namespace (`REPLACE` on 10.8 M IRIs) | 229 s | 14.8 s | 1.4 s |
| DisGeNET sources (`STRSTARTS`, two `BIND`s, 15.6 M rows) | 372 s | 16.7 s | 1.9 s |
| neXtProt annotation kinds (`REPLACE` with a capture, 4 M rows) | 243 s | 16.4 s | 1.7 s |
| most cited PubMed articles (four-branch `UNION`) | 144 s | 12.5 s | 1.9 s |
| nanopublications per host and month | 119 s | 27.4 s | 2.5 s |
| evidence grades with their label (`OPTIONAL` per row, 10.1 M) | 53 s | 31.0 s | 4.4 s |
| licence by host (two-branch `UNION`) | 66 s | 16.8 s | 1.9 s |
| the same namespaces with `COUNT(DISTINCT ?np)` | | 15.8 s | 1.2 s |
| records by decade, `GRAPH ?a { ?i a :C ; :at ?t OPTIONAL { … } }` | 349 s | 0.8 s | 0.24 s |

And on DBLP (2017, 88 M triples in the default graph, 16 threads):

| query | one thread | 16 threads |
|---|---|---|
| articles per year (`?a a :Article ; dcterms:issued ?y`) | 1.8 s | 0.7 s |
| a star of three patterns with string functions and `AVG` | 11.9 s | 2.1 s |
| authors per year, `COUNT(DISTINCT ?c)` over three patterns | 7.3 s | 1.6 s |
| a class, an `OPTIONAL` looked up per row and one hash-joined | 2.5 s | 0.9 s |
| papers per author initial (5.1 M labels, 9.5 M `dc:creator` lookups) | 179 s | 19 s |
| two large patterns merge-joined on their subject, `COUNT(DISTINCT)` | 14.2 s | 2.5 s |
| a star `MINUS { ?d swrc:pages ?pg }` (3.4 M rows, probed per row) | 241 s | 34 s |
| a star with `FILTER NOT EXISTS { ?d dc:subject ?s }` | 16.1 s | 2.8 s |

Over a simulated link the pubmed query (32 MB) took 20 s on one thread and
4.1 s sliced at 60 ms and 40 MB/s, and 34 s and 11.5 s at 120 ms and 4 MB/s,
with 116 and about 148 requests.

The one-thread column is what changed for every build, the browser's included
(except the regex engine, see below): a `BIND` result was looked up in the
dictionary on every row and is now looked up once per distinct value;
`REPLACE` compiled its pattern on every row; a `FILTER` written before the
`BIND`s of its group ran after them; the graph directory of a file with more
than two million graphs kept one read-ahead window, so a lookup of each row's
graph read and decoded a block again; finding one graph in a tile walked the
tile's segment headers; the cache of decoded chunks and tiles was one lock
with a recency tree updated on every lookup (it is now split into parts, and
a lookup writes nothing every thread shares); and a block under `GRAPH ?g` that was not a plain
basic graph pattern (one with an `OPTIONAL` or a `FILTER` inside) was
evaluated in every graph of the file instead of the graphs its required
pattern is found in. Native builds also turn on the `regex` crate's DFA and
literal optimizations (`regex-perf`, on by default); a wasm build that takes
`unicode-regex` alone keeps the smaller engine.

### Memory budget {#memory-budget}

A file opened lazily — every `-url` command, a local file larger than a
quarter of the budget, and every client that opens through the ranged reader
(Python, R, Java, the relay) — keeps three caches: decoded dictionary chunks,
decoded index tiles (with the per-tile group directories that point lookups
build) and raw file blocks. They are capped by one memory budget, by default
**half the memory the process can still use, between 256 and 4096 MiB** (the
smaller of `MemAvailable` and the cgroup limit; 4096 MiB where neither can be
read, as on macOS and Windows), so a 4 GiB container no longer gets a default
it cannot hold. `RETE_QUERY_BUDGET_MB` overrides the default (`0` = unlimited),
and an explicit figure overrides both (`rete sparql --memory-budget-mb N`; a
client calls `set_memory_budget`). Least recently used entries
are evicted and re-read when touched again, so the budget trades speed for
memory and never changes an answer. The per-query term and number memos are
capped at 64 MiB each. The browser engine opens a remote file with a budget of
1024 MiB (`set_memory_budget_mb(n)`, `0` for no cap): its heap ends at 4 GiB
and never shrinks, and without a cap two heavy queries in a row reached the
end of it. It does not spill `COUNT(DISTINCT …)`, having no disk.

`COUNT(DISTINCT …)` is bounded by the same figure: its distinct values are
kept as a sorted, deduplicated buffer of dictionary ids (8 bytes each), and
past an eighth of the budget (512 MiB at 4096) the buffer is written to the
temporary directory (`TMPDIR`) as a sorted, delta-encoded run; the count is
then a merge of the runs. It is exact at any budget. On DataCite,
`COUNT(DISTINCT ?r)` over the 610 M `dcite:PidRelation`s ran out of memory at
16 GB; it now returns 609,765,497 in 47 s at 1.5 GB peak RSS. A resident
(eager) open spills at the same threshold when the command was given a budget
(`rete sparql` always is); the browser engine never spills.

The budget does not cover the rest of the query's own working state, which
follows from what the query asks for: the build side of a hash join,
`GROUP BY` groups, `SELECT DISTINCT` sets, and an `ORDER BY` without `LIMIT`.
A `GROUP BY` with a few hundred groups over billions of rows stays small; one
with hundreds of millions of groups does not.

### Query limits {#limits}

A query can ask for more than any machine holds: a join of two large
predicates with no selective end can build millions of rows for an answer of a
few hundred. Limits
turn that into an error you can read, instead of a process killed by the
operating system. None is set by default (the [browser playground](browser.md#limits)
sets generous ones for you), so a query runs as it always did.

| Limit | `rete sparql` flag | Rust (`QueryLimits`) | Counts |
| --- | --- | --- | --- |
| Rows held | `--max-rows-held N` | `max_rows_held` | the largest relation the query materialized at once: a join's build side, a hash join's output, a sort, a `DISTINCT` set, the groups of an aggregate |
| Bytes fetched | `--max-fetch-mb N` | `max_fetch_bytes` | bytes the query fetched through the range reader: a lazy local open, or a remote file over HTTP, with or without a block cache; a local file opened whole reads none. A remote file of up to 8 MiB is fetched whole by the open, and `sparql-url` and `federate` count those bytes (see below) |
| Time | `--timeout-s S` | `timeout` | wall clock since the query began |
| Result rows | `--max-result-rows N` | `max_result_rows` | rows of the final answer |

A query that runs past one stops with an error that names it:

```
query budget exceeded: intermediate rows 1,048,576 > limit 100,000
```

The error is `SparqlError::Budget` in Rust; no partial result is returned. The
limits are checked at operator boundaries and every thousand or so rows, so the
amount reached can be a little past the limit. A row is one slot per query
variable, so the memory a rows limit bounds is the limit times the row width.
A `SERVICE` to a `.rete` file counts its reads and rows here too. A grouped
query under limits still fans out to its worker threads (see [Threads](#threads)):
every worker counts against the same budgets, so a limit is the query's, not each
thread's. The same flags are on `rete sparql-url`.

**A small remote file is fetched whole by the open.** A file of up to 8 MiB
(`RETE_HTTP_WHOLE_MB`, `0` = never) is read in full when it is opened, in two
requests, and the query then reads nothing from the network: the open is the
whole cost. Those bytes count against `--max-fetch-mb` on `rete sparql-url` and
on each URL source of `rete federate`, so `--max-fetch-mb 0` stops either at
once and a limit below the file's size stops it too; the error names the bytes
fetched. They do not count on `rete gql <url>` or `rete edges <url>`, which
count only what the query itself fetches after the open (nothing, for such a
file). A local file opened whole reads no ranges and is not limited by it. On
`rete federate` the limits bound the federation as a whole, see
[Federated queries](federation.md#limits).

**How a limit stops a query.** Natively the check unwinds the evaluation, and the
query boundary catches it. `wasm32` is built with `panic = abort` and cannot
unwind, so there the check only *marks* the query stopped: every index scan then
yields nothing, every loop that builds rows leaves, a reader sends no further
request, and the boundary reports the budget in place of whatever came out. The
error and its text are the same, a partial answer is never returned, and a
query with no limit pays one relaxed atomic load per check. So the limits work in the
browser, in the Node client and in Pyodide (the Python wheel on wasm) as they do
natively, with one difference: a time limit needs a clock, which the browser
build gets from `Date.now()` and `wasm32-unknown-unknown` has none of its own.
Rust callers on that target call `rete_core::guard::set_clock`; without one a
query that sets a time limit is refused. In a browser that is `timeoutMs`; see
[Limits in the browser](browser.md#limits) and
[the JavaScript client](javascript.md#limits).

### Community-split evaluation

The engine can also evaluate a SELECT with a **split-where-sound,
global-where-not** strategy that always returns exactly the whole-graph
answer. The one place the pyramid partition genuinely applies is a *subject
star* — a group of triple patterns sharing one variable subject — because
tiles partition triples by their subject's community, so a star's solutions
partition cleanly by community. Each BGP is decomposed into its stars; each
star is evaluated per community (the community's subjects pushed in as a
`VALUES` binding, which the engine turns into index probes); and the stars
are recombined with **global hash joins**, so multi-hop joins work and
solutions that cross communities survive. `FILTER` / `UNION` / `OPTIONAL` /
`MINUS` recurse through the same machinery; property paths, inline `VALUES`,
and `GRAPH` blocks evaluate globally inside the split (exact by definition);
and `GROUP BY` / `ORDER BY` / `LIMIT` / `DISTINCT` run once on the merged
rows. A query is refused only when nothing in it can split (no BGP with a
variable subject — the strategy would add nothing) or under `FROM` / `FROM
NAMED`. The playground's "Split by community" strategy uses this; natively
the per-star, per-community partials are the seam for parallel evaluation.

### Splitting a query by a variable {#partition}

A long extraction — title, venue and year of every work citing a paper, over
a remote graph where each scattered work is a network round trip — can run as
many short queries instead of one long one, each finished, retried or resumed
on its own. `partition_plan(query, var)` plans that and
`eval_query_partitioned(query, opts, var, keys)` runs one chunk (JS:
`g.partitionPlan(q, "?work")` and `g.queryRaw(q, { partition: { var, keys } })`;
the Claude Desktop extension's `partition_by` drives both).

- **Exact, or refused.** Every solution must bind the variable: then each
  solution belongs to exactly one chunk, the one holding its value, and the
  chunks' rows together are the query's rows. The plan is refused, with the
  reason, for ASK and DESCRIBE, an `ORDER BY` (it needs every row at once), an
  aggregate not grouped by the variable (it would be computed per chunk), a
  variable a select expression computes, and a variable some solution may
  leave unbound (matched only inside `OPTIONAL`, one side of a `UNION`, a
  `BIND`, a `SERVICE`, or a sub-SELECT that does not project it).
- **The keys.** The plan's `keys_query` lists the variable's values, and
  `keys_from` says from where:
  - `values`: a required `VALUES` list on the variable (bound in every row),
    taken as it stands — the solutions can take no other value, and listing
    them reads nothing. The shortest one when there are several.
  - `pattern`: the one required triple pattern that binds it with constants
    alone (`?work cx:cites <paper>`), the one whose tiles are smallest
    according to the tile directory — one range scan, where the query is a
    read per entity.
  - `where`: the whole WHERE clause, when neither exists; listing them may
    cost as much as the query.

  Either way that is a superset of the values the solutions take; a key with
  no solution makes an empty chunk. A caller may also run chunks for keys it
  got elsewhere — the works a query listed in another graph: the chunks then
  answer the query for those values only.
- **A chunk** is the query without its top-level `OFFSET` / `LIMIT`, with its
  keys either cutting the query's own `VALUES` list on the variable down to
  them (when every key is in it as written), or joined in as `VALUES` on the
  first required pattern block that binds the variable, where the VALUES
  pushdown turns each key into an index lookup.
- **Merging** is the caller's: the chunks' rows in key order, deduplicated when
  the plan says `dedupe` (a `DISTINCT` that does not project the variable, and
  every `CONSTRUCT`), then the plan's `offset` / `limit`. A `LIMIT` without
  `ORDER BY` asks for any rows, so a caller may stop starting chunks once the
  finished ones hold enough.
- Keys are term tokens as the keys query returns them (`<https://…>`,
  `"…"^^<…>`), matched against the dictionary as stored. A variable bound to
  blank nodes cannot be split by: a blank node cannot be named in a chunk.

## Full-text search {#text-query}

`text:query` is Apache Jena's property function, under Jena's IRI
(`http://jena.apache.org/text#query`), so a Jena query runs as written. It
searches the file's [text index](cli.html#full-text-index---text-index-and-its-scope)
(`rete build --text-index`) and joins its hits with the rest of the pattern.

```sparql
PREFIX schema: <https://schema.org/>
PREFIX text: <http://jena.apache.org/text#>
SELECT ?organization ?score WHERE {
  (?organization ?score) text:query (schema:name "data AND science") .
  ?organization a schema:Organization .
} ORDER BY DESC(?score) LIMIT 20
```

### Forms

| Pattern | Meaning |
|---|---|
| `?s text:query "q"` | subjects with a literal that matches `q`, in any predicate the index covers |
| `?s text:query (schema:name "q")` | only the literals of that property |
| `?s text:query (schema:name "q" 10)` | at most 10 rows |
| `?s text:query ("q" 10)` | any property, at most 10 rows |
| `(?s ?score) text:query …` | also bind the score |
| `(?s ?score ?literal) text:query …` | also bind the matching literal, one row per matching literal |

The subject can be a constant IRI, which tests that one subject. The query
string must be a literal (a variable is not supported). The limit is a positive
integer and counts rows. Anything else in the argument lists is an error that
names these forms.

A match is a property of **one literal**: `"data AND science"` needs both words
in the same literal, as in Jena, where each literal is a document. A subject
matches when one of its literals does.

### Query syntax

| Write | Meaning |
|---|---|
| `data science` | either word (the default operator is `OR`, as in Lucene) |
| `data AND science`, `data OR science` | both, either (`AND`, `OR`, `NOT` in capitals) |
| `data NOT science`, `data -science` | `data`, without `science` |
| `+data science` | `data` must match; `science` only adds to the score |
| `"data science"` | the words next to each other, in that order |
| `data*` | any word that starts with `data` |
| `(a OR b) AND c` | parentheses |

Words are lowercased and split on anything that is not a letter or a digit,
exactly as the index was built, so `Data-Science` is the phrase `"data science"`.
Words of one character are not in the index and are **ignored**: `a data` is
`data`. A query with no word left (`"a"`) is an error. `AND` binds tighter than
the implicit `OR`. A query that is only `NOT` words (`NOT data`, `-data`) is an
error: it needs a word that must match.

Refused by name, never read as something else: fuzzy and proximity search
(`~`), boosts (`^`), `field:word` (give the property as the first argument),
ranges (`[a TO z]`, `{a TO z}`), the `?` wildcard, a leading or inner `*`,
backslash escapes and `!`, `&&`, `||` (write `NOT`, `AND`, `OR`). Quote text
that needs one of these characters. A `prefix*` that expands to more than 1,024
distinct words is an error asking for a longer prefix; it never covers only some
of them.

### Score

`?score` is an `xsd:double`. For one literal, each query word that matched adds

    idf × tf × (k1 + 1) / (tf + k1 × (1 − b + b × dl / avgdl))        k1 = 1.2, b = 0.75

where `tf` is how many times the word occurs in the literal, `dl` the literal's
length in words and `avgdl` the mean length, and `idf = ln(1 + (N − df + 0.5) /
(df + 0.5))` with `N` the number of indexed literals and `df` the number of them
that carry the word. A *literal* is a `(property, object)` pair: the same text
under two subjects is one literal. A phrase adds the `idf` of each of its words
times the saturation of the phrase's own count; a prefix counts the words it
matched, with `df` the literals it reaches. A subject's score is its best
literal's. The index stores `tf` and a length (exact up to 160 words, then within
9%) in every hit, and `N` and the mean length in total and per property, so the
score needs no literal read. With a property, `N`, `avgdl` and `df` are that
property's.

This is BM25, the formula Lucene uses, computed from the index's statistics.
**It is not Lucene's score**: the analyser, the length encoding and the
statistics differ, so the numbers differ and so can the order of near-ties. Scores
are comparable only within one query: do not compare them across queries or
files. On a file built before 0.8 (the word index of 0.4 to 0.7)
the score has no length normalisation and counts subjects, as before.

With `?score` bound, rows come best first (ties by subject), and a limit keeps
the top rows. Without it there is no score to rank by: rows come in the file's
subject order and a limit keeps the first ones.

### How it runs

The index (section kind 12, written by `rete build --text-index`) maps a word to
the **literals** that carry it, grouped by property, with the frequency and
length of the word in each. See [the format](SPEC.md#631-the-postings-index-kind-12).
A query runs in three steps:

1. **Literals** from the postings of the query's words: a property reads only
   that property's run of each posting, not the others. `AND`, `OR`, `NOT` and
   `prefix*` are intersections, unions and differences of the sorted literal
   lists, with the scores added.
2. **Phrases.** A file built with `--text-index-positions` stores word positions
   in a separate part of each posting, read only for a phrase, so no literal is
   read. Without positions the candidate literals (those that carry every word)
   are read and tokenized the way the builder did, and the phrase is counted in
   each.
3. **Subjects.** `?literal` is the literal itself. The subject comes from the
   file's object-leading index (the `(property, object)` prefix of POS) in the
   graph being evaluated, so the index stores no subject and no graph: a literal
   that is in another graph yields no row here. With `?score` bound the best
   literals go first and only as many are expanded as `limit` needs.

When `?s` is not bound, `text:query` runs first and its hits seed the rest of
the pattern: `?s a schema:Organization` is looked up once per hit, not scanned.
When `?s` is already bound (`VALUES`, an earlier pattern) the hits are tested
against it instead of listed: with few bound subjects their own literals are
read. On a lazy or remote file a query fetches the token table, one range per
queried word (two for a property run past the first 4 KiB of its posting), the
`(property, object)` tiles of the subjects it returns, and, for a phrase with no
stored positions, the candidate literals. Query limits (`--max-rows-held`,
`--max-fetch-mb`, `--timeout-s`) apply to every step. A file whose index is the
word index (a file built before 0.8) answers as it
did: candidate subjects from the posting lists, then verification by reading
their literals.

### Errors {#text-query-errors}

A `text:query` that cannot be answered is an error, never zero rows:

| Cause | Message says |
|---|---|
| the file has no text index | build one with `rete build --text-index` |
| the property is outside the index's scope (`--text-index-include` / `--text-index-exclude`) | which property, and the scope |
| the pattern runs in a named graph (`GRAPH`, `FROM`) or the union default graph and the index covers only the default graph | rebuild with `--text-index-graphs all` |
| the file is an edited view (`Rete::with_delta`, `rete local`) | the index was built with the file and cannot see the edits |
| malformed arguments, unsupported syntax, a query with no word | what is wrong, and the accepted forms |

With `--text-index-graphs all`, `GRAPH <g> { ?s text:query "q" }` and `GRAPH ?g
{ … }` work, each graph answering from its own literals. Without a property, a
predicate-restricted index searches the predicates it covers.

### Differences from Jena

| | Jena (Lucene) | rete |
|---|---|---|
| analyzer | configurable per field | one: lowercased alphanumeric words of 2 or more characters; accents folded when the index was built with `--text-index-fold-accents` |
| score | Lucene's BM25 | BM25 with length normalisation (k1 1.2, b 0.75), `xsd:double`, per query only; the analyser and length encoding differ, so values and near-ties differ |
| `a OR b AND c` | Lucene's classic parser makes `b` and `c` required | `AND` binds tighter: `a` or (`b` and `c`) |
| fuzzy, boosts, ranges, `field:`, `?`, leading wildcards | yes | refused by name |
| stop words, stemming | per analyzer | none: `science` does not match `sciences` (use `scienc*`); stemming is not planned for the index |
| extra result variables (`?graph`, `?prop`) | yes | `?score` and `?literal` only |
| the query string | a literal or a variable | a literal |
| a property | a field of the text index configuration | any predicate of the file the index covers |
| index | separate Lucene index to configure and keep in step | a section of the `.rete` file, built with it |
| edited data | the index follows updates | an edited view is refused |

The postings index removed three differences the word index had: scores without
length normalisation, a property checked by reading literals, and phrases that
needed the literals. The analyser, the score's exact values and the query syntax
still differ, as the table says. Measured against Jena 6.3 with its Lucene
text index on 53,596 short claims (`aif:claimText` of the AIFdb US2016 corpus),
ten queries, top 20 by score: on the eight queries with a meaningful ranking and
more than 20 hits the two engines share 14 to 19 of the 20 subjects (16.9 on average),
and all 6 hits of the one query that has only six. The word index of 0.7 shared
1 to 17 (7.8 on average) on the same eight.
A prefix query (`gun*`) scores every hit alike in Jena,
so which 20 it returns is arbitrary and the overlap there says nothing.

## Union default graph (⛁ All graphs) {#union-default-graph}

Standard SPARQL scopes a pattern outside `GRAPH` to the **default graph**, and
the engine keeps exactly that — the W3C conformance suite runs on it. But many
datasets keep **every statement in named graphs** (anything built from N-Quads:
DCAT catalogs, provenance stores), so on such a file
`SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }` answers `0`. That answer is
*correct*, and nearly every newcomer reads it as breakage — the published Czech
national open-data catalog (2.28 M quads across 31,974 named graphs, default
graph empty) is the case that proved it.

Virtuoso, GraphDB and Jena TDB (`tdb:unionDefaultGraph`) all offer a
store-level switch for exactly this, and rete offers the same mode, **opt-in
per query**: with it on, a pattern outside `GRAPH` matches the **RDF merge of
the default graph and every named graph**. Because it is not standard SPARQL,
it is off by default and is never applied implicitly — a plain query never
changes meaning.

Semantics, precisely:

- The merge is a **set union**: a triple present in several graphs matches
  once. The file's own default-graph triples are **included** (unlike a bare
  `FROM`, which replaces the default graph).
- A query that brings its own `FROM` keeps its `FROM` dataset — the query
  named its dataset explicitly, and that wins.
- `GRAPH <iri>` / `GRAPH ?g` and `FROM NAMED` are completely unaffected: they
  enumerate and scope the named graphs exactly as before.

Where it exists:

- **The command line** — `rete sparql --union-default-graph` (and the same flag
  on `sparql-url` and `federate`, which applies it to each source), and
  `rete serve --union-default-graph`, which makes every query the endpoint
  answers use it, as Oxigraph's server does. See [CLI](cli.md).
- **The clients** — Python `g.query(q, union_default_graph=True)` (also
  `query_raw`, `query_df`), R `rete_query(g, q, union_default_graph = TRUE)`,
  JavaScript `g.query(q, { unionDefault: true })`, Java
  `rete.query(sparql, true)`, and the MCP / MCPB `sparql_query` and
  `start_query` tools' `union_default_graph` option (not together with
  `partition_by`).
- **The playground** — the ⛁ All graphs toggle beside 🧠 Reason. Flipping it
  is announced, and every result computed under it says so in its meta line,
  so a non-standard answer is never silently presented as a standard one. See
  [the playground guide](playground-guide.md).
- **The browser engine** — `Graph.query_opts(query, format, reason, union)`
  and the same method on `RemoteGraph` (see
  [WASM & JavaScript API](browser.md)).
- **Rust** — `eval_query_with(&rete, query, QueryOpts { union_default_graph:
  true, ..QueryOpts::default() })` in `rete-core::sparql`.

Costs and limits worth knowing before flipping it on:

- **A quad index (`--named-graphs quad`, format `0x07`) is read in place.** A
  pattern is answered from the order that fits its bound terms (SPOG for a
  subject, POSG for a predicate or predicate and object, OSPG for an object),
  with the graph column dropped and the copies of a triple, which sit next to
  each other, counted once, then merged with the file's own default graph. Nothing
  is built from the graphs' triples: a selective pattern reads the few tiles it
  routes to, locally or over HTTP, and a pattern that matches everything reads
  one order once, in a fixed amount of memory. `COUNT(*)`, `GROUP BY`, joins,
  `ORDER BY`, `LIMIT`, `DESCRIBE`, `CONSTRUCT` and the multi-threaded
  aggregation all see the same de-duplicated triples as the merge would give.
  The price of de-duplicating is that the count of every triple of a many-quad
  file reads every quad of one order: a union `COUNT(*)` is a pass over the
  quad section, not an answer from a directory.
- The common converted-file shape — **empty default graph, exactly one named
  graph** — stays a zero-copy borrow of that graph's index.
- **Any other layout materializes the merged index** for the query: a file with
  a container per graph, or a quad index written before `0x07`. On a
  lazily-opened remote file that means faulting the index tiles of every
  named graph, and a large file may not fit in memory. The answer still
  carries a `materialized-union` hint saying so (the warnings of the CLI and
  of the clients). `rete convert` rewrites such a file as a `0x07` quad index.
- The playground's progressive and community-split strategies answer from
  default-graph structures, so a union run is evaluated on the whole index
  instead (the result line says so) rather than silently answering with
  standard semantics.
- A live `SERVICE` endpoint keeps standard semantics: a live endpoint decides
  its own dataset.

## Output views & query shapes

The playground renders one result several ways — Table, Graph, Map, Time,
TTL/JSON-LD — and each view expects a particular query shape (a geometry column
for Map, a year/date column for Time, …). That matrix lives with the rest of the
playground documentation: see
[Playground — output views](playground-guide.md#output-views).

## Federation: `SERVICE`

SPARQL 1.1 federated query is supported: a `SERVICE <endpoint> { … }` block is
shipped (as written) to the remote SPARQL endpoint at evaluation time and its
solutions join the surrounding pattern on shared variables — so one query can
span a `.rete` file *and* a live endpoint (Wikidata, DBpedia, …):

```sparql
# Local entities enriched with live DBpedia labels, in one query.
SELECT ?book ?label WHERE {
  ?book <http://ex/about> ?ent .
  SERVICE <https://dbpedia.org/sparql> {
    VALUES ?ent { <http://dbpedia.org/resource/Douglas_Adams> }
    ?ent rdfs:label ?label . FILTER(lang(?label) = "en")
  }
}
```

Notes:

- rete can also **be** the endpoint: `rete serve <file>` (see [cli](cli.md))
  exposes a `.rete` over the SPARQL Protocol — queries *and* SPARQL Update —
  so one rete file can `SERVICE` against another rete served live.
- `SERVICE SILENT` follows the spec: a failed call degrades to one empty
  solution instead of failing the query.
- To a live endpoint the block is sent **as written** (no bound join), so keep it
  selective — an unconstrained pattern asks the remote endpoint for everything
  it knows. Put `VALUES`/constants inside the block, as above.
- The engine performs no I/O itself: the CLI and the browser client attach the
  HTTP transport (`ServiceClient`); in the browser the endpoint must allow
  CORS (the big public ones do).
- `SERVICE ?endpoint { … }` (a variable endpoint) is not supported.

### `SERVICE` over a `.rete` file

`SERVICE <https://host/path/file.rete> { … }` opens that file and evaluates the
block against it, joined with the rest of the query. Two files, one query, no
server anywhere:

```sparql
SELECT ?name ?title WHERE {
  ?p <http://ex/name> ?name .                       # the file being queried
  SERVICE <https://data.example/works.rete> {       # another file, read by ranges
    ?p <http://ex/wrote> ?w . ?w <http://ex/title> ?title
  }
}
```

An IRI is a file when the first bytes of what it points to are the `RETE`
magic number, whatever the name or `Content-Type`; anything else is a SPARQL
endpoint, as before. The verdict is cached per IRI for the session, so a
file is opened once and an endpoint probed once (a few small requests; a
name ending in `.rete` that is not a file is an error, not a POST).

The two files have different dictionaries, so the join is on terms, not ids.
When the block is one set of triple patterns and the outer side has at most a
sixteenth as many distinct values as the block has rows (estimated from the
tile directories), the outer rows go to the file in batches of 256 as a
`VALUES` join on the shared variables: each term is looked up in the file's
dictionary, a term the file lacks matches nothing and reads no tile, and a
term it has reads the tiles that hold it. Otherwise the block is evaluated
whole, once, and joined; a block under 65,536 rows is always evaluated whole,
which costs less than looking up. A block with `OPTIONAL`, `UNION`,
`FILTER`, `GRAPH`, a sub-select or a path is always evaluated whole, so put
the selective part (constants, `VALUES`) inside it.

- The block sees the file's default graph; `GRAPH <g> { … }` and `GRAPH ?g { … }`
  inside it address the file's named graphs. `--union-default-graph` and
  `--entail` apply to the query, not to the file the block reads.
- Blank nodes of two files never join.
- `SERVICE SILENT`: a file that cannot be opened or read gives the single
  empty solution. Without `SILENT` it is an error, never fewer rows. A
  `SERVICE` inside a block sent to a file is refused.
- Bytes fetched from the file and rows held count against the query's
  [limits](#limits).
- `OPTIONAL { SERVICE … }`, `FILTER` across both sides and a `SERVICE` first in
  the group behave as for any other pattern.

Who may name what is the caller's choice. `rete sparql` and `rete sparql-url`
open `http(s)` files; a local file only by name, `--service-file IRI=PATH`
(repeatable, the IRI is just the name the query uses), or any `file:` IRI with
`--allow-local-service`. `rete serve` opens none. In Rust the caller installs a
`FileServices` with a `ReteOpener`, or registers open graphs under an IRI
(`register`); Python has `g.query(q, services={iri: other})` and
`g.register_service(iri, other)`. The browser opens `.rete` IRIs over its range
reader (worker only); other IRIs are endpoints and are not probed. In the
[playground](federation.md#two-ways-the-sources-strip-or-service-in-the-query) a
dataset held in memory runs such a query in that worker too, and a file that
stops answering mid-query is an error, not fewer rows.

## RDF-star

rete stores statements **about statements** — the natural home for provenance
and annotation (who recorded a fact, when, with what confidence) — and reads
both ways of writing them. RDF 1.2 has a *triple term* `<<( s p o )>>` as the
object of a statement, and a *reifier*, an ordinary node with
`?r rdf:reifies <<( s p o )>>`. RDF-star has a *quoted triple* `<< s p o >>`
as the subject or object of another triple. The stored token is the same for the
triple term and the quoted triple, `<<s p o>>`; what differs is the data around
it, and the query syntax that finds it (below). RDF 1.2 is the default
everywhere.

```turtle
:occ1 a :BarnSwallow .
# annotate the statement above:
<< :occ1 a :BarnSwallow >> :recordedBy :jsmith ;
                           :individualCount 5 ;
                           :observedOn "2023-05-01"^^xsd:date .
```

**Ingest & storage.** Quoted triples parse from **N-Triples-star**,
**Turtle-star** and their **RDF 1.2** equivalents (`rete build data.ttls`,
`rete validate`) and are stored as ordinary dictionary terms — no format change,
no version bump, and an old reader stays forward-compatible. A file that
contains any quoted triple sets a header flag (`FLAG_HAS_QUOTED_TRIPLES`), so a
plain-RDF consumer can tell from the header alone, without scanning; `rete info`
shows it. Quoted triples round-trip losslessly through `rete export`, and
`rete verify` covers them.

**Input surface.** In Turtle/TriG, `<< s p o >>` is a quoted triple under
RDF-star and a *reifier* under RDF 1.2, so `rete build` and `rete validate` take
`--quoted-triple-syntax rdf12|rdf-star` (default `rdf12`) to say which. Under
`rdf12` a reifier expands to `_:r rdf:reifies <<( s p o )>>` plus a statement
about `_:r`: ordinary triples. A query takes the same flag and the same two
values (below), so a file and the queries over it can both be RDF 1.2, or both
RDF-star; the two are different data models and rete stores whichever one the
file actually contains. See
[`rete build`](cli.md#quoted-triple-syntax-on-input).

**Export surface.** `rete export --format nq|ttl|trig` writes the ratified
**RDF 1.2 triple term** `<<( s p o )>>` by default — that is what current
parsers read — and `--quoted-triple-syntax rdf-star` writes the stored
`<<s p o>>` surface instead. Both re-ingest losslessly; see
[Triple-store interop](interop.md#quoted-triples-two-surfaces-one-graph) for
which consumer takes which. RDF 1.2 places a triple term in *object position
only*, so a subject-position quoted triple is refused by name under `rdf12`
rather than written as something no parser accepts.

**Query — SPARQL 1.2 (the default).** `<<( s p o )>>` is a **triple term**: a
pattern for the statement itself, with constants or inner variables, in a
pattern, `VALUES`, `BIND` or a `CONSTRUCT` template. It matches the stored
token `<<s p o>>`, so it finds triple terms written in either surface:

```sparql
SELECT ?s ?t WHERE { ?snapshot oc:inserted <<( ?s dcterms:title ?t )>> }
```

`<< s p o >>` is a **reified triple**, and `~` and `{| … |}` name and annotate
one. They are sugar for `?r rdf:reifies <<( s p o )>>`, the shape RDF 1.2 data
has (a reifier is an ordinary node; a file built from RDF 1.2 input holds
exactly these triples):

```sparql
# the source recorded on a reifier of the statement
SELECT ?src WHERE { << :a :b :c >> :source ?src }
# = SELECT ?src WHERE { ?r rdf:reifies <<( :a :b :c )>> . ?r :source ?src }

# inner variables; the reifier is a blank node unless you name it with ~
SELECT ?o ?src WHERE { << :a :b ?o ~ ?r >> :source ?src }

# an annotation: the triple, and a reifier of it that carries the annotation
SELECT ?a ?c ?w WHERE { ?a :b ?c {| :source ?w |} }
# = ?a :b ?c . ?r rdf:reifies <<( ?a :b ?c )>> . ?r :source ?w
```

A reified triple is refused where SPARQL 1.2 forbids one (an expression,
`VALUES`). The grammar is the SPARQL 1.2 one (`spargebra` 0.4, `sparql-12`);
rete expands the forms above and hands the result to its own parser, and
`SELECT *` keeps the order the variables are written in. Annotations and named
reifiers join their parts with `TRIPLE()` rather than scanning, so they cost
what the written-out form costs: one pass over the annotations, a lookup when
the statement is known. An open pattern `<< :a :b ?o >> :source ?x` with
nothing but the reifier to start from reads every `:source` triple, as the
written-out form does.

**Files built the RDF-star way.** A file built with `--quoted-triple-syntax
rdf-star` (or from N-Triples-star) holds a quoted triple as the *subject* of
the annotating statement, with no `rdf:reifies`. A SPARQL 1.2 reifier pattern
does not find it, and an RDF-star pattern does not find a reifier. Say which
you mean:

| query | file built from RDF 1.2 (reifiers) | file built the RDF-star way (quoted subjects) |
|---|---|---|
| `<< s p o >> :q ?v`, default | the rows | none |
| `VERSION "1.1"` first, or `--quoted-triple-syntax rdf-star` | none | the rows |
| `<<( s p o )>>` as an object, either | the rows | the rows (the token is the same) |

`VERSION "1.2"` and `VERSION "1.1"` at the top of a query (they may follow the
`PREFIX` lines) pick the reading for that query; without one, the setting of
the command applies: `--quoted-triple-syntax rdf12|rdf-star` on `rete sparql`,
`sparql-url`, `federate`, `serve` and `local`; `quoted_triple_syntax` on
`QueryOpts` in Rust and on `query()` in Python; the same for SPARQL Update.
`rdf12` is the default everywhere. The two readings are not merged into one
default, on purpose: matching both a reifier and a quoted subject makes every
reifier pattern a union of two scans, the second of which finds nothing in a
file of either pure kind, and in a file that holds both the same statement
would answer twice. The starter queries of the star layer in a dataset card
begin `VERSION "1.1"` for that reason; every release ignores a `VERSION` line.

Text the engine writes from a parsed query for itself (a `SERVICE` block, the
`WHERE` of an update) spells a quoted triple `<<( s p o )>>`, which reads the
same under both.

**SPARQL 1.2 functions.** `LANGDIR(l)` (`"ltr"`, `"rtl"` or `""`),
`hasLANG(l)`, `hasLANGDIR(l)`, `STRLANGDIR(s, lang, dir)`, and the term
functions `TRIPLE`, `SUBJECT`, `PREDICATE`, `OBJECT` and `isTRIPLE` (a triple
term is an ordinary value: it compares with `=` and `sameTerm`, and sorts after
every other kind in `ORDER BY`):

| Function | Result |
|---|---|
| `isTRIPLE(t)` | whether `t` is a triple term |
| `SUBJECT(t)` / `PREDICATE(t)` / `OBJECT(t)` | the component of a triple term |
| `TRIPLE(s, p, o)` | build a triple term from three terms |
| `LANG(l)` | the language tag, without the direction (`"ar"` for `"x"@ar--rtl`) |
| `LANGDIR(l)` / `hasLANG(l)` / `hasLANGDIR(l)` | the base direction, whether there is a language, whether there is a direction |
| `STRLANGDIR(s, lang, dir)` | a directional language string; `dir` is `"ltr"` or `"rtl"` |

String functions keep the direction of their argument, and two strings are
compatible only when language and direction agree.

```sparql
# Equivalent to the inner-variable pattern above, spelled with the built-ins:
SELECT ?occ ?who WHERE {
  ?qt :recordedBy ?who
  FILTER(isTRIPLE(?qt))
  BIND(SUBJECT(?qt) AS ?occ)
}
```

`CONSTRUCT` (and `rete serve`'s SPARQL Update) may build triple terms in their
templates. Nested terms (`<<( <<( … )>> :p ?o )>>`) work.

**Results.** SPARQL Results JSON writes a directional literal as
`{"type":"literal","value":"x","xml:lang":"ar","its:dir":"rtl"}` and a triple
term as `{"type":"triple","value":{"subject":…,"predicate":…,"object":…}}`,
each part a term of its own; the readers (`SERVICE` to an endpoint, the
playground) take both, and an older `"xml:lang":"ar--rtl"` too. The text output
and the CSV and TSV downloads of `rete-server` print a triple term as
`<<( s p o )>>`. JSON-LD 1.1 and HDT have no triple terms, so `rete export` of
a file that holds them to either format is refused rather than written wrong.

**You do not have to write the first one.** A dataset built with `--card` whose
statements quote other statements ships a `qt-*` family of starter queries in
its [dataset card](dataset-cards.md#querying-the-star-layer), instantiated with
its own annotation vocabulary — what gets said about statements, who says it,
and how much of the data is qualified — and every one of them is run against the
finished file at build time, so a shipped query is one that answers. Those bodies are
RDF-star queries, so each starts `VERSION "1.1"`.

**RDF 1.2 everywhere.** N-Triples, N-Quads, Turtle, TriG and RDF/XML are read as
RDF 1.2 by default: triple terms `<<( s p o )>>`, reifiers `<< s p o >>` and
`<< s p o ~ :r >>`, annotations `{| … |}`, `VERSION "1.2"` / `@version`, base
directions `"…"@lang--dir` (RDF/XML: `rdf:parseType="Triple"`, `its:dir`,
`rdf:version`, `rdf:annotation`), all mapped to the one stored token `<<s p o>>`
and ordinary triples. RDF 1.2 **base-direction strings** are modelled:
`DATATYPE` reports `rdf:dirLangString`, `LANG` returns the language tag without
the direction, and `LANGDIR`, `hasLANG`, `hasLANGDIR` and `STRLANGDIR` exist.
The way back is `--quoted-triple-syntax rdf-star` on input and on queries, and
the same flag on `rete export` for the output spelling.

## Reasoning (OWL 2 QL)

rete answers ontology-mediated queries by **rewriting the query**, not by
materializing entailments. That is the OWL 2 QL idea, and it is the profile that
fits a cloud-native, range-queried file: the TBox is small, the ABox is huge and
maybe remote, so instead of baking inferences into the data (bloating the file,
forcing a rebuild — what `rete build --materialize` does) the *query* is expanded
so that evaluating it over the **raw** data yields the entailed answers. A remote
`.rete` becomes ontology-aware with no rebuild, and only the bytes the rewritten
query touches are fetched.

Reasoning is **opt-in** — `rete sparql|sparql-url … --entail`, or the playground's
**🧠 Reason** toggle. A plain query is never changed.

**What is entailed** (the RDFS-plus core of OWL 2 QL):

| Axiom | A query for … also returns … |
|---|---|
| `rdfs:subClassOf` | `?x a C` → instances of every subclass of `C` (transitively) |
| `rdfs:subPropertyOf` | `?x P ?y` → pairs related by any subproperty of `P` |
| `rdfs:domain` | `?x a C` → subjects of a property whose domain is `⊑ C` |
| `rdfs:range` | `?x a C` → objects of a property whose range is `⊑ C` |
| `owl:inverseOf` | `?x P ?y` → pairs `?y Q ?x` for any `Q` inverse to `P` |
| `owl:someValuesFrom` (`A ⊑ ∃P`) | `?x P ?_` (existential object) → every `?x` that is (transitively) an `A` |
| existential inverse (`A ⊑ ∃P⁻`) | `?_ P ?x` (existential subject) → every such `?x`, via `P`'s inverse |
| `domain`/`range` ∘ `subPropertyOf` | type inferred through a *subproperty* of a domain/range-declared property |

```sparql
# Over gbif-birds (occurrences are typed to their SPECIES, and each species has a
# subClassOf chain up to :Aves). WITHOUT reasoning this matches nothing directly;
# WITH --entail it returns real occurrences via the taxonomy — no hand-written path.
SELECT ?o WHERE { ?o a <https://w3id.org/rete/gbif/taxon/class/Aves> } LIMIT 20
```

**How** — the TBox is read from the file's **default graph** (the
`subClassOf` / `subPropertyOf` / `domain` / `range` / `inverseOf` statements,
a few scans of small predicates) and its hierarchies are closed before the query
runs. An atom then becomes the **distinct union** of the asserted patterns that
entail it: `?x a C` → `?x a D` for every `D ⊑* C`, plus `?x p ?_` for every
property `p` whose domain is `⊑* C`, plus `?_ q ?x` for every `q` whose range
is; `?x P ?y` → `?x Q ?y` for every `Q ⊑* P`, plus `?y R ?x` for the inverses.
The TBox applies inside `GRAPH` and under `FROM` too.

- **One row per entailed triple.** A work typed both `fabio:Expression` and
  `fabio:JournalArticle` is an Expression once: `COUNT(?s)` over
  `?s a fabio:Expression` gives the number of works, not of type statements
  (on OpenCitations' sample, 258,268 rather than 508,044). Each source is read
  in subject order and the sources are merged, so the duplicates are dropped
  without holding the answer set; `LIMIT` still stops early. A class with many
  subclasses that cover most of the typed nodes is read as one scan of
  `rdf:type`. Joined with rows that already bind the subject, the atom is a
  check: the subject's own types are read once per row.
- **Gated per atom.** A class gets a domain (range) branch only for the
  properties whose domain (range) is `⊑* C`, and a class or property the file
  never uses adds nothing. An atom reasoning cannot extend is left exactly as
  written, so one unrelated `rdfs:domain` axiom no longer slows every class
  atom of every reasoned query.

The reasoning reaches nested patterns (`UNION` / `OPTIONAL` / subqueries).

The existential rewrite is **sound by construction**: it fires only when the
object variable is purely existential — it occurs exactly once in the whole query
and is not returned — because an anonymous `∃P` successor can neither be projected
nor joined. Where the object is bound, shared, or in the `SELECT`, the rewrite is
skipped.

**Boundary.** Every DL-Lite_R axiom *type* is covered. The one remaining gap is
the PerfectRef *reduction* step — existential **chaining**, where a shared join
constraint is itself entailed by an existential (e.g. a query joins `?x P ?y`
with `?y a C` and `∃P⁻ ⊑ C` makes the `?y a C` atom redundant). That query shape
is rare, and reasoning is never *unsound* regardless: with it off you get exact
matches; with it on you get the entailed answers for the supported cases — it can
only ever be *incomplete* for that one chaining shape. The whole-graph RL reasoner
(`rete reason` / the Coherence tab) is a separate, materializing tool for
coherence checking.

## Expression errors {#errors}

A SPARQL expression evaluates to an RDF term **or to an error**: a function
given the wrong kind of argument (`CONTAINS` on an IRI), an unbound variable, a
division by zero, a term with no boolean value. rete carries that error as a
value of its own and resolves it only where SPARQL 1.1 says to (§17.2, §17.3,
§17.4.1, §18.5.1):

| Where the error meets… | Result |
|---|---|
| any function or operator (`CONTAINS`, `STR`, `+`, `=`, `isIRI`, `sameTerm`, …) | an error |
| `!` | an error. `!CONTAINS(?iri, "x")` is **not** true |
| `\|\|` | `true \|\| error` and `error \|\| true` are `true`; with `false` or another error, an error |
| `&&` | `false && error` and `error && false` are `false`; with `true` or another error, an error |
| `IF(cond, a, b)` | an error in `cond` is an error; only the chosen branch is evaluated |
| `COALESCE(…)` | skipped: the first argument without an error wins (an error if none) |
| `BOUND(?x)` | never an error |
| `x IN (…)` | `true` if some member equals `x`; otherwise an error if a member errored, else `false`. `IN ()` is `false`. `NOT IN` is `!(… IN …)` |
| effective boolean value | `xsd:boolean`, numeric and `xsd:string` literals have one (an ill-typed `"abc"^^xsd:integer` is `false`); an IRI, a blank node, a language-tagged or other-typed literal is an error |
| `FILTER`, `HAVING`, an `OPTIONAL`'s filter | the row is dropped |
| `BIND`, a projected `(expr AS ?v)`, a `GROUP BY` key | `?v` is left unbound; the row stays |
| `ORDER BY` | sorts as "no value", before everything else |
| an aggregate (`COUNT(expr)`, `SUM`, `AVG`, `MIN`, `MAX`, `GROUP_CONCAT`, `SAMPLE`) | the row is left out of the aggregate. `SUM(?x)` over a group where some rows lack `?x` is the sum of the others. With no value in any row: `COUNT`, `SUM` and `AVG` are `0`, `GROUP_CONCAT` is `""`, and `MIN`, `MAX` and `SAMPLE` are unbound |
| `SUM`, `AVG` over a bound value that is not a number; `GROUP_CONCAT` over one that is not a string literal | the aggregate is unbound for that group (§18.5.1.3-4, §18.5.1.7) |

Through v0.3.2 rete turned an error into `false` at the function that raised
it, so `FILTER(!CONTAINS(?iri, "x"))` kept every row, `BIND(!CONTAINS(?iri,
"x") AS ?b)` bound `true`, and `SUM` / `AVG` / `MIN` / `MAX` / `GROUP_CONCAT`
skipped the rows they could not use. Those results were wrong, and the
[CHANGELOG](https://github.com/caviri/rete/blob/main/CHANGELOG.md) lists this as a result-changing fix.

**One deliberate departure from the spec text.** By §18.5.1 an unbound variable
is an error element of its group, and one such element makes `SUM`, `AVG`,
`MIN` and `GROUP_CONCAT` an error. rete did that from 0.3.3 to 0.7.9: a query
that counts the designs of a target and takes `MIN(?kd)` from an `OPTIONAL`
answered 833 designs and no minimum, with no warning. Since 0.7.10 a row
without a value is left out, as SQL does with NULL. Oxigraph follows the spec
text here and returns no value; to get that answer, test for it: `IF(COUNT(?x) = COUNT(*), SUM(?x), 1/0)`.
A bound value of the wrong kind is still an error.

Where rete deliberately differs from Oxigraph 0.5, each time because the spec
text says otherwise: `COUNT(expr)` removes errors and counts the rest
(§18.5.1.2; Oxigraph makes the count unbound); an `AVG` with no value to
average is `0` (§18.5.1.4; Oxigraph makes it unbound); `x IN ()` is `false` and
`x NOT IN ()` is `true` (the examples in §17.4.1.9-10; Oxigraph raises an
error); and the effective boolean value of an ill-typed numeric literal is
`false` (§17.2.2; Oxigraph raises an error).

The boolean built-ins (`isIRI`, `isLiteral`, `isBlank`, `isNumeric`,
`isTRIPLE`, `CONTAINS`, `STRSTARTS`, `STRENDS`, `REGEX`, `LANGMATCHES`) work
outside FILTER too: `BIND(CONTAINS(?label, "x") AS ?hit)` binds an
`xsd:boolean`, or leaves `?hit` unbound on an error. `isNumeric` is true only
for a literal of a numeric datatype with a valid lexical form, so it is false
for the string `"10"`.

## Comparisons and ordering {#compare}

`=`, `!=`, `<`, `>`, `<=`, `>=`, `IN` / `NOT IN`, `ORDER BY`, `MIN` / `MAX`,
`SUM` / `AVG`, arithmetic and the numeric functions read a term by its
**datatype**, as SPARQL 1.1 §17.3 maps each operator to an XPath function.
What a string's text looks like never matters: a string is not a number.

| Operands | `=` / `!=` | `<` `>` `<=` `>=` |
|---|---|---|
| two numbers (`xsd:integer`, `decimal`, `float`, `double` and the types derived from them, such as `xsd:int`) | by value, with type promotion: `1 = 1.0` and `"01"^^xsd:integer = 1` are true; integers and decimals compare exactly; a `NaN` equals nothing, itself included; `-0 = 0` | by value; any comparison with `NaN` is false |
| two strings (simple literals or `xsd:string`) | by code point: `"01" = "1"`, `"1.0" = "1"`, `"1e3" = "1000"` and `"inf" = "Infinity"` are **false**; `"NaN" = "NaN"` is true | by code point, so `"10" < "9"` |
| two language-tagged literals | same text and same tag (tags compare case-insensitively: `"a"@en = "a"@EN`) | when the tags match; otherwise a type error |
| two `xsd:boolean`s | by value (`"1"^^xsd:boolean = true`) | `false < true` |
| two `xsd:dateTime`s, or two of another date/time type (`date`, `time`, `gYear`, `gYearMonth`, `gMonth`, `gDay`, `gMonthDay`) | by value, timezones applied: `"2020-01-01T00:00:00Z" = "2020-01-01T01:00:00+01:00"`. A value with a timezone and one without less than 14 hours apart cannot be decided without an implicit timezone, which rete does not assume: a type error | by value; the same pair is a type error |
| two durations (`xsd:duration`, `dayTimeDuration`, `yearMonthDuration`) | by value: `PT60M = PT1H`, `P1Y = P12M` | by value where XSD orders them (`P1M` vs `P30D` is a type error) |
| an IRI or blank node and anything | equal only to the same term | a type error |
| two different literals of a datatype rete does not know, or of a known one with an invalid text (`"abc"^^xsd:integer`) | a type error (RDFterm-equal, §17.4.1.7); the same term is equal to itself | a type error |
| two literals of different known kinds (a string and a number, a date and a boolean) | `=` is false, `!=` true | a type error |

`IN` is a chain of `=`. `sameTerm` is term identity, with no value
comparison: `sameTerm(1, 1.0)` is false.

`"x"` and `"x"^^xsd:string` are **one term** (RDF 1.1), so they are equal,
`sameTerm`, and match each other in a pattern, a join or `VALUES`. rete stores,
computes and returns the plain spelling. A file built before 0.4.0 from
N-Triples/N-Quads may store the typed one: a plain constant still matches it,
and results show it plain. Only a file that stores *both* spellings of the same
string keeps them apart (as two dictionary terms) until it is rebuilt.

`ORDER BY` puts no value first, then blank nodes, IRIs, literals and quoted
triples (§15.1). Among literals: first text — simple, `xsd:string`,
language-tagged literals, literals of an unknown datatype and ill-typed values
such as `"820"^^xsd:gYear` (XSD wants four digits), together by text, then
datatype, then tag, so labels with and without a tag sort alphabetically
together — then numbers by value (a `NaN` after every number), booleans,
date/time values and durations. Within one kind this is the `<` above. The
order between kinds is implementation-defined in SPARQL; rete's puts text
first so that a stray string or an ill-typed date never tops an `ORDER BY
DESC(…)` or a `MAX`. `MIN` / `MAX` use the same order (§18.5.1.5-6).

`SUM`, `AVG`, `+ - * /` and `ABS` / `CEIL` / `FLOOR` / `ROUND` take numbers:
a string is a type error there, whatever its text. When your data holds
numbers as strings, cast them — `xsd:integer(?year) > 2000`,
`SUM(xsd:decimal(?amount))` — or compare them as text on both sides,
`?year > "2000"` (fine for same-length years, wrong for `"999"`).

Through 0.3.6 rete compared any two terms numerically when both texts parsed
as numbers and by their token text otherwise, so `"01" = "1"`, `"1e3" = "1000"`
and `"inf" = "Infinity"` were true, `"NaN" = "NaN"` was false, `?x < 5`
compared strings with numbers, and `ORDER BY` put literals before IRIs. The
[CHANGELOG](https://github.com/caviri/rete/blob/main/CHANGELOG.md) lists this
as a result-changing fix. An `=` that is false only because a string's text
spells the number it is compared with (`"2020" = 2020`) is reported as a hint,
and a comparison with no defined operator as a type error; see
[warnings](#warnings).

Where rete differs from Oxigraph 0.5, because the spec says otherwise:
`NaN < 1` is false (Oxigraph: an error), `NaN <= NaN` is false and
`<a> <= <a>` a type error (Oxigraph: true, from its identity shortcut),
`false < true` is true (Oxigraph: an error), and a zoned and an unzoned
date/time less than 14 hours apart are a type error under `=` (Oxigraph:
false; the W3C test `open-world/date-2` requires the error). Language tags:
rete keeps a tag as the data spells it, so `sameTerm`, joins and `DISTINCT`
see `"a"@EN` and `"a"@en` as different terms, while `=` treats them as equal;
Oxigraph lower-cases tags when it loads data.

## Numbers {#numbers}

### Arithmetic and types {#arithmetic}

`+ - * /`, unary `-`, `SUM`, `AVG`, `ABS`, `CEIL`, `FLOOR`, `ROUND` and the
numeric casts keep a number's XSD type and never pass through a double unless
an operand is a float or a double (SPARQL 1.1 §17.3, XPath F&O numeric
promotion). A fast path that reads numbers from variables and the general path
that reads terms are the same code.

| Operands | Result |
|---|---|
| integer, integer (`xsd:integer` and the types derived from it: `xsd:int`, `xsd:long`, `xsd:nonNegativeInteger`, …) | `xsd:integer`; `/` gives `xsd:decimal` |
| integer, decimal | `xsd:decimal` |
| `xsd:float` with an integer or a decimal | `xsd:float` |
| `xsd:double` with anything | `xsd:double`; `xsd:float` with `xsd:double` is `xsd:double` |
| `SUM` | the promoted type of its values; an empty group is the integer `0` |
| `AVG` | `SUM / COUNT`, so a decimal for integers; an empty group is the integer `0` |
| `ABS`, `CEIL`, `FLOOR`, `ROUND`, `trunc` | the argument's type |

`xsd:float` and `xsd:double` are IEEE: `1e0 / 0` is `INF`, `0e0 / 0` is `NaN`.
A division of integers or decimals by zero is an error, so `?r` stays unbound.

**Integers** are 128-bit: from -170141183460469231731687303715884105728 to
170141183460469231731687303715884105727. A result outside that range is an
error (unbound, counted as an `overflow` [warning](#warnings)), never a wrapped,
saturated or rounded number. `SUM` is an error in the same case. An integer
literal outside the range, as an operand, is the same error, not a double.
Comparison and `ORDER BY` of integers and decimals are exact up to 38 digits.

**Decimals** are a scaled 128-bit integer, so up to 38 digits and 38 places.
`+`, `-` and `*` are exact while the result fits; a result that needs more
digits is rounded half to even to the most that fit (the work is done in 256
bits, so it is rounded once). `/` gives 34 significant digits, rounded half to
even, or fewer when the quotient is exact: `1 / 3` is
`0.3333333333333333333333333333333333` and `1 / 8` is `0.125`. `0.1 + 0.2` is
`0.3`.

**Lexical forms** of computed values are canonical: integers as `3`, decimals
with at least one place and no exponent (`1.0`, `0.5`), doubles and floats as
`3.0E0`, `1.5E-5`, `INF`, `-INF`, `NaN`. `xsd:string(x)` of a number is XPath's
`fn:string`: `1000` for the double `1.0E3`, `1.0E7` from `1e7`. Values read
from the data keep their lexical form as stored.

**Casts.** `xsd:integer(x)` truncates toward zero and is an error for `NaN`, an
infinity or a value outside the range. `xsd:decimal(x)` of a double takes the
shortest digits that read back as the double (`xsd:decimal(0.1e0)` is `0.1`).
`xsd:double("1.5")` is `1.5E0`.

Before 0.8 rete computed all of this in `f64`: a whole result was always
`xsd:integer`, integers above 2^53 lost digits, a product above 2^63
saturated, and a quotient had 15 digits.

### Math functions {#math-functions}

The XPath F&O 3.1 functions in `http://www.w3.org/2005/xpath-functions/math#`
(declare `PREFIX math: <http://www.w3.org/2005/xpath-functions/math#>`), written
as in Jena and GraphDB: `math:pi()`, `math:exp(x)`, `math:exp10(x)`,
`math:log(x)`, `math:log10(x)`, `math:pow(x, y)`, `math:sqrt(x)`,
`math:sin(x)`, `math:cos(x)`, `math:tan(x)`, `math:asin(x)`, `math:acos(x)`,
`math:atan(x)` and `math:atan2(y, x)`.

An argument is a number of any type, read as an `xsd:double`; the result is an
`xsd:double`. An unbound argument gives an unbound result; a string, an IRI or
another non-number is a type error. The special cases are F&O's: `math:log(0)`
is `-INF`, `math:log(-1)` is `NaN`, `math:sqrt(-1)` is `NaN`,
`math:pow(x, 0)` is `1` even for a `NaN` `x`, `math:pow(1, y)` is `1` even for
a `NaN` `y`, `math:pow(-8, 0.5)` is `NaN`, `math:pow(0e0, -1)` is `INF` and
`math:pow(-0e0, -1)` is `-INF`, and `math:atan2` takes its quadrant from the
signs of both arguments, zeros included (`math:atan2(-0e0, -1)` is `-π`).

### OpenMath symbols {#openmath}

A symbol of an OpenMath content dictionary, as the IRI
`http://www.openmath.org/cd/<cd>#<name>`, can be called as a function. It is
an alias of the function in the table; nothing else of OpenMath is read. This
is for queries over equations stored as trees whose operators are OpenMath
IRIs: the query builds the arithmetic from the stored symbols.

| Symbol | Same as | Arguments |
|---|---|---|
| `arith1#plus`, `arith1#times` | `+`, `*` | one or more, folded left; one argument is returned if it is a number |
| `arith1#minus`, `arith1#divide` | `-`, `/` | two |
| `arith1#unary_minus` | unary `-` | one |
| `arith1#power` | `math:pow` | two |
| `arith1#root(a, n)` | the real n-th root, a double | two. A negative `a` with an odd integer `n` gives the real (negative) root; with any other `n` it is `NaN`; `n = 0` is `NaN`. An exact root of an integer is exact: `root(8, 3)` is `2.0E0` |
| `arith1#abs` | `ABS` | one |
| `transc1#exp`, `ln`, `sin`, `cos`, `tan`, `arcsin`, `arccos`, `arctan` | `math:exp`, `log`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan` | one |
| `transc1#log(base, x)` | log of `x` in that base | two, **the base first** (OpenMath's order) |
| `nums1#pi`, `nums1#e` | `math:pi()`, the constant e | none |
| `rounding1#floor`, `ceiling`, `round` | `FLOOR`, `CEIL`, `ROUND` | one |
| `rounding1#trunc` | toward zero, the type kept | one |
| `minmax1#min`, `minmax1#max` | the smallest, the largest | one or more, as separate arguments: `minmax1:max(?a, ?b, ?c)`. The arguments are promoted to the widest of their types; a `NaN` gives `NaN` |

The arithmetic aliases use the exact rules above, so
`arith1:plus(0.1, 0.2)` is the decimal `0.3`. A call with the wrong number of
arguments is an error that names the function. An OpenMath symbol not in the
table is an unknown function, as any other unknown IRI is. A stored expression
tree is not evaluated: only the calls in the query are.

```sparql
PREFIX arith1: <http://www.openmath.org/cd/arith1#>
PREFIX minmax1: <http://www.openmath.org/cd/minmax1#>
SELECT (arith1:plus(?a, arith1:times(?b, ?c)) AS ?v) (minmax1:max(?a, ?b, ?c) AS ?top)
WHERE { ?e :a ?a ; :b ?b ; :c ?c }
```

## Type errors and query warnings {#warnings}

The string functions (`CONTAINS`, `STRSTARTS`, `STRENDS`, `STRBEFORE`,
`STRAFTER`, `REGEX`, `REPLACE`, `STRLEN`, `UCASE`, `LCASE`, `SUBSTR`, `CONCAT`,
`ENCODE_FOR_URI`, the hashes) take **string literals**. Given an IRI, a blank
node, a number or another typed literal, they raise a SPARQL **type error**.
Inside `FILTER` the row is dropped, with no error, and an enclosing `!` does
not rescue it (see [Expression errors](#errors)). In `BIND` or a projected
expression the variable is left unbound instead. rete follows the spec here,
as Oxigraph and Jena do, so these queries return no rows:

| Query | Rows | Why |
|---|---|---|
| `FILTER(CONTAINS(?s, "geneva"))`, `?s` an IRI | 0 | an IRI is not a string: use `CONTAINS(STR(?s), "geneva")` |
| `FILTER(STRSTARTS(?year, "15"))`, `?year` an `xsd:integer` | 0 | a number is not a string: use `STRSTARTS(STR(?year), "15")` |
| `FILTER(REGEX(?s, "geneva"))`, `?s` an IRI | 0 | same: `REGEX(STR(?s), "geneva")` |
| `FILTER(CONTAINS(?label, "Geneva"@fr))`, `?label` is `@en` | 0 | the arguments are *incompatible* (§17.4.3): a tagged needle must carry the haystack's tag. Use `STR()` on both |
| `FILTER(CONTAINS(?label, "geneva"))`, label `"Geneva …"` | 0 | not an error: matching is case-sensitive. Use `LCASE(?label)` or `REGEX(?label, "geneva", "i")` |
| `FILTER(ABS(?note) > 0)`, `?note` the string `"12"` | 0 | `ABS` / `CEIL` / `FLOOR` / `ROUND` need a number, and a string is not one whatever its text: `ABS(xsd:decimal(?note))` |
| `FILTER(?label + 1 > 0)`, `?label` a string | 0 | `+ - * /` take numeric-typed literals only: cast first, `xsd:decimal(?label)` |
| `FILTER(?year > 2000)`, `?year` the string `"2001"` | 0 | `<` is not defined between a string and a number (§17.3): `xsd:integer(?year) > 2000` |
| `FILTER(?year = 2001)`, `?year` the string `"2001"` | 0 | not an error: a string never equals a number, so `=` is false. Reported as a hint |
| `BIND(?n / 0 AS ?r)` | 1, `?r` unbound | division by zero is an error |
| `BIND(?a * ?b AS ?r)`, the product beyond 128 bits | 1, `?r` unbound | an integer result outside the 128-bit range is an error, not a wrapped number; see [Numbers](#arithmetic) |
| `OPTIONAL { ?s ex:age ?a } FILTER(?a > 18)` | rows without an age dropped | a comparison (or `IN`) with an unbound operand is an error |
| `FILTER(LANG(?s) = "en")`, `?s` an IRI | 0 | `LANG` / `DATATYPE` take a literal |
| `BIND(STRDT(?label, xsd:token) AS ?t)`, `?label` is `@en` | 1, `?t` unbound | `STRDT` / `STRLANG` need a simple literal: `STRDT(STR(?label), …)`; `STRDT`'s datatype must be an IRI |

Results are never changed to be helpful. What rete adds is a **side channel**:
every such error is counted, and the query reports **warnings** next to its
results. `rete sparql` and `rete sparql-url` print them to **stderr**, so stdout
stays the result:

```text
$ rete sparql maps.rete 'SELECT ?s WHERE { ?s rdfs:label ?l FILTER(CONTAINS(?s, "geneva")) }'
0 solution(s)
warning: CONTAINS received an IRI as argument 1 in 1 row: a SPARQL type error, which makes a FILTER drop the row, even under ! (BIND leaves the variable unbound); e.g. <http://ex.org/map/geneva-1572>. Hint: wrap it in STR() to match the IRI's text.
```

With `--json`, the result object also gets a `warnings` array. The array is left
out when there is nothing to report. Each entry has these fields:

| Field | Meaning |
|---|---|
| `severity` | `type-error` (an error was raised and absorbed) or `hint` (a suggestion; nothing went wrong) |
| `function` | the SPARQL function, e.g. `CONTAINS`, or for an operator its spelling: `+` `-` `*` `/`, `=` `!=` `<` `<=` `>` `>=`, `IN` |
| `argument` | 1-based argument position; for an operator 1 is the left operand, 2 the right; 0 when the warning is about the pair (`incomparable`, `string-vs-number`) |
| `argKind` | `iri`, `blank-node`, `quoted-triple`, `numeric`, `typed-literal`, `string`, `language-tagged`, `invalid-number` (a numeric datatype whose text is not a number), `language-mismatch`, `unbound`, `invalid-regex`, `not-a-datetime`, `division-by-zero` (argument 2 of `/`), `incomparable` (a comparison whose two operands no operator is defined for), or, for the hints, `case-sensitive` and `string-vs-number` |
| `count` | how many evaluations raised it. A row is evaluated only when it reaches the expression, and LIMIT / ASK stop early, so this is not a count of the data |
| `sample` | the first offending value, cut to 80 characters |
| `hint` | what to change, e.g. `wrap it in STR() to match the IRI's text` |
| `message` | all of the above as one sentence |

Notes:

- **`unbound`** is reported for a bare variable passed to `CONTAINS`,
  `STRSTARTS`, `STRENDS`, `REGEX`, the numeric functions, `LANG`,
  `DATATYPE`, `STRDT` / `STRLANG`, an arithmetic operator, a comparison or
  `IN`. Such a variable usually comes from an `OPTIONAL` that did not match,
  or is misspelled. An error inside a nested call (`CONTAINS(LCASE(?s), …)`,
  `STRLEN(?s) > 3`) is reported once, by the inner function.
- **Comparisons** (`=` … `>=`, `IN`) report an operand that is itself an
  error (most often unbound) and, as `incomparable`, a pair §17.3 defines no
  operator for: a string and a number under `<`, an IRI under `<`, two
  different literals of an unknown datatype under `=`. The message names the
  two kinds (`compared a string with xsd:integer`). An `=` / `!=` / `IN`
  between a string and a number whose value the string's text spells
  (`"2020" = 2020`, false) is reported as a `string-vs-number` **hint**, since
  nothing went wrong but the answer reads as one; see
  [Comparisons and ordering](#compare).
- **Division by zero** is an error for every numeric type in rete, as it
  is for `xsd:integer` and `xsd:decimal` in the spec (for `xsd:double` the
  spec gives `INF`).
- **`invalid-regex`**: rete's regex engine uses Rust syntax, which has no
  look-around and no back-references. An invalid pattern is an error (the row
  is dropped, even under `!`) and is reported along with the parser's message.
- **The case-sensitivity hint** is given only when all of these hold: the
  result is empty, no type error was raised, `CONTAINS` / `STRSTARTS` /
  `STRENDS` / `REGEX` without the `i` flag actually ran on string values and
  returned no match, and the needle is a constant with upper/lower-case
  letters. It says the matching *might* be the reason; rete doesn't claim it is.
- Cost: errors are recorded only where they happen, at most one entry (a
  count and one sample) per function, argument and kind. A query that raises
  no errors does no extra work beyond resetting the counter once per query.
- From Rust: `rete_core::eval_query_with_warnings(&rete, query, opts)` returns
  `(QueryOutput, Vec<QueryWarning>)`. `eval_query` is unchanged.
- **The playground** shows them in a box above the result, in every output
  view, and counts them in the run summary (`0 row(s) · ⚠ 1 warning`).
- **`rete serve`** sends them as response headers, so the body stays the
  standard SPARQL result document: `Rete-Warnings` holds the same JSON array
  (non-ASCII escaped as `\uXXXX`, as a header value must be), and
  `Rete-Warning-Count` the total. Both are left out when there is nothing to
  report. Browsers can read them (`Access-Control-Expose-Headers`). See
  [`rete serve`](cli.html#rete-serve-file---bind-addr---token-t---journal-path---union-default-graph---quoted-triple-syntax-rdf12rdf-star).

A function rete doesn't know is never silently false. An unknown name
(`NOSUCHFN(?x)`) is a parse error, and an extension-function IRI that rete
doesn't implement (e.g. `<http://ex.org/fn#match>(?o)`) fails with
`unsupported query feature: function <http://ex.org/fn#match> is not
implemented`.

## Not supported

These are **rejected with a clear error** — never silently mis-evaluated:

- **`SERVICE ?var`** — federation to a variable-bound endpoint.
- **Extension functions** other than the XSD casts, the `math:` functions,
  the OpenMath symbols above, GeoSPARQL `geof:` and `geo3:` ones — the error names the function IRI.
- Complex `ORDER BY` **key expressions** beyond a bare variable/constant are not
  yet evaluated for ordering.

## Graph names are ids

On a quad-index file a graph variable binds the graph as a dictionary id, and a
later `GRAPH ?g { … }` that reuses it finds the graph by that id: no graph name is
decoded to run the join, the walk or the grouping. Only the names a result
shows are decoded. A file with a graph per container, and any query with `FROM NAMED`,
still compare names.

## Examples

```sparql
# 2-hop join
PREFIX ex: <http://ex/>
SELECT ?z WHERE { ex:Alice ex:knows ?y . ?y ex:knows ?z }

# FILTER + OPTIONAL
SELECT ?p WHERE { ?p ex:name ?n . OPTIONAL { ?p ex:age ?a } . FILTER(BOUND(?a)) }

# GROUP BY with aggregate
SELECT ?p (COUNT(?f) AS ?degree) WHERE { ?p ex:knows ?f } GROUP BY ?p ORDER BY DESC(?degree)

# Named graph
SELECT ?g ?s WHERE { GRAPH ?g { ?s ex:knows ?o } }

# Transitive impact (reverse property path)
SELECT DISTINCT ?d WHERE { ?d ex:dependsOn+ ex:log4x }
```
