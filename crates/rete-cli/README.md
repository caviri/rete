# rete-cli

`rete-cli` installs the `rete` command for building, inspecting, verifying, and
querying immutable `.rete` RDF graph files.

This is a 0.x release: the `.rete` format is already at stable generation 1, but
the CLI surface carries no semantic-versioning promise until 1.0.0. Pin the
exact version while the crates are 0.x:

```sh
cargo install rete-cli --version 0.7.4 --locked
```

## Build and query

```sh
rete build graph.ttl -o graph.rete --pyramid-algo types --card
rete verify graph.rete
rete sparql graph.rete "SELECT ?s ?o WHERE { ?s <urn:knows> ?o } LIMIT 20"
```

Query a hosted file without downloading it first:

```sh
rete sparql-url https://example.net/graph.rete \
  "SELECT * WHERE { ?s ?p ?o } LIMIT 20"
```

The remote commands use HTTP byte ranges. Serve exact ranges with `206` and
configure CORS for browser consumers. Exposing `Content-Range` saves an extra
length probe for ordinary `.rete` files; see the
[hosting guide](https://caviri.github.io/rete/docs/hosting.html) for fallback behavior.

## Direct-open local editing

Start with a built snapshot on a local filesystem. Two programs can use the
same path directly. Each update request is one durable transaction.

```sh
rete local update graph.rete 'INSERT DATA { <urn:counter> <urn:value> 10 }'
rete local update graph.rete 'DELETE { <urn:counter> <urn:value> ?old } INSERT { <urn:counter> <urn:value> ?new } WHERE { <urn:counter> <urn:value> ?old . BIND(?old + 1 AS ?new) }'
rete local query graph.rete 'SELECT ?n WHERE { <urn:counter> <urn:value> ?n }' --json
rete local snapshot graph.rete -o published.rete
```

Run the increment from two processes after initializing at 10. If both succeed,
the final value is 12. The writer takes the SQLite write lock before reading
the counter. A busy timeout returns an error after contention. A caller can
retry a request refused because the database was busy. Both SPARQL commands
accept `--query-file PATH` or `--query-file -` for standard input.

Rust callers can depend on the `rete-cli` crate and use the same implementation.

```rust,no_run
# fn main() -> anyhow::Result<()> {
use rete_cli::LocalGraph;
let graph = LocalGraph::open("graph.rete")?;
let earlier = graph.snapshot()?;
graph.update("INSERT DATA { <urn:a> <urn:p> 1 }")?;
let latest = graph.query("ASK { <urn:a> <urn:p> 1 }")?;
# Ok(())
# }
```

`update_receipt` returns the inserted and deleted counts, and `local_error_kind`
tells a bad request (`Rejected`) from a busy database (`Busy`), from the edit
limit (`EditLimit`: `RETE_LOCAL_MAX_EDITS` edited quads; retrying cannot help,
compile them with `local snapshot`) and from the rest (`Other`). A snapshot's
header counts the edited view, and `Rete::view_id` names it (the base's content
hash when there are no edits, else a hash of that and the edits).
The Python client (`rete.open_local`) is a binding over this API; build the
crate with `default-features = false` to leave out the jemalloc allocator
that only the `rete` executable installs.

Readers pin a snapshot for each query. SQLite stores edits beside the base
in `graph.rete.sqlite`, and manages its `-wal` and `-shm` files. Keep the
base immutable and use the same base path on one machine for all editors.
Use `local snapshot` for portable copies, including while editing. The export
contains the visible RDF dataset. Edited snapshots are rebuilt with query
indexes and omit optional card, text and pyramid metadata. Ordinary
`rete sparql` and HTTP range readers read the standalone snapshot. The
`rete serve` text journal and the direct-open sidecar are independent.

The graph is not loaded. A query reads the base as `rete sparql` does (lazily
above 1 MiB) and the sidecar's rows on top of it; only the edits are held in
memory, about 0.4 to 0.6 KiB per edited quad. `INSERT DATA` and `DELETE DATA`
look up only the quads they touch; a `WHERE` or a `CLEAR` reads every edit.
`local snapshot` streams the edited graph into the memory-bounded builder (the
one `rete merge` uses); without edits it copies the base. A sidecar holds at
most `RETE_LOCAL_MAX_EDITS` edited quads (default 2,000,000); past that,
queries and growing writes stop with an error naming `local snapshot`, which
still works. Compile, then edit the new file.

On a synthetic graph (5 triples per subject, release build, 4 GiB container):

| base | edits | point query | `COUNT(*)` | 1-quad insert | snapshot |
|---|---|---|---|---|---|
| 1 M triples | 1,000 | 0.01 s, 18 MB | 0.11 s | 0.01 s | 3.8 s, 322 MB |
| 10 M triples | 1,000 | 0.03 s, 40 MB | 1.0 s | 0.01 s | 52 s, 1.5 GB |
| 10 M triples | 100,000 | 0.47 s, 73 MB | 1.4 s | 0.02 s | 54 s, 1.5 GB |

Before, every edited query rebuilt the whole graph (4 s and 560 MB at 1 M
triples) and a 10 M-triple base could not be edited in 4 GiB. A query over
an edited base runs on one thread and without the file's sorted-range
shortcuts, so a full scan such as `COUNT(*)` is slower than on the base
alone (0.10 s at 10 M triples). Sidecars written before layout 2 are refused
by name: compile them with the rete that wrote them.

For source builds, use the repository's Docker Compose/devcontainer toolchain;
it pins Rust, Clippy, rustfmt, the WASM target, wasm-pack, Python, and uv.

See the [CLI reference](https://caviri.github.io/rete/docs/cli.html), the
[format compatibility policy](https://caviri.github.io/rete/docs/compatibility.html),
and [docs.rs](https://docs.rs/rete-cli).

## License

Apache-2.0. See `LICENSE`.
