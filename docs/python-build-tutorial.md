# Python: build a `.rete`, step by step

For one graph built from Python and from the CLI, with the card, the layout and
measured build times, see [Build a .rete, step by step](build-tutorial.md).

This tutorial walks through preparing a `.rete` file from Python with the
`rete_graph.Builder` — a **lazy** builder: every step just records
configuration and returns the builder, so calls chain freely; nothing parses
or builds until you say `run()`. You'll configure the sources, the embedded
Dataset Card, the community pyramid, and the full-text index, then run the
build, verify the result, and export the file.

```sh
uv pip install rete-graph        # rdflib optional: uv pip install rete-graph[rdflib]
```

The whole flow, before we take it apart:

```python
import rete_graph as rete

builder = (
    rete.Builder()
    .add_file("people.ttl")                      # 1. sources
    .card(title="People", license="CC0-1.0")     # 2. dataset card
    .pyramid(algo="louvain")                     # 3. pyramid
    .text_index()                                # 4. full-text index
)
data = builder.run()                             # 5. build
builder.export("people.rete")                    # 6. ship
```

## 1. Start a builder and add sources

A `Builder` starts empty. `add()` queues RDF **text** (`"nt"`, `"nq"`,
`"ttl"`, `"rdfxml"`), `add_file()` queues a file (format inferred from the
suffix), and either accepts a **graph object from another RDF library** —
anything with a `.serialize()` method, e.g. an rdflib `Graph` or `Dataset`:

```python
import rdflib
import rete_graph as rete

people = rdflib.Graph()
people.parse("people.ttl")

builder = (
    rete.Builder()
    .add(people)                                       # rdflib object
    .add_file("places.nt")                             # file, format inferred
    .add("<urn:a> <urn:knows> <urn:b> .")              # inline N-Triples
)
```

All sources merge into one graph. N-Quads sources keep their named graphs
(they become a dataset; rdflib `Dataset` objects round-trip the same way).
Nothing has been parsed yet — the builder only holds text and settings.

## 2. The Dataset Card

A `.rete` file can embed a [Dataset Card](dataset-cards.md) — a data-catalog
record living in the file's metadata section, so the data travels with its own
documentation. `card()` sets the **curated** fields; repeat calls merge:

```python
builder.card(
    title="People & places",                     # short display name
    description="Who knows whom, and where they lived (demo).",
    license="CC0-1.0",                           # SPDX id or a URL
    source="https://example.org/source-dump",    # where the data came from
    created="2026-07-16",                        # ISO date of this snapshot
    example_queries=[                            # starter SPARQL, shown by tools
        "SELECT ?s ?o WHERE { ?s <urn:knows> ?o } LIMIT 10",
    ],
)
```

