# R API

`rete` is the R client for `.rete` files: native bindings (extendr) to the
same Rust engine behind the [CLI](cli.md), the
[Python client](python.md), and the
[browser playground](playground-guide.md). It opens a graph from a **local
path, an HTTP(S) URL, or a raw vector** and queries it with SPARQL, returning
ordinary data frames — remote files are read lazily over HTTP `Range`
requests, so a selective query over a multi-GB file fetches kilobytes, never
the file.

```r
# Straight from GitHub — needs Rust ≥ 1.89 on PATH (https://rustup.rs):
install.packages("remotes")
remotes::install_github("caviri/rete", subdir = "clients/r", build = FALSE)

# A specific branch, tag, or commit:
remotes::install_github("caviri/rete@main", subdir = "clients/r", build = FALSE)
```

One command fetches the repository, compiles the bundled Rust engine
(a few minutes the first time), and installs the package — no clone needed.
After install, `vignette("rete")` opens an offline tour that mirrors this
page, and `?rete_open`, `?rete_query`, `?rete_build` are the reference
pages.
`build = FALSE` matters: the package lives in a monorepo and its Rust crate
references the engine at the repository root, so it must install from the
full source tree rather than a pre-built subdir tarball (that also rules out
`pak::pak("caviri/rete/clients/r")` for now). Binary installs via
R-universe/CRAN (no Rust required) are planned; GitHub is the install path
today.

## Open a graph and query it

```r
library(rete)

g <- rete_open("https://data.graphplaza.com/boe/boe-2026-07-07.rete")   # remote, lazy
g <- rete_open("data/example.rete")                          # local file, lazy too
g <- rete_open(file_image)                                   # raw vector, eager

rete_query(g, "
  SELECT ?title WHERE {
    ?law <http://data.europa.eu/eli/ontology#title> ?title
  } LIMIT 5
")
```

`rete_query()` returns what an R user expects:

- **SELECT** → a `data.frame`, one column per variable. IRI brackets are
  stripped; `xsd:integer` family literals become integers (doubles on
  overflow), `xsd:decimal`/`double`/`float` become doubles, `xsd:boolean`
  becomes logical; everything else stays character.
- **ASK** → a logical scalar.
- **CONSTRUCT / DESCRIBE** → a `data.frame` with `subject`, `predicate`,
  `object`.

`rete_query_raw()` returns the engine's JSON envelope parsed to a list, with
terms in full N-Triples token fidelity (`<iri>`, `"lit"^^<datatype>`,
`_:bnode`) — reach for it when the coercions above are too helpful.

