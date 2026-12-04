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
tells a bad request (`Rejected`) from a busy database (`Busy`) and the rest.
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
Editing and reading an edited view currently materialize the graph in memory.

For source builds, use the repository's Docker Compose/devcontainer toolchain;
it pins Rust, Clippy, rustfmt, the WASM target, wasm-pack, Python, and uv.

See the [CLI reference](https://caviri.github.io/rete/docs/cli.html), the
[format compatibility policy](https://caviri.github.io/rete/docs/compatibility.html),
and [docs.rs](https://docs.rs/rete-cli).

## License

Apache-2.0. See `LICENSE`.
