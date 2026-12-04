<!--
DRAFT of the pull request to duckdb/community-extensions that adds
extensions/rete/description.yml (description.yml in this folder, without its
comment block). Not opened: only on the maintainer's go-ahead, after the rete
release that ships the extension is tagged. Fill in the three <...> below, and
set `ref`, `variegata` and `version` in description.yml to that release.
-->

**Title:** Add rete

Adds rete, a Rust extension on DuckDB's stable C API (`C_STRUCT`, minimum v1.2.0)
that runs SQL over `.rete` files: single-file RDF graphs indexed so that a query
reads only the byte ranges it needs. A class is a table (`rete_table`) and a
predicate a column, a LIST when it repeats; `rete_sparql` returns a SPARQL result
as a table and `rete_triples` the triples. A file can be a local path or an
`http(s)://` URL.

- Repository: https://github.com/caviri/rete, the extension in `clients/duckdb`
  (`build_directory`), license Apache-2.0.
- Ref: `<commit>` (tag `<vX.Y.Z>`). `variegata` names the same commit: a binary
  on the stable C API loads in v1.5 as well.
- Platforms: Wasm is excluded because the HTTP reader needs threads and sockets.
  mingw, rtools and linux_amd64_musl are excluded because they are untested.
  osx_amd64 is opted in. The repository's CI builds with the same
  `_extension_distribution.yml@v2.0-cyanoptera` and `build_directory`:
  linux_amd64, osx_amd64 and windows_amd64 on every pull request, every platform
  on a release. The run on the tag: <link>.
- Tests: `test/sql/rete.test` runs on a small graph the build makes from
  `test/data/library.nt`, with no network. The hello_world reads a published
  143 KB graph over HTTP.
- Stability: the `.rete` format is pre-1.0 and can change between releases. A
  new format comes with a new extension version, released with the engine.