Both opens are **lazy**: the header, dictionary directory, and index tile
directories load up front; tile payloads fault in per query and stay cached
on the handle, so repeated queries get faster. The host serving a remote file
should answer `Range` requests with `206 Partial Content` (any
S3/R2/CDN/GitHub URL does — see [Hosting your .rete](hosting.md)). A host that
ignores `Range` and sends the whole file (`200`) is served from that body when
it is at most 256 MiB, and refused by name above that; any other answer is a
loud error, never a silently wrong slice. Remote reads go through the CLI's
own HTTP reader (kept-alive, up to 16 ranges in flight, nearby ranges merged,
retries; the `RETE_HTTP_*` variables of [CLI: Over HTTP](cli.md#over-http)).

Since 0.4.2 the native package also uses every core inside a call:
`rete_build()`'s sorts and compression and a query's dictionary decodes run on
the engine's thread pool (`RAYON_NUM_THREADS` caps it), with the same bytes and
rows as before. R itself stays single-threaded — the call blocks the session
until it returns, as before.

```r
rete_stats(g)
#> $fileLength  … $bytes  … $requests
```

`rete_stats()` reports the physical traffic since open — the number that
makes the lazy story visible: a selective query over a multi-hundred-MB
remote file typically fetches well under 1% of it.

## GQL

`rete_gql(g, q)` runs a GQL read query (`MATCH … RETURN …`) and returns the
same `data.frame` as `rete_query()`. `rete_gql_to_sparql()` returns the SPARQL
it becomes. Labels, edge labels and properties are looked up in the file by
local name. See [GQL](gql.md).

```r
rete_gql(g, "MATCH (p:Person)-[:knows]->(f) RETURN p.name AS who, count(f) AS friends")
```

## Reasoning

```r
rete_query(g, query, reason = TRUE)
```

`reason = TRUE` answers with OWL 2 QL entailment, computed by query rewriting
over the ontology embedded in the file — no materialization, so it works on
remote files too. See [Reasoning](reasoning.md).

`union_default_graph = TRUE` lets a pattern outside `GRAPH` match the default graph
and every named graph, each triple once (not standard SPARQL, so off by default;
see [Union default graph](sparql.md#union-default-graph)):

```r
rete_query(g, query, union_default_graph = TRUE)
```

## Explore a file you did not build

```r
rete_info(g)            # quads, terms, pyramid levels, named graphs
rete_card(g)            # the embedded Dataset Card as a list (or NULL)
rete_examples(g)        # starter queries the card carries, as a data.frame
rete_schema(g)          # class + predicate profile, two data.frames
rete_prefix_search(g, "Mad")        # label autocomplete
rete_text_search(g, "madrid ley")   # full-text (needs a text-indexed file)
rete_content_hash(g)    # blake3-16 hex
```

`rete_card()` and `rete_examples()` fetch only the metadata section's byte
range on lazy opens — reading a remote file's card costs a few requests.
Every `sparql` entry in `rete_examples()` runs as-is:

```r
ex <- rete_examples(g)
rete_query(g, ex$sparql[[1]])
```

## Build a .rete from R

```r
nt <- '
<urn:x:alice> <http://xmlns.com/foaf/0.1/knows> <urn:x:bob> .
<urn:x:alice> <http://xmlns.com/foaf/0.1/name> "Alice" .
'
img <- rete_build(nt,
  format = "nt",                       # nt | nq | ttl | trig | rdfxml | jsonld | yamlld
  card = list(
    title = "Tiny demo",
    description = "Two triples about Alice",
    license = "CC0-1.0"
  ),
  pyramid = "louvain",                 # louvain | types | none
  text_index = TRUE
)
writeBin(img, "demo.rete")             # or query it in place:
rete_query(rete_open(img), "SELECT ?n WHERE { ?s <http://xmlns.com/foaf/0.1/name> ?n }")
```

Counts (`triple_count`, `term_count`, …) are stamped into the card
automatically. Pass `derive_card = TRUE` and the card also carries the
**auto-derived profile** — predicates, classes, vocabularies, datatypes,
languages, hubs, signals and the tiered starter-query library — from the same
code `rete build --card` runs, so the same graph yields a byte-identical card.
It is opt-in: derivation walks the graph twice more, and the default keeps
writing exactly the bytes it always did.

### Jelly

Jelly is a binary RDF format, so it goes in as a raw vector:
`rete_build(readBin("data.jelly", "raw", file.size("data.jelly")), "jelly")`.
Text with `"jelly"` is an error.

### RDF 1.2 Turtle and TriG

In Turtle and TriG, `<< s p o >>` is a quoted triple under RDF-star and a
*reifier* under RDF 1.2 — the same bytes, two graphs — so `rete_build()` takes
`quoted_triple_syntax`, with the values and default of
`rete build --quoted-triple-syntax`:

```r
ttl <- '@prefix ex: <http://example.org/> .
ex:alice ex:says <<( ex:bob ex:knows ex:carol )>> .'
g <- rete_open(rete_build(ttl, "ttl"))
```

`"rdf12"` (the default since 0.8.0) reads `<<( s p o )>>` triple terms,
`<< … >>` reifiers and `{| … |}` annotations; `"rdf-star"` reads what every
earlier release read by default. N-Triples, N-Quads and RDF/XML ignore it. `rete_card(g)$signals$quoted_triples`
says whether a file holds quoted triples and which surfaces `rete export` can
write them in, measured from the header on read, so every existing file
answers it. (The R client has no RDF text export; use `rete export`.)

### Stored files

`rete_build(text, blobs = TRUE)` is `rete build --blobs`: every
`xsd:base64Binary` literal of at least 16 KiB (decoded) goes into the file's
blob section, raw and once per content, instead of the dictionary. A number
sets the minimum in bytes: `blobs = 1024`. Queries return the same literals;
`fn:blobSize`, `fn:blobType` and `fn:blobRef` describe the stored file (see
[Stored files](stored-files.md)). It is off by default, and the build record
keeps the minimum.

In-memory assembly suits tests and small graphs; for large datasets use the
[`rete build` CLI](cli.md), which streams and compresses.

### Sealed values

`rete_build(text, seal_key = key)` is `rete build --seal-key`: `key` is 64 hex characters (or a raw vector
of 32 bytes). Every canonical `xsd:base64Binary` object is encrypted into the blob section.
`rete_open(src, keys = key)` reads it back; the keys belong to the graph that call returns, so two
graphs with different keys work in one session. A key that fits no slot is an error at open, a
sealed item that does not open makes the query that reads it fail, naming the item, and a value that
cannot be sealed stops the build. Without the key, values come back as `rete:sealed` terms. See
[Sealed values](sealed.md).

```r
img <- rete_build(nt, seal_key = key)
g <- rete_open(img, keys = key)            # keys = readLines("seal.key") works too
```

### Encrypted files

`rete_open(src, identity = , passphrase = )` opens an **age-encrypted** `.rete.age` ([Encrypted
files](encrypted-files.md)), from a path, a URL or a raw vector. `identity` is an
`AGE-SECRET-KEY-1...` string or a character vector of them; the text of an identity file works, as
`paste(readLines("age.txt"), collapse = "\n")`. `passphrase` is for a file encrypted to one. They
belong to the graph the call returns. A path or URL is read by range: only the 64 KiB chunks a query
touches are fetched and decrypted. Without a key `rete_open()` fails and says why (no identity, a
failed MAC, a damaged chunk, a truncation, an armored file). A sealed file inside an age file needs
`identity` and `keys`.

```r
g <- rete_open("https://host/data.rete.age", identity = "AGE-SECRET-KEY-1...")
```

## Federation

`rete_federate()` runs one query over several `.rete` files and merges the
results. Sources are open graphs or anything `rete_open()` takes:

```r
fed <- rete_federate(list(rete_open("a.rete"), "https://example.org/b.rete"), query)
fed$result    # the merged answer, as rete_query() returns it
fed$sources   # per source: name, pruned, contributed, routing_error
```

It is the same union federation as `rete federate`: no joins across sources;
a `SELECT` is a bag (see [Duplicate rows](federation.md#duplicate-rows));
`ORDER BY`, `LIMIT` and `OFFSET` apply to the merged rows; `COUNT` and `SUM`
merge only with `disjoint = TRUE`; what cannot merge (`AVG`, `GROUP_CONCAT`,
`HAVING`) is an error that says why. A source whose predicates cannot match
the query is skipped (`route = FALSE` turns that off).
`limits = list(max_result_rows = 1000)` bounds the whole federation (`max_rows_held`,
`max_fetch_bytes`, `timeout` and `max_result_rows`; see
[Federated queries](federation.md#limits)). Every source is open for the whole
call, so for many or large sources use `rete federate` or federate a few at a
time. See [Federated queries](federation.md).

## The same file everywhere

A `.rete` built anywhere is readable everywhere: this client, the
[Python client](python.md), the [JavaScript client](javascript.md), the
[CLI](cli.md), and the [playground](playground-guide.md) all read the same
bytes over the same range-read discipline — publish one file on any static
host and every runtime gets it lazily.