> **The example above matches the *default graph*.** If your sources are
> N-Quads (or rdflib `Dataset`s with named graphs), a bare `{ ?s <urn:knows> ?o }`
> correctly returns nothing — scope it with `GRAPH ?g { … }`. Details in
> [§2's closing note](#2-the-dataset-card).

Beyond the named keyword arguments, `card()` takes the other curated fields
the card schema defines — the **identity and provenance** ones, the same list as
the CLI's `--card-file`. A keyword that is not on that list is an error
(`TypeError`, naming it): a field of your own goes in `extra={...}` (see
[Custom fields](dataset-card-reference.md#custom-fields-the-extra-bag)).

```python
builder.card(
    version="1.0.0",                             # Croissant requires one
    creators=[{"name": "Ada Lovelace",
               "orcid": "https://orcid.org/0000-0002-1825-0097"}],
    publisher={"name": "EPFL", "ror": "https://ror.org/02s376052"},
    canonical_url="https://data.example.org/people.rete",
    source_date="2026-07-01",                    # the SOURCE's own snapshot date
    derived_from=["https://example.org/source-dump"],
    doi="https://doi.org/10.5281/zenodo.0000000",
    cite_as="Lovelace, A. (2026). People & places.",
    keywords=["people", "places", "demo"],
)
```

Field by field:

| Field | Meaning |
|---|---|
| `title` | Human name of the dataset |
| `description` | A paragraph of context — what, where from, caveats |
| `license` | The data license (SPDX identifier or URL) |
| `source` | Provenance: the upstream dump/API this was built from |
| `created` | Snapshot date (ISO 8601 string) |
| `example_queries` | Runnable SPARQL strings for a newcomer's first click |
| `version` | Dataset version (semver or a date) |
| `creators` | People: `{name, orcid}` — the ORCID as an **IRI**, joinable against the published ORCID graph |
| `publisher` | Organisation: `{name, ror}` — the ROR as an **IRI** |
| `canonical_url` | Where the authoritative copy of this file lives |
| `sparql_endpoint` | A public endpoint serving this dataset |
| `source_date` | The source data's own snapshot date (distinct from `created`) |
| `derived_from` | What this file was derived from (dumps, endpoints, shards) |
| `doi` | The dataset's DOI, as an IRI (`https://doi.org/…`) |
| `cite_as` | Preferred citation text |
| `keywords` | Free-text tags — projected as `dcat:keyword` / `schema:keywords` |
| `base_iri` | An absolute IRI that overrides the derived `signals.base_iri`; needs `derive_card()` (see [Deriving the profile](#deriving-the-profile)) |
| `extra` | A dict of your own fields, bounded as in the CLI |
| `theme` | Controlled-vocabulary IRIs (e.g. EU data themes) — projected as `dcat:theme`; free text is rejected, it belongs in `keywords`. (No curated language field: the card *measures* `languages` from the literals' own tags.) |

The **statistics** — `triple_count`, `quad_count`, `named_graph_count`,
`term_count`, plus the `format_version` — are stamped **automatically** at
build time; you never write them. The card is readable from every client:
`Graph.card()` here (on a *remote* file it fetches only the metadata
section's byte range), `rete card` / `rete info` in the CLI, and the
playground's catalog view.

Beyond plain strings, `example()` embeds a **rich** example — a short title
and the plain-language question alongside the SPARQL — into the card's
starter-query library, where the CLI and playground surface it:

```python
builder.example(
    "SELECT ?o WHERE { <urn:alice> <urn:knows> ?o }",
    title="Who does Alice know?",
    question="Which people does Alice know?",
)
```

After opening the built file (even remotely), `g.examples()` lists every
embedded query, and each entry's `["sparql"]` runs as-is — the dataset ships
its own documentation *and* its own first queries.

### Deriving the profile

`card()` writes the **curated** half. Add `derive_card()` and the builder also
computes the **auto-derived** half — top predicates and classes, vocabularies,
datatype and language histograms, the class-link quotient, top hubs, the
affordance signals, and the tiered starter-query library instantiated with your
graph's own vocabulary:

```python
builder.card(title="People & places", license="CC0-1.0").derive_card()
```

It runs the same code `rete build --card` runs, so the same graph and the same
curated fields produce a **byte-identical card** — the derivation used to live
in the CLI, where no client could reach it ([#152]). Anything `example()` added
is appended to the generated library.

Two things to know before turning it on:

- It is **off by default**, and deliberately: derivation walks the graph twice
  more, so an existing build keeps costing what it always cost and keeps
  producing the bytes it always produced.
- Turning it on **tightens validation**. The curated half is then held to the
  exact rules `rete build --card-file` enforces (reserved top level, `theme`
  must be a controlled-vocabulary IRI, the `extra` bag is bounded), so a card
  this accepts is one the CLI accepts.

What stays CLI-only: the measured starter-query costs in the build record (they
come from *running* the starter queries, which is a benchmark, not a build) and
the JSON-LD / Croissant **projections** (`rete card --format jsonld|croissant`).
The build record itself is written here too: `rete_graph.build_record(image)`
has the `inputs` (file name, size, BLAKE3; `add_file` records the file's name,
`add(text, name=...)` names in-memory text), the `counts` and a `run` block with
the wall time, the phases, the peak RSS and the CPUs, as in the CLI's record.
`RETE_BUILD_RECORD=reproducible` leaves the `run` block out, as in the CLI.

[#152]: https://github.com/caviri/rete/issues/152

One shape to watch: every example query in this tutorial matches the
**default graph**. If your sources are N-Quads (or rdflib `Dataset`s with
named graphs), a bare pattern like `{ ?s <urn:knows> ?o }` correctly returns
nothing for statements living in named graphs — scope it with
`GRAPH ?g { … }`, or pass `union_default_graph=True` to `query()`, the opt-in
[union default graph](sparql.md#union-default-graph) mode (not standard SPARQL).

## 3. The pyramid

The [community pyramid](semantic-zoom.md) is the file's "zoom-out" structure:
communities summarized level by level, powering the playground's overview,
progressive rendering, and label prefix search.

```python
builder.pyramid(algo="louvain")     # default: topological communities
builder.pyramid(algo="types")       # one community per rdf:type class
builder.pyramid(False)              # skip it entirely
```

- **`louvain`** (default) clusters by graph structure — "what hangs together
  densely?". Deterministic, byte-identical across runs.
- **`types`** partitions by `rdf:type` class — communities are self-naming,
  and the summary becomes the class→class relation graph. It falls back to
  Louvain when the graph carries no usable typing. If your data types
  entities with something other than `rdf:type`, force it:

```python
builder.type_predicate("http://www.wikidata.org/prop/direct/P31")
```

- **`pyramid(False)`** writes no pyramid section at all. SPARQL, SHACL, and
  reachability are unaffected — the file stays fully queryable and gets
  markedly smaller — but summary/progressive views and `prefix_search` are
  gone. Good for pure query workloads.

## 4. The full-text index

Opt-in, because it costs file size: a word index over literals that powers
`Graph.text_search()` and fast `CONTAINS` filters (~39× a raw scan):

```python
builder.text_index()
```

## 5. Run

`run()` executes the whole configuration — parse every source, build the
dictionary, the triple indexes, the pyramid, the text index, embed the card —
and returns the complete file image as `bytes`:

```python
data = builder.run()
print(builder.stats)
# {'statements': 6, 'defaultTriples': 6, 'namedGraphs': 0,
#  'terms': 10, 'pyramidLevels': 1}
```

The result is cached: `run()` twice returns the same bytes without
rebuilding, and `export()`/`graph()` reuse it. Changing **any** setting
(another `add`, a card edit, a pyramid flag) invalidates the cache, and the
next `run()` rebuilds.

## 6. Verify before shipping

The image opens like any other graph — check it holds what you meant:

```python
g = builder.graph()                  # == rete.open(builder.run())

assert g.quads == builder.stats["statements"]
g.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 5")
g.schema()                           # classes + relations profile
g.card()                             # the embedded card, counts included
g.text_search("alice")               # the index built in step 4
g.content_hash()                     # blake3-16 — cite it when publishing
```

## 7. Export

```python
path = builder.export("people.rete")
```

The exported file is **complete and immutable** — build-once, read-many.
Reopen it from disk (lazily, like a remote file) or verify it with the CLI:

```python
g = rete.open("people.rete")
g.card()["title"]                    # ranged metadata read — a few KB
```

```sh
rete card people.rete                # the same card, rendered as a catalog
rete info people.rete
```

Host it on anything that serves HTTP `Range` (S3, R2, GitHub, any CDN — see
[Hosting your .rete](hosting.md)) and it is queryable in place from Python,
the CLI, and the browser playground, with no server.

## Scaling up, and the CLI equivalents

In-memory builds comfortably handle test and small-to-medium graphs (up to a
few million triples). Past that, switch to the streaming CLI — every builder
step has a flag twin:

| Python builder | `rete build` flag |
|---|---|
| `.add_file("x.nt")` | positional input files |
| `.card(title=..., ...)` | `--card-file card.json` / `--title` … |
| `.pyramid(algo="types")` | `--pyramid-algo types` |
| `.pyramid(False)` | `--no-pyramid` |
| `.text_index()` | `--text-index` |
| `.blobs()` / `.blobs(1024)` | `--blobs` / `--blobs=1024` |
| `.type_predicate(iri)` | `--type-predicate <iri>` |
| `.export("out.rete")` | `-o out.rete` |

The CLI also compresses sections with zstd at higher levels, streams input
twice instead of holding it, and derives the enriched card profile. See the
[CLI reference](cli.md) and [Tables, VKG & big builds](data-engineering.md).

## The complete script

```python
"""people.ttl (+ an rdflib graph) -> people.rete, with card + pyramid + text index."""
import rdflib
import rete_graph as rete

enrichment = rdflib.Graph()
enrichment.parse("extra-labels.ttl")

builder = (
    rete.Builder()
    .add_file("people.ttl")
    .add(enrichment)
    .card(
        title="People & places",
        description="Who knows whom, and where they lived (demo).",
        license="CC0-1.0",
        source="https://example.org/source-dump",
        created="2026-07-16",
        example_queries=["SELECT ?s ?o WHERE { ?s <urn:knows> ?o } LIMIT 10"],
    )
    .pyramid(algo="louvain")
    .text_index()
)

builder.run()
print("built:", builder.stats)

g = builder.graph()
assert g.card()["title"] == "People & places"

print("exported:", builder.export("people.rete"))
print("content hash:", g.content_hash())
```
