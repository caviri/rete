# SPARQL 1.1 conformance

How much of SPARQL does rete actually answer correctly? This runs the official
**W3C SPARQL 1.1 query-evaluation test suite** — the canonical
[`w3c/rdf-tests`](https://github.com/w3c/rdf-tests) fixtures: each test ships a
tiny RDF dataset, a query, and the **expected results** — against rete and
scores every test. It is a *correctness* suite (the datasets are a handful of
triples), so it measures **coverage**, not speed; performance is benchmarked
separately on a real graph (see [BENCHMARK](BENCHMARK.html)).

The harness is [`scripts/sparql_conformance.py`](https://github.com/caviri/rete/blob/main/scripts/sparql_conformance.py):
for each `mf:QueryEvaluationTest` it builds a `.rete` from the data, runs the
query through the `rete` CLI, and compares to the expected result — SPARQL
Results JSON/XML (SRX/SRJ) for SELECT/ASK as an unordered multiset, and an **RDF
graph isomorphism** for CONSTRUCT/DESCRIBE.

```sh
python scripts/sparql_conformance.py \
  --rete target/release/rete --suite <rdf-tests>/sparql/sparql11
```

## Scorecard

**312 query-evaluation tests**, byte-for-byte against the W3C expected results.
Measured 2026-10-09 (after the correlated zero-length path fix) against `w3c/rdf-tests` `5e5da96`
(2026-10-02) — the revision pinned in
[`tests/w3c-rdf-tests.rev`](https://github.com/caviri/rete/blob/main/tests/w3c-rdf-tests.rev)
(see [The pinned suite](#the-pinned-suite)).
"n/s" = errored / not supported.

| Category | pass | n/s | notes |
|---|--:|--:|---|
| negation | 12 / 12 | 0 | ✅ full |
| json-res | 4 / 4 | 0 | ✅ full |
| cast | 6 / 6 | 0 | ✅ full — xsd:integer/decimal/float/double/boolean/string |
| bind | 10 / 10 | 0 | ✅ full — in-pattern BIND visible to later FILTER/join |
| grouping | 4 / 4 | 0 | ✅ full |
| bindings (VALUES) | 10 / 12 | 2 | |
| aggregates | 40 / 42 | 2 | GROUP_CONCAT/SUM/AVG/SAMPLE incl. DISTINCT |
| property-path | 30 / 33 | 2 | incl. negated property sets + zero-length on empty data |
| construct | 3 / 5 | 1 | graph-isomorphism check |
| exists | 4 / 6 | 1 | |
| project-expression | 7 / 7 | 0 | ✅ full |
| functions | 73 / 75 | 1 | nearly full — only NOW() + IRI() base resolution |
| entailment | 28 / 70 | 4 | needs `build --materialize` |
| subquery | 7 / 16 | 7 | nested SELECT joins; GRAPH-scoped + RDF/XML data n/a |
| service | 1 / 7 | 6 | `SERVICE` **is** implemented — most of these tests need a live endpoint, which the offline run does not have |
| csv-tsv-res | 0 / 3 | 3 | CSV/TSV result format |
| **TOTAL** | **239 / 312 (76.6%)** | 29 | |

> This total is **measured in CI**, not written by hand. The conformance job runs
> the harness against the W3C suite on every Rust change and fails if the passing
> count drops below `tests/conformance-baseline.json`. It was not always so: the
> figure here read 232 / 75.1% while the engine actually scored 236 / 76.4%, and
> nothing would have caught it moving the other way. It then drifted again, to a
> stale 236 / 309, because only the baseline file is checked, not this page.
> The suite itself also moved: CI used to clone `w3c/rdf-tests` at HEAD on every
> run, so the denominator followed upstream (309 tests in June, 312 by October)
> and the job could change its verdict with no rete commit. It is pinned now.

## The pinned suite

The W3C suite revision lives in **one place**:
[`tests/w3c-rdf-tests.rev`](https://github.com/caviri/rete/blob/main/tests/w3c-rdf-tests.rev),
a single full commit SHA of [`w3c/rdf-tests`](https://github.com/w3c/rdf-tests)
— currently `5e5da96bb06c551ae3ac57d30fec8116f7161b9b` (2026-10-02, 312
query-evaluation tests). CI checks out exactly that commit (sparse, only
`sparql/sparql11`, cached by SHA) and fails if what it got is anything else;
`tests/conformance-baseline.json` names the file in `suite_revision_file`, and
its counts are only meaningful against that commit. The harness prints the
revision it ran against and warns when it is not the pinned one.

**Bumping the suite is a deliberate one-line change** — replace the SHA in
`tests/w3c-rdf-tests.rev`. Do it in its own PR, and in the same PR:

1. re-run the harness against the new commit and regenerate the baseline in
   place (`--json tests/conformance-baseline.json` keeps `_comment` and
   `suite_revision_file`, and updates only the counts);
2. update the scorecard above — the date, the SHA and the per-category rows;
3. explain any change in `pass` that is the suite's doing (new or changed
   tests) rather than rete's, since the two now move separately.

## Coverage notes

**Strong areas.** Negation (`MINUS` / `NOT EXISTS`), JSON results, XSD casts
(with strict lexical validation), and projection expressions are 100%. Property
paths are near-full — including negated property sets (`!(:p1|…|:pn)`) and the
zero-length identity solution on `*`/`?` even against empty data. `BIND` inside
a WHERE pattern is visible to later filters and joins; nested `SELECT`
subqueries are evaluated independently and joined on their projected variables;
the aggregate set is complete (`GROUP_CONCAT` with `DISTINCT`/`SEPARATOR`,
typed computed numerics, 15-significant-digit decimal round-trips). The
built-in function library covers strings (language-tag-preserving
`REPLACE`/`CONCAT`/`SUBSTR`/…, `STRDT`/`STRLANG`, `ENCODE_FOR_URI`,
`LANGMATCHES`), the `MD5`…`SHA512` hashes, the `xsd:dateTime` accessors, and
`IF`/`IN`/`sameTerm` — all in pure Rust, so the same coverage holds in the WASM
client. `CONSTRUCT` answers are verified by graph isomorphism. This matches the
24-operator cross-check against Oxigraph in [BENCHMARK](BENCHMARK.html) — which
runs in CI as of this change. It had not: the differential oracle lives in the
`rete-bench` crate, and every CI invocation excluded that crate, so the test
described in its own header as "a correctness gate" ran nowhere while build
reports went on printing "differential oracle green".

**Out of scope (counted against the total, but not engine bugs):**

- **SERVICE** (7) — `SERVICE` federation is implemented (the block is sent to
  the remote endpoint and joined — see [sparql](sparql.html)); these tests need
  a live endpoint, so they stay out of the offline suite. (Cross-*file*
  federation is a different feature — see [federation](federation.html).)
- **entailment** (≈49) — RDFS/OWL entailment regimes; rete answers these only
  when entailments are baked in at build time (`rete build --materialize`),
  which this run does not do.
- **subquery** (12 n/s) — plain nested `SELECT` *is* evaluated (see above); the
  remaining n/s are GRAPH-scoped subqueries and tests whose data ships as
  RDF/XML, not the subquery feature itself.
- **csv-tsv-res** (3) — the CSV/TSV result serialization isn't implemented.

**Remaining gaps in `functions` (2):** `NOW()` (no wall clock on the
`wasm32-unknown-unknown` target the engine must also compile to) and `IRI()`
relative-base resolution. The non-deterministic builtins `RAND`,
`UUID`/`STRUUID`, `BNODE` work in the browser too (via `getrandom`'s `js`
backend), and an error in an `IF` condition propagates rather than silently
taking the else-branch.

## The same answers, lazily and remotely

The conformance run opens each file **locally (in memory)**. rete's three read
modes — local, **remote-lazy** (HTTP range reads via `sparql_url` /
`sparql-url`), and **remote-cached** (download once, query in memory) — share the
*identical* evaluator; only the byte source differs. So they return identical
results — demonstrated on a real ~12 M-triple graph: the same query yields the same rows whether served locally,
lazily from a CDN, or federated across shards. The tiny conformance fixtures make
per-mode *timing* meaningless — that comparison lives in
[BENCHMARK](BENCHMARK.html), on a graph large enough for it to matter.

## RDF 1.2 and SPARQL 1.2

The same pinned `w3c/rdf-tests` revision carries the RDF 1.2 and SPARQL 1.2
suites (`rdf/rdf12`, `sparql/sparql12`). Two scripts run them against the CLI:
[`scripts/sparql_conformance.py`](https://github.com/caviri/rete/blob/main/scripts/sparql_conformance.py)
on `sparql/sparql12` for the **query-evaluation** tests (results with triple
terms and `its:dir` are compared), and
[`scripts/rdf12_conformance.py`](https://github.com/caviri/rete/blob/main/scripts/rdf12_conformance.py)
for the **RDF 1.2 syntax and evaluation** tests (N-Triples, N-Quads, Turtle,
TriG, RDF/XML) and the **SPARQL 1.2 syntax** tests (queries and updates). The
CI job does not run them yet; the counts below were measured by hand on the
revision above, before and after the change that made SPARQL 1.2 and RDF 1.2
the default.

| suite | before | after |
|---|--:|--:|
| SPARQL 1.1 query evaluation (the table above) | 239 / 312 | 239 / 312 |
| SPARQL 1.2 query evaluation (`sparql/sparql12`) | 19 / 63 | 54 / 63 |
| RDF 1.2 + SPARQL 1.2 syntax and RDF 1.2 evaluation | 386 / 539 | 508 / 539 |

The 539 split as: N-Triples c14n 39 / 41 and syntax 20 / 29, N-Quads c14n 39 / 41
and syntax 19 / 27, Turtle syntax 74 / 74 and evaluation 32 / 32, TriG syntax
35 / 35 and evaluation 26 / 26, RDF/XML evaluation 29 / 31, SPARQL 1.2 syntax
(queries and updates) 195 / 203.

What is left, so the numbers are not read as more than they are:

- **N-Triples and N-Quads, 17 negative-syntax tests.** The reader takes the
  RDF-star spelling `<< s p o >>` and a triple term as a subject on purpose
  (files written for RDF-star load), so the tests that say those are errors
  fail. A literal subject or predicate inside `<<( … )>>`, a bad base direction
  or language tag, and `^^rdf:langString` are refused.
- **Whitespace** between a literal and its `@lang` in four c14n tests (two in
  N-Triples, two in N-Quads), and two RDF/XML evaluation tests (`rdf12-xml-an-13`
  and `-14`, which carry an `rdf:XMLLiteral`; not investigated).
- **SPARQL 1.2 evaluation, 9.** Six `CONSTRUCT` tests whose expected graphs the
  script cannot read (`rdflib` has no RDF 1.2 parser; they are not scored, not
  failed). `ORDER BY` over triple terms sorts them by their stored token, not
  part by part, because the dictionary of a file is in that order and the format
  does not change here (1 test). `!!?v` over an invalid `xsd:boolean` is `false`
  here and an error there (1 test). A `SELECT` expression that reads a variable
  projected earlier in the same `SELECT` is refused by the pinned parser (1
  test).
- **SPARQL 1.2 syntax, 8.** Nested aggregates and a variable repeated in `VALUES`
  are accepted (the SPARQL 1.1 parser does not check them); a triple term in the
  subject position of a triple term is accepted when written in `VALUES` or an
  expression; a list as a triple term is accepted; and a prologue with three `VERSION` lines is
  refused (only the first is read).

The eval comparison of `rdf12_conformance.py` erases blank node labels from both
graphs and compares lines, so it can over-pass on a graph with several blank
nodes; it never under-passes.

## Reproduce

```sh
REV=$(tr -d '[:space:]' < tests/w3c-rdf-tests.rev)     # the pinned suite
git init -q rdf-tests
git -C rdf-tests remote add origin https://github.com/w3c/rdf-tests.git
git -C rdf-tests sparse-checkout set sparql/sparql11 sparql/sparql12 rdf/rdf12
git -C rdf-tests fetch -q --depth 1 --filter=blob:none origin "$REV"
git -C rdf-tests checkout -q FETCH_HEAD
cargo build --release -p rete-cli
python scripts/sparql_conformance.py --rete target/release/rete \
  --suite rdf-tests/sparql/sparql11            # add --relaxed for the value column
python scripts/sparql_conformance.py --rete target/release/rete \n  --suite rdf-tests/sparql/sparql12            # SPARQL 1.2 evaluation
python scripts/rdf12_conformance.py --rete target/release/rete \n  --suite rdf-tests --list                     # RDF 1.2 + SPARQL 1.2 syntax
```
