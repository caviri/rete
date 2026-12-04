# rete for DuckDB

A DuckDB extension that runs SQL over `.rete` files, on disk or at an
`http(s)://` URL. A class in the graph is a table and a predicate a column;
`rete_sparql` and `rete_triples` give SPARQL results and triples. It is written
in Rust against DuckDB's stable C API and calls `crates/rete-core` directly, so
one binary per platform loads in DuckDB v1.2.0 and later.

Usage, the function reference, limits and measurements are in
[docs/duckdb.md](../../docs/duckdb.md).

## Build

```sh
git clone --recurse-submodules https://github.com/caviri/rete
cd rete/clients/duckdb
make configure && make release
```

The result is `build/release/rete.duckdb_extension`. `make configure` sets up the
Python environment that `extension-ci-tools` uses to append DuckDB's metadata
footer to the shared library.

## Test

```sh
make test_release
```

This runs the SQL tests in `test/sql` against the built extension.

## Load

The extension is unsigned. Start DuckDB with `duckdb -unsigned` (or set
`allow_unsigned_extensions` in the Python API), then:

```sql
LOAD 'build/release/rete.duckdb_extension';
SELECT * FROM rete_tables('some.rete');
```

The file has to keep the name `rete.duckdb_extension`.

## Layout

| Path | What |
|---|---|
| `src/lib.rs` | the extension: all functions, the catalog, the type guessing |
| `Makefile` | build and test targets |
| `extension-ci-tools/` | DuckDB's build scripts, a git submodule |
| `test/sql/` | the SQL tests |
| `community/` | the draft entry for DuckDB's community extensions registry (`description.yml`) and its pull request text; not submitted |
