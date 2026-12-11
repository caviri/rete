# Federated queries across several `.rete` files

`rete federate` runs **one SPARQL query across many `.rete` sources** — local
file paths and/or `http(s)://` URLs, mixed freely — and merges the results. It is
the answer to "my data is sharded into several files; query them as one."

```sh
rete federate <source…> --query "<SPARQL>" [--json] [--no-route]
```

This is an honest **prototype**: it does *union* federation, not distributed
joins. Read [Limitations](#limitations) before relying on it. (Federating with
a **live SPARQL endpoint**, or joining with another `.rete` file, from *inside*
a query is a different feature — the SPARQL 1.1 `SERVICE` clause, covered in
[SPARQL support](sparql.md).)

The same union+routing federation is also available **in the browser** — the
[playground](#in-the-playground) turns the SPARQL console into a multi-source
one with a "**+ Add source**" button, each source range-queried lazily.

## Why federation works at the term level

<figure class="fig-right">
  <img src="img/federation.svg" alt="How rete federate answers one SPARQL query from several .rete files. The router first reads each file's predicate set from its summary — a few hundred bytes, never the triple index — and skips any file whose predicates cannot match the query. The surviving files each run the query with the ordinary single-file engine and return term-level rows. Those rows are then merged. The merge has to happen on strings because every file has its own dictionary, so the integer ID 42 in one file has nothing to do with ID 42 in another.">
  <figcaption>Each file keeps its own dictionary; the router sends each pattern only to files holding its predicate, then results merge at the term level.</figcaption>
</figure>

Every `.rete` file carries its **own dictionary** — the integer IDs that encode
terms are local to one file. ID `42` in `cites-2021.rete` and ID `42` in
`cites-2024.rete` are unrelated. So you **cannot** merge files by combining their
integer indexes.

Federation therefore works at the **term (string) level**: the query is
evaluated independently on each file with the existing single-file engine, and
the **term-level result rows are merged**. This is exactly correct for
**sharded datasets where each file independently yields complete result rows** —
the citation data below, sharded by citing year, is precisely this shape: each
`cites` edge (and its `date`/`type`) lives wholly within one year-shard, so each
shard produces whole, self-contained answer rows.

## Merge semantics

| Query form  | Merge across sources                              |
|-------------|---------------------------------------------------|
| `SELECT`    | **Union** of solution rows as a **bag**: see [Duplicate rows](#duplicate-rows) for when equal rows collapse. Then `ORDER BY`, `OFFSET` and `LIMIT` are applied to the merged rows; aggregates merged as described [below](#solution-modifiers-and-aggregates). Without `ORDER BY`: source order, then within-source order. |
| `ASK`       | **Logical OR** — true if any source matches.      |
| `CONSTRUCT` | **Union** of constructed triples, a **set** (a triple is reported once).    |

### Duplicate rows

A `SELECT` without `DISTINCT` is a **bag**, as it is on one file: two people named
"Ana" in one source are two rows, and a federation over that one source answers
exactly as the direct query. What federation has to decide is the *same row coming
from different sources*, and it follows what you told it:

| The query / the flag | The same row in several sources | Why |
|---|---|---|
| `SELECT DISTINCT` (or `REDUCED`) | **one row**, across every source | the query asked for a set |
| no `DISTINCT`, `--disjoint` | **added**: a plain bag union, nothing removed | you declared that no triple is stored in two sources, so equal rows are different solutions |
| no `DISTINCT`, default | the **largest** of its counts over the sources | the sources may overlap (the same triple in two files), and this is what one graph holding all of them would answer, without ever undercounting a source |

So with `a` holding "Ana" twice and `b` holding it three times, the default answers
three rows, `--disjoint` five and `DISTINCT` one. A shard whose data is genuinely
disjoint but not declared so can undercount equal rows from different shards; say
`--disjoint` and they are all kept. The rule is applied row by row over the
projected variables (`SELECT *`: over all bound variables); `ORDER BY` and `LIMIT`
see the merged bag, and the `LIMIT` sent to each source needs no `DISTINCT` of its
own, since a source's first `offset+limit` rows are enough for either rule. An
aggregate's per-source rows are never merged by equality (two sources can each count 5);
see below. `CONSTRUCT` is a set of triples whatever the flags.

## Solution modifiers and aggregates

When more than one source is queried, the query's solution modifiers are applied to the **merged** rows, not per source:

- **`ORDER BY`** sorts the merged rows, in the same order as a single file (numbers by value, unbound first). Each key must be a variable the query projects; an expression is refused (bind it with `(expr AS ?k)` and order by `?k`).
- **`OFFSET` / `LIMIT`** cut the merged rows. `LIMIT n OFFSET m` is also sent to each source as `LIMIT n+m` (with `DISTINCT` only if the query has it), an upper bound: no source can contribute more rows than that to the final answer. `OFFSET` without `LIMIT` is applied after the merge only.
- **`DISTINCT`** (and `REDUCED`) removes rows repeated across sources too: see [Duplicate rows](#duplicate-rows).
- **Aggregates**: `MIN` and `MAX` merge exactly. `COUNT(…)` and `SUM(…)` add each source's total per `GROUP BY` key, which counts a triple stored in two sources twice, so they are merged only with **`--disjoint`** (the sources share no triple) and refused without it. `AVG`, `SAMPLE`, `GROUP_CONCAT`, `COUNT(DISTINCT …)`, `HAVING`, and an expression over an aggregate are **refused** with the reason, rather than answered per source. `ORDER BY` and `LIMIT` over the merged groups work (the sources return whole groups).
- A `CONSTRUCT` with `OFFSET` or `LIMIT` is refused (they count solutions, not triples).
- When routing leaves **one** source to query, it answers the whole query itself and none of the above applies.

```sh
rete federate a.rete b.rete --disjoint --query '
  SELECT ?kind (COUNT(*) AS ?n) WHERE { ?p <http://e/kind> ?kind }
  GROUP BY ?kind ORDER BY DESC(?n) LIMIT 3'
```

From a program, the same routing, merge and modifier rules are
`rete_core::federate` (Rust), `rete.federate` (Python, see
[Python](python.md#federation)), `rete_federate()` (R, see [R](r.md#federation)),
`Rete.federate` (Java, see the [Java client](https://github.com/caviri/rete/tree/main/clients/java#federation-one-query-over-several-files))
and `federate()` in the JavaScript client (see [JavaScript](javascript.md#federation));
the caller opens each source. Python and R take `disjoint` for the `--disjoint`
flag, JavaScript `{ disjoint }` and Java `FederateOptions.withDisjoint`. Java has
no time limit.

## Limits {#limits}

`--max-rows-held`, `--max-fetch-mb`, `--timeout-s` and `--max-result-rows` (see
[Query limits](sparql.md#limits)) bound the **federation as a whole**, so one
runaway source or a long list of sources cannot slip past them:

- **Time** is one deadline from the start of the command. Each source is given what
  is left of it, and a source that has not started when it passes is not started.
- **Bytes fetched** are one budget: each source is given what the earlier ones left,
  and the bytes a URL source's *open* fetches count too. The open runs before the
  evaluation can be limited, so that share is checked once the source is done, and
  a source can overshoot by what its open and its last fetches took.
- **Rows held** limits each source's own working relations, and the rows the merge
  holds, counted as they are absorbed (a result far past the limit is not
  accumulated first).
- **Result rows** limit the merged result. Counted as rows are absorbed when nothing
  shrinks them afterwards, else (an aggregate, `OFFSET` or `LIMIT` over the merge)
  on the finished result. With one source queried, the source itself enforces it.

A budget run past stops the command with the same error text as `rete sparql`
(`query budget exceeded: result rows 4 > limit 3`) and exit code 1, and no partial
result. In Rust it is `FederateError::Budget`; in Python `rete.federate(...,
limits={...})` raises `QueryBudgetError`, and in JavaScript `federate(...,
{ limits })` throws `BudgetExceededError`. On `wasm32` they work by marking the
query stopped, as for a single file (see [Query limits](sparql.md#limits)).

## Routing / pruning (default on)

Before evaluating, `federate` reads each source's **predicate set** cheaply from
its pyramid **summary** — the (large) triple **index is never touched** (the same
"summary first" path used by `rete predicates` and `rete summary-url`). It also
extracts the **concrete predicate IRIs** the query constrains on (from the parsed
query's basic graph patterns and property paths). A source whose predicate set is
**disjoint** from the query's predicates **cannot contribute a row** and is
**skipped**.

- `--no-route` disables pruning and queries **every** source.
- A query that pins **no** concrete predicate (every pattern uses a variable
  predicate, e.g. `?s ?p ?o`) cannot be routed — all sources are queried.
- A source with no summary cannot be inspected, so it is **never** pruned.

For local files routing reads a few hundred bytes per source; for URLs it issues
a handful of HTTP **range** requests (header + dictionary + summary) — never the
whole file.

Per-source diagnostics (rows contributed + time), the queried-vs-pruned tally,
and the list of pruned sources are written to **stderr** the merged results go to
stdout.

## Limitations

This is a deliberately honest prototype — it is correct for sharded data and
clear about what it does **not** do.

- **Union only, no cross-file joins** (in `rete federate`; for joins use
  [`SERVICE <file.rete>`](sparql.md#service-over-a-rete-file), which joins two
  files on terms with no server). A solution that needs a triple from file A
  joined with a triple from file B (e.g. `?x` from one shard joined to `?y` from
  another) will **not** be found. Each shard is queried in isolation. Cross-file
  joins need a term-level federated BGP engine that ships intermediate bindings
  between sources — future work.
- **Aggregates that cannot be folded are refused**, not answered per source: see
  [Solution modifiers and aggregates](#solution-modifiers-and-aggregates). A
  *sub*-SELECT with its own aggregate or `LIMIT` is still evaluated inside each
  source, like the rest of the query.
- **Before the fix** applied `ORDER BY`, `LIMIT` and aggregates per source and
  concatenated the results (`ORDER BY` came back unsorted, `LIMIT 5` over two shards
  returned 10 rows, `COUNT(*)` one count per source).

## Real example — OpenCitations, sharded by citing year

The repo ships a real dataset: citations **of the AlphaFold paper**
(`<https://doi.org/10.1038/s41586-021-03819-2>`), sharded by citing year into
`data/opencitations/cites-<year>.rete`. Each shard uses
`<http://purl.org/spar/cito/cites>`, `<http://purl.org/dc/terms/date>`, and
`rdf:type`. (Regenerate with `python3 scripts/fetch_opencitations.py`, then
`for f in data/opencitations/*.nt; do rete build "$f" -o "${f%.nt}.rete"; done`.)

### Federated SELECT across two year-shards

```sh
rete federate data/opencitations/cites-2021.rete data/opencitations/cites-2024.rete \
  --query 'SELECT ?citing WHERE {
             ?citing <http://purl.org/spar/cito/cites>
                     <https://doi.org/10.1038/s41586-021-03819-2> } LIMIT 5'
```

```
  data/opencitations/cites-2021.rete: 5 row(s) in 3.6ms
  data/opencitations/cites-2024.rete: 5 row(s) in 15.6ms
5 solution(s)
federated 2 source(s): 2 queried, 0 pruned (routing on); 5 merged result(s)
?citing=<https://doi.org/10.1001/jama.2021.15728>
?citing=<https://doi.org/10.1002/2211-5463.13301>
?citing=<https://doi.org/10.1002/2211-5463.13316>
?citing=<https://doi.org/10.1002/advs.202102592>
?citing=<https://doi.org/10.1002/advs.202103807>
```

`LIMIT 5` is applied to the merged rows (each shard is asked for at most 5, which
is enough), so five rows come back, not ten. Before the fix it printed 10.

### Routing in action — a predicate-disjoint shard is pruned

Add a source that uses a different predicate (here a shard whose only predicate
is `rdfs:label`, not `cito:cites`). The `cites` query prunes it without ever
reading its index:

```sh
rete federate data/opencitations/cites-2021.rete other-demo.rete data/opencitations/cites-2024.rete \
  --query 'SELECT ?citing WHERE {
             ?citing <http://purl.org/spar/cito/cites>
                     <https://doi.org/10.1038/s41586-021-03819-2> } LIMIT 3'
```

```
  data/opencitations/cites-2021.rete: 3 row(s) in 3.4ms
  data/opencitations/cites-2024.rete: 3 row(s) in 15.8ms
3 solution(s)
federated 3 source(s): 2 queried, 1 pruned (routing on); 3 merged result(s)
  pruned (predicate-disjoint): other-demo.rete
…
```

`--no-route` would instead query all three (the label-only shard contributing 0
rows). For year-shards that all share `cito:cites`, routing keeps every shard —
pruning helps when sources are **heterogeneous** (different predicates per file),
which is the common federation case.

### ASK federation (logical OR)

```sh
rete federate data/opencitations/cites-2017.rete data/opencitations/cites-2024.rete \
  --query 'ASK { ?x <http://purl.org/spar/cito/cites>
                    <https://doi.org/10.1038/s41586-021-03819-2> }'
# → true   (at least one shard has a citation)
```

### URL sources

Sources may be `http(s)://` URLs of `.rete` files hosted on R2, S3, or any
direct origin that honors HTTP **Range** requests — mix them with local paths freely:

```sh
rete federate \
  https://data.graphplaza.com/worldcup2026/worldcup2026-2026-07-12.rete \
  data/opencitations/cites-2024.rete \
  --query 'SELECT ?citing WHERE { ?citing <http://purl.org/spar/cito/cites>
                                          <https://doi.org/10.1038/s41586-021-03819-2> }'
```

Each URL is opened with range reads (header → dictionary → index → pyramid),
never a full download both routing and evaluation fetch only the bytes they need.
The release catalog pins its public R2 objects in `web/datasets.lock.json`; the
catalog audit also verifies that every shard is stable format generation 1 and
exposes `Content-Range` to browser CORS callers.

## In the playground

The [playground](playground.html) brings the same federation to the browser:
**federation is a kind of SPARQL**, so it lives in the SPARQL console rather than
a separate mode. Under the query editor a **Sources** strip shows the current
dataset; a **+ Add source** button federates with another source three ways:

- **From catalog** — any registered dataset (a remote one is range-queried
  lazily; a bundled one is queried in memory);
- **.rete link** — a pasted remote URL, range-queried lazily;
- **SPARQL endpoint** — a live endpoint (`SELECT` / `ASK`) over the SPARQL
  protocol, subject to the endpoint's CORS policy.

Running with **two or more sources** fans the same query out to each and merges
with the CLI semantics above, except that its `SELECT` merge (written in JS) still deduplicates rows across sources, as the older CLI did — `SELECT` union, `ASK` OR, `CONSTRUCT`
triple-union — and a per-source banner reports the rows and bytes each source
contributed. Each source keeps its own lazy reader, so two remote `.rete` files
are read independently and lazily into one merge; it is orchestrated in the
playground's JS over the existing single-source query paths, so no extra engine
code runs. An example can pre-load its partner with one click.

The sources run **at once**: the current dataset on the page's engine worker,
every other remote file on a small pool of engine workers (up to four, fewer
on small devices). A file keeps its worker for the visit, so its blocks and
dictionary stay warm across runs. While a query runs, the output shows:

- a line per source: waiting, running or answered, with its requests, bytes,
  rows and time, and a strip of the file where each mark is a part the engine
  fetched (bright while recent);
- a log of every query a source was asked (the `ASK` probes of a join, each
  step's sub-query) and what it answered;
- for a union `SELECT`, the merged rows as they arrive, with the time to the
  first row.

The whole log stays under the result, closed.

### Two ways: the Sources strip, or `SERVICE` in the query

The playground asks one question across files in two ways, and both stay.

- **The Sources strip.** Add a source, write a plain query, and the playground
  plans it: a join when the patterns split across sources, a union when they do
  not. It fits when you do not know which file holds what, when the partner is a
  live endpoint that should answer whatever the other files cannot, and for a
  sharded dataset.
- **`SERVICE` in the query.** Name the file yourself:
  `SERVICE <https://…/file.rete> { … }`. The engine opens that file by ranges and
  joins on terms ([how](sparql.md#service-over-a-rete-file)). It fits when you
  know which file answers which pattern: the query says so, means the same in the
  CLI, Python and the browser, and carries no strip to share. A source chip with
  an address has a **SERVICE** button that puts `SERVICE <address> { }` at the
  cursor. It works over a remote dataset and over one held in memory (the page
  hands the file to the engine worker, which is allowed to make ranged reads).

For a join they give the same rows. Each example above that adds a partner has a
sibling called *"… (written with SERVICE)"* that asks the same thing with no
partner added; where the two differ the sibling says how. They differ in three
places: a plain query over two sources is a union, so with `SERVICE` you write the
`UNION` yourself; the strip removes duplicate `SELECT` rows across sources, so add
`DISTINCT`; and the strip sends each pattern to every file that can answer it,
where `SERVICE` goes only to the file you named. A `SERVICE` to a live endpoint
is sent as written, with no bound join, so keep the block selective.

If the query has a `SERVICE` **and** sources are added to the strip, the query runs
as written on the dataset, the added sources are not used, and the page says so.
Take the `SERVICE` out to query them as a federation.

### Beyond union — cross-source joins and sharded datasets

The playground goes past the CLI's union: it also does a **term-level cross-source
JOIN** — one BGP split across sources and joined on the shared variables — so the
"cross-file join is not found" limit above is a *CLI* limit, not a playground one.
Queries that can't be split this way (OPTIONAL / UNION / aggregates / property
paths / VALUES) fall back to the union path. So e.g. USTC editions ⋈ the Embassy
books they cite, joined on the book IRI, returns real joined rows across the two
files. How a BGP is split:

- **Every pattern goes to every source that can contribute**, and their rows are
  unioned. Each `.rete` or in-memory source is asked (`ASK`, cached per file for
  the session) whether it has the pattern's predicate, and — when several do and
  the pattern has a constant — whether it has the pattern itself, which is what
  keeps `?b a schema:Book` on the one dataset that has the class while `rdf:type`
  is in all of them. A live endpoint is never asked (it answers anything): it
  takes the patterns no other source has, and the patterns whose subject it bound
  (`?wd wdt:P17 ?c . ?c rdfs:label ?l` — the labels of *its* entities).
- **Patterns only one dataset can answer run together** on it as one sub-query
  (exact: every matching triple is in that dataset). Patterns several datasets
  can answer run one at a time, on each of them.
- **Steps run most-constrained first**, each step's join keys VALUES-injected into
  the next (≤ 250 per hop); a FILTER runs in the first step where all its
  variables are bound. The **🔍 Plan** button shows the routing and the sub-queries
  without running them; after a run, the banner lists each pattern's sources and
  the rows, bytes and requests of its step.

This replaced a router that sent each pattern to **one** source — the one that
bound its subject, whenever that source had the predicate at all. One stray
triple was enough to break it: `crossref-citations.rete` holds a single
`rdfs:label` (in its declaration of `cx:citedDOIAsWritten`), so a title lookup on
citing works went there and the Crossref title join returned 0 rows; now the
label pattern runs on both files and the titles come from `crossref.rete`.

A **sharded dataset** is registered as one logical graph with a `shards: [url0, url1,
…]` list in the catalog; the playground treats `url0` as the primary and the rest as
intrinsic federation partners, so **every query auto-fans across all shards** (union)
and the rows merge — you query it like one dataset (a "⛓ N shards" chip shows in the
Sources strip). This is how a graph too big to build as a single file — e.g. a 600 M-
triple Wikidata split into six independent `--no-pyramid` shards — is served and queried
as one. The path to a bigger graph is just more shards. With a partner added, the
sharded dataset (on either side: a sharded partner brings all its shards) stays one
logical source to the join: a pattern only it can answer runs on every shard that has
it, one subject at a time — a subject's triples live in one shard, but a join between
two subjects may cross shards, so it is joined across shards like a join between
datasets. (Before, every pattern of a sharded dataset with a partner went to its first
shard only.) Without a partner, a query still runs whole on each shard and the rows are
unioned, so a join between subjects in different shards is not found there.

**Worked example — resolve five terms across two ontologies.** The bundled
`chebi-full` (the complete ChEBI ontology, 8.83 M triples) and `chemotion` (a
chemistry ELN graph merged with CHMO + RXNO) share `CHEBI_*` IRIs plus
`rdfs:label`/`rdfs:subClassOf`, but neither resolves every label. Pick either
dataset, open its **Federation** example (it adds the other as a second source),
and run:

```sparql
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX obo:  <http://purl.obolibrary.org/obo/>
SELECT ?term ?label WHERE {
  VALUES ?term { obo:CHEBI_15377 obo:CHEBI_27732 obo:CHMO_0000228 obo:BFO_0000015 obo:CHEBI_23367 }
  ?term rdfs:label ?label
}
```

`chebi-full` answers `water` / `caffeine` / `molecular entity`; `chemotion`
answers `spectroscopy` / `process`; the union resolves all five. The result line
shows the per-source split — no single file has all the answers.
