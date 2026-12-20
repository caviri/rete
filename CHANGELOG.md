# Changelog

All notable user-facing changes are recorded here. Rete follows semantic
versioning for its Rust, CLI, and WASM APIs from 1.0.0 onward.

## [Unreleased]

## [0.9.1] - 2026-12-20

0.9.1 is a fix release. `FILTER NOT EXISTS` over a group with a `FILTER` on an
outer variable returned wrong answers (#551). Two `0x09` conversions sharing a
folder could write a corrupt file with exit 0: check `0x09` files that 0.9.0
converted side by side with `rete verify`. Joins over a remote `0x09` file made
more requests than on the same graph in `0x08`. Files written by 0.9.0 read the
same, and nothing in the format changes. One addition: `openLocal()` in the
JavaScript client runs SPARQL Update on a graph in the browser.

### Added

- **JavaScript: `openLocal()` edits a graph in the browser (#654).**
  `openLocal(bytes)` or `openLocal(url)` runs SPARQL Update on a local or
  range-read `.rete` file without changing it. The edits stay in the browser,
  kept by origin and by the base file's content hash: SQLite on OPFS by
  default, IndexedDB with `{ storage: "indexeddb" }`. Each `update()` is
  atomic and takes a Web Lock, so tabs do not lose each other's writes.
  `changes()` lists the edits, `resetChanges()` discards them, and
  `exportSidecar()` / `importSidecar()` move them to and from the SQLite file
  `rete local` reads. It needs a secure context and the package's `dist/`
  files served from the page's origin; `open()` still reads only the base.
  `LOAD` and `USING` are refused, as in `rete local`. See
  [JavaScript](docs/javascript.md#persistent-browser-edits).
- Playground: each dataset in the picker shows its file format (`0x05`–`0x09`)
  as a tag, also in its details. The catalog declares it, and the catalog
  check fails when a published file's header says otherwise.

### Changed

- The last shipped readers run the 0.9.0 engine, so they open `0x09` files,
  stored files and sealed files: the plaza, the ISWC demo's extension (now with
  `gql_query`), and the pages and builds the `rete-server` skills describe.

### Fixed

- `FILTER (NOT) EXISTS` gave wrong answers when an expression inside its group
  named a variable bound outside it: `?x :v ?v FILTER NOT EXISTS { ?o :v ?w
  FILTER(?w > ?v) }`, the usual way to ask for the largest value, returned
  every `?x` (#551). The group was evaluated once, alone, where `?v` has no
  value. A group whose `FILTER`, `BIND`, `OPTIONAL` condition or nested
  `EXISTS` reads the outer row now sees that row's values, in every engine
  (CLI, libraries, browser). Other groups run as before. When the group is one
  `FILTER` over patterns, the patterns are still evaluated once: on a million
  values the query above takes 1.5 s, and the largest value of each item
  (`?o :item ?i ; :v ?w FILTER(?w > ?v)`) 2.2 s. A sub-select with `MAX`
  answers the first in 0.05 s and is still the faster way to ask.
- Two `rete convert --subject-layout shape` runs sharing a scratch folder (by
  default the output's folder) wrote to the same scratch file: one could fail
  with "No such file", or end with exit 0 and a corrupt `0x09` file. Each run
  now names its own, and so do the typed-values and CSR scratch files, whose
  names were told apart by the process id alone, which two containers can
  share. Check `0x09` files that 0.9.0 converted side by side with
  `rete verify`.
- Joins over a remote `0x09` file read the shape order one probe at a time,
  so card queries took up to twice as long as on the same graph in `0x08`
  (ror: 2.3 s on `0x08`, 4.7 s on `0x09`, at 50 ms a request). A window of
  probes now reads its map blocks, tile leaves and frames in one batch each,
  and the columns a lookup decodes are kept for the next one (32 MiB). The
  same queries now take as long as on `0x08` (ror 2.2 s, bph 5.4 s against
  5.4 s, tracking 2.7 s against 2.8 s, swissubase 14.4 s against 13.4 to
  14.2 s); answers are unchanged.
- Playground: **Copy share URL** on a Cypher or GQL query, or on any tab other
  than SPARQL, copies the link to that view. It copied the dataset's preview
  page, which opens the SPARQL tab without the query (#637).
- Playground: **Run** is disabled until the page has opened the dataset its
  link names. The button was usable about a second earlier (longer on a slow
  device), while the engine was still starting: a query run then ran on no
  graph, and its output was replaced by the dataset's note. No rows, and no
  error.
- The plaza's bioexplora page answers queries again. Its file stores the photos
  as blobs since #646, which the plaza's 0.7.8 engine refused.
- The catalog check reads `0x09` headers, and counts the postings full-text
  index (presence bit 6) as a text index. It had flagged bioexplora's index as
  missing, which failed the step after every Pages deploy since #646.

## [0.9.0] - 2026-12-18

0.9.0 brings format `0x09` and encryption. `rete build --subject-layout shape`
(and `rete convert`) writes `0x09`, which stores subjects by shape, in columns,
with three index orders instead of six, or two; a plain build still writes
`0x08`. Readers before 0.9.0 refuse a `0x09` file by name. Chosen values can be
sealed under one or more keys, and a whole `.rete` can sit inside an age file
that is still read by range; older readers refuse a sealed file by name too. A
large build now switches to the memory-bounded builder by itself and needs less
memory under a budget. Files written by 0.8.1 read the same.

### Added

- **Shape-columnar subjects (`0x09`), `BITPACK` FoR encoding, fast `TripleBlock` skip probes, and 2/3-permutation index deduplication.** `rete build --subject-layout shape` (and `rete convert --subject-layout shape`) writes format `0x09` (presence `P_SHAPES = 1 << 12`, section kinds `14` `shape-leaves` and `30` `shape`, unit root `15`), grouping default-graph subjects by their predicate-set shape into column frames with Frame-of-Reference bitpacking (`mode::BITPACK = 6`, widths `1..=32`) and routing multi-predicate SPARQL subject stars through `ShapeOrder::star`. `--subject-layout shape` defaults `--permutations` to `3` (`SPO/POS/OSP`) and accepts `--permutations 2` (`POS/OSP`, `perm_mask = 0b000110`), omitting `SPO` altogether while preserving full SPARQL, export, card-derivation, derived-IRI, overlay and `rete verify` parity across in-RAM and `--memory-budget-mb` builds. `TripleBlock` also gains one-shot `a`-group skip probing before materializing `GroupDirectory` caches. Default `0x08` builds remain byte-identical. See [SPEC §4.13](docs/SPEC.md#413-format-0x09-shape-columnar-subjects-and-triple-term-string-elision) and [rete build](docs/cli.md#building).

- **Typed physical literal values (`--typed-values`), pure-Rust FSST micro-chunk dictionary codec (`--dict-codec fsst`), and batched columnar scanning.** `rete build --typed-values` (and `rete convert --typed-values`) adds an optional `0x08` accelerator (`P_VALUES = 1 << 7`, section kinds `10` `values-leaves` and `25` `values`, unit root `10`) with a `u16` `DatatypeTable`, 8 KiB direct Group 3 `TypedVal` pages, and 16 KiB per-predicate value-sorted tiles with `ValueZoneMap` pruning for SPARQL range `FILTER`s and binary decoding in arithmetic, `ORDER BY` and `MIN`/`MAX` aggregates (older `0x08` readers safely ignore the section). `--dict-codec fsst` (`CODEC_FSST_ZSTD = 2`) compresses front-coded dictionary sections with a pure-Rust Fast Static Symbol Table codec down to 4–8 KiB micro-chunks (`--dict-chunk-kib 4..4096`) across native and `wasm32`. `rete_core::columnar` adds a batched 2,048-row class/table scanner with whole-predicate type inference and projection/limit/range-filter pushdown, wired into the DuckDB extension (`clients/duckdb`). See [SPEC §5.1](docs/SPEC.md#51-section-encoding-front-coded-restart-indexed) and [SPEC §6.7](docs/SPEC.md#67-typed-physical-values-and-value-zone-maps-0x08-optional).

- **Hybrid `u64` term-ID widths (header byte `77`), structured triple-terms section (`P_TRIPLE_TERMS`), and `0x09` Group 4 string elision.** Header byte `77` (`id_widths`) now encodes active per-role 2-bit width slots (`[subjects, objects, predicates, graphs]`, `0 = u32`, `1 = u64`, `2..3 = corrupt`) checked against exact per-role ceilings (`1..=S+Su`, `1..=S+Oo`, `1..=P`, `1..=graph_count`), backed by `Dictionary::term_count() -> u64`, widened `u64` root/leaf varints, and `id64::{TripleBlock64, Tile64, Index64}` while keeping the zero-overhead `[u32; 3]` path whenever `id_widths == 0`. `0x08`+ files with RDF-star / RDF 1.2 quoted triples now emit `triple-terms` (`P_TRIPLE_TERMS = 1 << 11`, section kind `29`, unit root `14`), accelerating SPARQL `SUBJECT`, `PREDICATE`, `OBJECT`, `TRIPLE` and `isTRIPLE` in integer `Val::Id` space; `--elide-triple-term-strings` drops redundant Group 4 dictionary chunk bodies (`clen = 0`, format `0x09`) and reconstructs `<< s p o >>` tokens recursively on demand. See [SPEC §5.6](docs/SPEC.md#56-hybrid-64-bit-term-id-widths-byte-77) and [SPEC §6.11](docs/SPEC.md#611-structured-triple-terms-and-0x09-group-4-string-elision).

- **Spatial WKB Hilbert R-tree (`--spatial-index`), quantized IVF vector ANN (`--vector-index`), paged CSR (`--csr`) with 64-bit Arrow projection, and streamable blobs (`--blobs-dir`, `rete blob`).** `rete build --spatial-index` (`P_SPATIAL = 1 << 8`, kinds `11` `spatial-leaves` and `26` `spatial`, unit root `11`) stores compact little-endian ISO WKB geometries clustered along a 64-bit Hilbert curve behind a 2-level packed static R-tree, accelerating GeoSPARQL `FILTER`s and `fn:spatialIntersects` / `fn:spatialWithin` / `fn:spatialNear`. `rete build --vector-index` (`--vector-predicate`, `--vector-quant sq8|f32`, `--vector-metric cosine|l2|dot`; `P_VECTORS = 1 << 9`, kinds `12` `vector-leaves` and `27` `vector`, unit root `12`) indexes `ns#vector` and JSON float-array embeddings for SPARQL `(?s ?score) <https://w3id.org/rete/fn#nearest> ("[...]" k)` over local and HTTP Range readers. `rete build --csr[=both|out]` (`P_CSR = 1 << 10`, kinds `13` `csr-leaves` and `28` `csr`, unit root `13`) streams ~64 KiB compressed vertex pages directly from sorted `SPO`/`OSP` tiles with zero intermediate edge vector; `rete edges --csr --index-width 32|64`, `edges::csr_u64` (`Csr64`) and Python `Graph.csr(..., index_width=64)` / `Csr.to_arrow()` stream single-chunk 64-bit Arrow arrays, ready for zero-copy ingestion. `rete build --blobs-dir <DIR>` ingests `ns#file` binary assets without base64 expansion (with BLAKE3-128 deduplication and canonicalized directory containment), and `rete blob` lists or streams 256 KiB slices from local or `http(s)://` `.rete` files. See [SPEC §6.8](docs/SPEC.md#68-spatial-wkb-and-64-bit-hilbert-r-tree-0x08-optional), [SPEC §6.9](docs/SPEC.md#69-quantized-ivf-vector-ann-index-0x08-optional), [SPEC §6.10](docs/SPEC.md#610-on-disk-paged-csr-adjacency-section-0x08-optional) and [CLI reference](docs/cli.md).

- **document2claims, a third Claude Code plugin in the repo's marketplace** (`plugins/document2claims`, `/plugin install document2claims@rete`). It turns scientific papers into graphs of their claims, unit by unit: methods, datasets, metrics, theorems, every reported number as a result row, hedges and citations. Papers come in from arXiv HTML or from Markdown, which Claude can write from a PDF.
  - A strict validator rejects numbers the text does not print, and `--fix` repairs a model's mechanical slips.
  - The output is N-Triples (schema.org, PROV, claims as statements with modality), or a `.rete` file.
  - Two skills: `document2claims` (Claude extracts) and `claims-at-scale` (any OpenAI-compatible model or the Codex CLI, resumable runs, throughput benchmarks, scoring against gold papers).
  - It comes from the claims run over 14,201 NeurIPS 2026 papers, whose model and throughput findings ship with it.
  - Python stdlib (+ lxml for arXiv); tests run without network or model.

- **Sealed values: `rete build --seal-key FILE`.** Every canonical `xsd:base64Binary` literal is encrypted with AES-256-GCM into the blob section, and the graph keeps a `rete:sealed` reference; the rest of the graph stays in clear. Read it with `--key FILE` (repeatable) on `sparql`, `query`, `gql`, `cypher`, `export`, `verify`, `merge`, `repyramid`, `blob` and the `*-url` commands, and make a key with `rete keygen --seal`. Without the key a sealed value is a `rete:sealed` term; `fn:isSealed`, `blobSize`, `blobType` and `blobRef` (which now carries `seal=rsl1&slot=&rel=`) answer either way. `export` of a sealed file fails unless a key opens it or `--allow-sealed` is given; `verify --key` opens every item; `merge` and `repyramid` need the key and seal again. A value that is not canonical base64, or sits in a quoted triple, fails the build with the count and the first subject. The build record names the key id and keys each input's digest (`inputs[].blake3_keyed`), never the key or a plain input hash; nothing of a value reaches the output, the spill or the resume index. Filter functions other than `STR` and `DATATYPE` see the sealed term, as they do for a stored file. See [Sealed values](docs/sealed.md) and [SPEC §5.5](docs/SPEC.md#55-sealed-values-0x08-optional).

- **Sealed predicates: several keys in one file.** `rete build --seal-key SLOT=FILE` (repeatable), `--seal-predicate IRI=SLOT` (repeatable) and `--seal-base64 SLOT|none` seal every literal object of the chosen predicates, each slot under its own key, so one file can serve several readers; a bare `--seal-key FILE` keeps its meaning (slot 0, every base64 value). A base64 value stays a sealed file, any other literal becomes a sealed literal padded to 32 bytes; an IRI or blank-node object of a sealed predicate is refused by name. With a slot's key the answer, `FILTER`, `ORDER BY`, `GROUP BY`, aggregates and `BIND` see the original, and a constant in a pattern is found through a blind index (data kind 25) without decrypting the column; without it the value is a `rete:sealed` term and counts, subject joins, `OPTIONAL` and `EXISTS` still work. The index is checked against the item it names, so a damaged index is never a wrong row. The text, label and postings indexes and the card skip sealed values; both builds write the same bytes and the bounded build keeps the index inside its memory budget. `merge` and `repyramid` need every slot's key and seal the result the same way; `verify --key` also checks the index; `rete info` (and `--json`) lists the slots, the predicates and the base64 slot. Feature `seal-literals-v1`: readers before this refuse the file by name. What leaks (equality and frequency, length in 32-byte steps, which subjects have the property, the access pattern) is written down in [Sealed values](docs/sealed.md). JavaScript `build(..., { sealKeys, sealPredicates, sealBase64 })`, Python `build(..., seal_keys=, seal_predicates=, seal_base64=)`, `Builder.seal_plan()` and the browser engine's builders take the same plan.

- **Encrypted files: a `.rete` inside a standard age v1 file.** `rete build --encrypt-to age1...` (or `--encrypt-passphrase-env VAR`), `rete encrypt`, `rete decrypt` and `rete keygen --age` write and read a `.rete.age`; `age -d` gives the `.rete` back byte for byte, and `age -r` makes one rete reads. Every command that opens a file or URL takes `--identity FILE` and `--passphrase-env VAR`, and a remote `.rete.age` is read by range: only the 64 KiB chunks a query touches are fetched and decrypted, in the same number of requests as the plain file. A file cut short fails at open, a damaged chunk is named by number, and the ASCII-armored form is refused with its reason. X25519 and scrypt recipients (work factor up to 2^22, up to 2^20 in the browser engine). Not a format change; sealed values inside an age file need both. A build killed while it runs can leave `<out>.plain.rete` behind. Commands that edit a file in place refuse an age file. See [Encrypted files](docs/encrypted-files.md) and [SPEC §4.12](docs/SPEC.md#412-whole-file-encryption-age).

- **The same in the libraries.** JavaScript `open(source, { identity, passphrase })`, the browser engine's `Graph` and `RemoteGraph` (third and fourth arguments) and Python `open(..., identity=, passphrase=)` open an age file; the identities belong to the graph. JavaScript `build(text, format, { sealKey })` and `open(source, { keys })`, the browser engine's `Graph` and `RemoteGraph` constructors and the `seal_key` argument of its builders, Python `build(..., seal_key=)`, `Builder.seal_key()` and `open(..., keys=)`. Keys belong to the graph, and a sealed item that does not open throws or raises, naming the item. The npm package adds `openSealed`, `openSealedSegments`, `sealedSegmentRange`, `sealedItemKey` and `parseSealedRef` to open an item from a page with WebCrypto.

- **Keys in R, Java and the Claude Desktop extension.** R: `rete_open(src, keys =, identity =, passphrase =)` and `rete_build(..., seal_key =)`. Java: an `OpenOptions` (`sealKey`, `identity`, `passphrase`) for `Rete.load`, `openFile` and `openRemote`, `build(..., blobsMin, sealKeyHex)`, and the same on `ReteSail` and `ReteEngine`; the wasm ABI gains `rete_set_crypto` and `rete_build_sealed`, and a federation request carries each source's keys. The extension has three optional settings, a seal key file, an age identity file and a passphrase, applied to every graph it opens; a `.rete.age` in a granted folder is listed and queried by its name, and the keys appear in no tool answer or log. A key belongs to the graph it opens, and failures name the problem as in the CLI. See [R](docs/r.md), the [Java client](clients/java/README.md) and the [extension](clients/mcpb/README.md).

- **A header flag for required features.** Header flag bit7 and a features list in the root (tag 9) name what a reader must know; a reader refuses a name it does not know, by name. Sealed values list `seal-v1`. Readers before this refuse a sealed file by the unknown flag ([compatibility](docs/compatibility.md)).

- **The playground shows a file named by `fn:blobRef`.** A cell holding `off=…&len=…&type=…` reads the file with one range request when it comes into view, from the graph the query ran on, and shows it as a photo, 3D model, audio, video or PDF. bioexplora's photo and mesh examples ask for `fn:blobRef`: the first one, cold, has its rows in 2.4 s and 5.5 MB, and each photo loads as it scrolls into view.

### Changed

- **`rete build`: automatic memory-bounded fallback and streaming RDF ingest.** When neither `--memory-budget-mb` nor `--in-memory` is given (on local `.nt`, `.nq`, `.ttl`, `.trig` or `.jelly` files, without `--materialize`, `--reason` or an explicit `--pyramid-algo louvain`), `rete build` estimates the peak in-RAM working set as 6× the uncompressed input bytes (counting `.gz`/`.gzip` files at 5× their on-disk size) against available memory (`MemAvailable` and cgroup v1/v2 limits, or `RETE_AVAILABLE_MEMORY_MB` in MiB). When the estimate exceeds half of available memory, it logs a notice on stderr and switches to `--memory-budget-mb` at half of available memory (at least 64 MiB); `--in-memory` forces the unbounded in-RAM build (and conflicts with `--memory-budget-mb`). Turtle, TriG and RDF/XML inputs (plain, `.gz` or stdin) now stream through the parser instead of reading the whole file into a `String` first, keeping full-file BLAKE3 input digests and RDF 1.2 / OWL diagnostics intact. See [the CLI](docs/cli.md).

- **`rete build --memory-budget-mb`: tighter memory bounds across chunking, spills, `0x08` assembly and card derivation.** Output bytes are unchanged. In `extbuild`, `Chunker` interns terms in a contiguous UTF-8 byte arena with an open-addressed hash table (load factor ≤ 0.7) and 12 B/triple, 16 B/quad ID vectors instead of `String` tuples; `RunSpiller` reserves exact `run_len` capacity after subtracting active schema/label tee and tiler batch budgets; tile compression batches and their Rayon worker pool scale down with the budget; `merge_runs` caps k-way fan-in at 256 runs via multi-pass spilled reduction; and sequential spill files compute BLAKE3 digests incrementally on write for resume checkpoints. In `0x08` assembly (now wired to `extbuild`'s memory budget), `0x05` text-index token tables stream front-coded entries in 64 KiB slices straight into `TEXT_LEAVES` / `TEXT2_LEAVES` (`O(1)` token memory instead of materializing `Vec<TokenEnt>`), derived-IRI detection sub-batches object dictionary chunks (at most 512 chunks, scaled by budget) and routes `--permutations 3` (`PSO`-absent) hole checks through predicate-sliced `POS` windows, and graph-last quad orders and class clustering clamp sort runs and spill payloads to disk under the budget. In card derivation and starter-query cost measurement, `ClassMap` spills to a 64 KiB-paged temporary file with clock eviction once `len * width` exceeds `(budget / 3).max(16 MiB)` (or `RETE_CARD_CLASSMAP_MAX_BYTES`) and caps tracked class links at 1,048,576, lazy `0x05` index opens share `tile_ranges` behind an `Arc`, and every starter query caps its lazy dictionary and tile caches to the budget on all platforms (accounting for resident `0x05` spill directories).

- **`--blobs` and sealing store a base64 literal only when it reads back byte for byte.** The check now compares the re-encoded text, so a literal with stray bits in its last character (`QR==`, which decodes to the same byte as `QQ==`) stays inline instead of coming back as `QQ==`.

- **The playground adds streamed rows instead of drawing the table again.**
  While a remote `SELECT` runs, its first rows draw a Table or Cards once and
  the rows found after them are added at the end; when the query ends, the
  result goes into the same rows. Before, every batch (up to ten a second)
  drew a new table, so scrolling, the page you were on, an open column menu
  and the photos already shown were lost each time. The live table of a
  federated run does the same. A Map or Timeline is still drawn again.

- **The playground decodes JPEG XL 2.4–5× faster in Chrome and Firefox.** Its
  fallback decoder is now our own build of jxl-oxide 0.12.6
  (`docs/vendor/rete-jxl-rgba-0.1.0/`, built from `web/jxl-rgba` by
  `scripts/build_jxl_rgba.sh`), which returns the pixels instead of a PNG for the
  browser to decode again. A 15-megapixel photo takes 0.7 s in Chromium (was
  3.6 s) and 3.6 s in Firefox (was 11.6 s). A picture with an ICC profile is
  converted to sRGB in the decoder. The build is reproducible, and CI rebuilds
  the decoder and compares it byte for byte. Licences of the 28 crates inside
  it are in the folder's `THIRD-PARTY-LICENSES.txt`. See
  [Media companions](docs/media-companions.md).

- **The playground's bioexplora reads `bioexplora-2026-12-04-blobs.rete`.** The same graph, built with `--blobs`, so its 10,546 photos and 92 meshes are stored raw and a query reads each one once. The first photo example, cold, takes 10 s and 43 MB instead of 42 s and 288 MB.

### Fixed

- **A result cell holding a literal of megabytes no longer stops the table.**
  The playground read each term with one regex that stepped through it a
  character at a time, which overflowed the stack on a large `base64Binary`
  value (`SELECT *` on bioexplora's photos and 3D scans): the page said it
  had reached the browser's limit and showed no rows. It now finds the end of
  the literal and checks its quotes in one pass.

## [0.8.1] - 2026-12-11

0.8.1 puts files inside a `.rete` and federation in every client. `rete build
--blobs` stores photos, audio and 3D models raw in their own section, so a page
reads one by range without the engine; it is off by default, and readers before
0.8.1 refuse a file built with it by name. `federate()` now runs in R, Java and
JavaScript as well as the CLI and Python. Files written by 0.8.0 read the same.

### Added

- **Federation in the R and Java clients.** `rete_federate()` (R) and `Rete.federate` (Java) run one query over several `.rete` files and merge the results, with the routing, merge rules, refusals and limits of `rete federate` and `rete.federate` in Python. R returns the merged answer as `rete_query()` does plus a per-source report; Java returns the result envelope and the report, with `FederateOptions` for `route`, `disjoint` and the limits (no time limit in the JVM). See [R](docs/r.md#federation), the [Java client](clients/java/README.md) and [Federated queries](docs/federation.md).

- **`federate()` in the JavaScript client and the wasm engine.** `federate(sources, query, { route, disjoint, unionDefault, quotedTripleSyntax, limits })` runs one query over several graphs (open graphs, bytes, URLs, `file://` in Node) and merges the answers like `rete federate` and Python's `rete.federate`. It returns `{ result, sources, warnings }`, and a spent limit throws `BudgetExceededError`. The engine side is a new `FederationSet` export. See [JavaScript](docs/javascript.md#federation).

- **`rete-graph-comunica`: a Comunica engine for `.rete` files** (`clients/comunica`). Comunica 5 with a query-source-identify actor that sends every subquery on one file to rete as SPARQL, the way Comunica treats a SPARQL endpoint, so rete's own joins run over the file's byte ranges in the same process. Bind joins arrive as VALUES, and the planner reads the dataset card as VoID. It takes URLs and paths ending in `.rete`, `{ type: "rete", value }` for other URLs, and graphs opened with `rete-graph`. It also ships a `comunica-sparql-rete` command and the actor's Components.js files for other Comunica configs. On dblp, an author's papers take 8.9 s and read 51 MB, as with rete alone; with Comunica doing the joins it took 128 s and 427 MB. It takes `rete-graph` as a peer dependency and needs Node 22.19 or later. Its npm package is not published with 0.8.1; it goes out with the release tag after its first publish. See [Comunica](docs/comunica.md#level-3).

- **Files inside a `.rete`, range-readable: `rete build --blobs[=MIN]`.** Every
  `xsd:base64Binary` literal of at least MIN decoded bytes (16384 by default)
  goes into a new blob section (`0x08` section kind 24, header flag bit6), raw and
  once per content, instead of into the dictionary as base64. Answers are the
  same literals. `fn:blobRef` gives a stored file's byte range, so a page reads a
  photo or streams and seeks a video with HTTP range requests, without the
  engine; `fn:blobSize` and `fn:blobType` give its size and sniffed type (they
  work on inline literals too). Both builds write the same file, a stopped
  `--memory-budget-mb` build resumes, and the build record keeps MIN. Off by
  default: readers before 0.8.1 refuse a file with the section by name. See
  [SPEC §5.4](docs/SPEC.md#54-stored-files-0x08-optional) and
  [rete build](docs/cli.md).

- **The same option in the libraries.** Python `build(..., blobs=)` and
  `Builder.blobs()`, R `rete_build(blobs =)`, JavaScript `build(text, format, { blobs })`,
  the browser engine's `build_with_card_syntax` and `build_bytes`, and the MCPB
  tools `build_rete` and `load_rdf` take `blobs`: `true` for the 16 KiB default,
  a number for MIN. Java's `build(rdf, format, syntax, blobsMin)` takes MIN in
  bytes, `0` for none. Off by default, and the build record keeps MIN as the CLI's
  does.

- **Photos and 3D models stored inside a `.rete` show in the playground.** A
  query that builds a `data:` URI from an `xsd:base64Binary` literal and its MIME
  type (`CONCAT("data:", ?format, ";base64,", STR(?bytes))`) gets a photo for
  `data:image/{png,jpeg,gif,webp,avif}` and a 3D model for
  `data:model/gltf-binary`. Each value is decoded once into a `blob:` URL, so a
  full-size photo costs one copy in memory. The bioexplora catalog entry now
  reads `bioexplora-2026-12-04.rete`, with its photos and 3D scans inside the
  file. See [Media companions](docs/media-companions.md).

- **The playground shows JPEG XL in every browser.** A JPEG XL picture, linked
  or as `data:image/jxl;base64,…`, goes to the browser first. Where the browser
  cannot decode it (Chrome, Firefox), the playground loads jxl-oxide 0.12.6 (MIT
  OR Apache-2.0), shipped beside the page in `docs/vendor/`, checks its SHA-256
  and decodes the picture in a worker. Pages with no JPEG XL never load it. See
  [Media companions](docs/media-companions.md).

### Changed

- **Lombardi: names on the lines he wrote them on.** On the 14 traced sheets each name is lettered with the line breaks read off the photograph (970 of 1,018 names; the others are blank numbered circles), stored as `lines` in `web/lombardi-src/positions/`. The other 37 sheets follow the rule those breaks show: a person's last name on a line of its own, a company a word to a line in its circle. Circle sizes and the points where arcs stop follow the lines. `scripts/lombardi_trace.py lines` reads the breaks; the page build refuses lines that do not spell their name.

- **Lombardi: the 37 untraced sheets are arranged in his style.** Their names sit at generated positions (`web/lombardi-src/arranged/`, loaded as data; no layout code in the repo) instead of the force layout: arcs with a gentle sag, year markers on one row, similar filled area on every sheet. They are not his placement, so no photograph lies behind them and the status line says so. The page build refuses a sheet that is both traced and arranged.

### Fixed

- **`RETE_BUILD_RECORD=reproducible` with `--memory-budget-mb`: two builds could differ in the build record.** The record's `spill.scratch_peak_bytes` counted the resume journal's `state.json`, which records each phase's peak RSS and elapsed seconds, so its length changed by a byte whenever one of those figures gained a digit, and the "byte-identical" promise failed now and then. The scratch peak now counts spill files only. The file's content hash was never affected (the record is outside it). See [Reproducible records](docs/dataset-card-reference.md#reproducible-records).

## [0.8.0] - 2026-12-10

0.8.0 changes how queries and RDF are read, so check these first. SPARQL 1.2 and RDF 1.2 are now the
default reading: `<< s p o >>` in a query, an update, Turtle or TriG is a reifier unless you ask
for the old reading. SPARQL arithmetic is exact and keeps its XSD types, so the datatype of a result
(and the text of a double) changes. `--text-index` writes a new kind of index that readers before
0.8 do not open (they scan, and the answers stay correct). The minimum Rust is 1.89.

### Added

- **XPath math functions and OpenMath symbols in SPARQL.** The F&O 3.1 functions
  in `http://www.w3.org/2005/xpath-functions/math#` (`math:pi`, `exp`, `exp10`,
  `log`, `log10`, `pow`, `sqrt`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`,
  `atan2`) take any number as an `xsd:double` and return one, with F&O's `NaN`
  and `INF` cases, so a query written for Jena or GraphDB answers alike. The
  OpenMath content-dictionary IRIs `http://www.openmath.org/cd/<cd>#<name>`
  work as aliases: `arith1#plus` / `minus` / `times` / `divide` /
  `unary_minus` / `power` / `root` / `abs`, `transc1#exp` / `ln` / `log(base, x)`
  / `sin` / `cos` / `tan` / `arcsin` / `arccos` / `arctan`, `nums1#pi` / `e`,
  `rounding1#floor` / `ceiling` / `round` / `trunc`, `minmax1#min` / `max`. The
  arithmetic ones use the exact rules below. In every client that embeds the
  engine. See [Numbers](docs/sparql.md#numbers).

- **A richer full-text index: postings with BM25 statistics (section kind 12).** `rete build --text-index` now writes an index that points at the literal, grouped by property, with the word's frequency and the literal's length in every hit, and the statistics BM25 needs (indexed literals and mean length, in total and per property). `text:query` checks a property by reading only that property's run of a posting, scores with real BM25 (k1 1.2, b 0.75, length normalised; the earlier score had no length normalisation), and answers a literal's `?literal` directly; the subject comes from the file's object-leading index in the graph being evaluated, so the section stores no subject and no graph, and `--text-index-graphs all` keeps working. `FILTER(CONTAINS(…))` pruning derives its candidate subjects the same way, with the same over-approximation rules, and a walk over every named graph (`GRAPH ?g` on a quad file) scans. New build flags: `--text-index-positions` stores word positions in a separate part of each posting, so a phrase is answered without reading literals; `--text-index-fold-accents` folds accents when indexing and searching (`andalucia` finds `Andalucía`; recorded in the index; there is no stemming). A new section kind (12 in `0x05`; presence bit 6, root tag 8 and section kinds 8 and 23 in `0x08`), not a format bump: readers older than 0.8 do not open it and scan, which is correct. Readers keep reading kinds 6 and 11 with their old behaviour. Both builds write it: the memory-bounded build's section is byte-identical to the in-RAM one's, and the resumable build's fingerprint includes the new flags. The section is 2.1 to 2.2× the size of the word index on the three files measured (3.0 to 4.5× with positions), because it points at literals with a frequency and a length; a property, a score and a phrase query read a fraction of what they did (a property query on a 24 MB OCR file: 18.5 MB read before, 134 KB now), and a bare word reads more (the subjects come from POS tiles: +170 to +440 KB). Against Jena's Lucene on 53,596 claims the top 20 shared 14 to 19 subjects per query (the word index: 1 to 17). `rete search` and `rete search-url` read subjects through the same index, so the first search on a remote file now also opens the index's directory. See [Full-text search](docs/sparql.md#text-query), [the CLI](docs/cli.md#full-text-index---text-index-and-its-scope) and SPEC §6.3.1.

- **Full-text search in SPARQL: Jena's `text:query`.** `(?s ?score ?literal) text:query (schema:name "data AND science" 10)` searches the file's text index and joins the hits with the rest of the pattern, under Jena's own IRI (`http://jena.apache.org/text#query`), so Jena queries run unchanged. The forms are `?s text:query "q"`, `(prop "q")`, `(prop "q" limit)` and `("q" limit)`, with `?s`, `(?s ?score)` or `(?s ?score ?literal)` on the left. The query string takes words, `AND` / `OR` / `NOT`, `+word` / `-word`, parentheses, `"phrases"` and `prefix*`; fuzzy `~`, boosts `^`, `field:`, ranges and leading or inner wildcards are refused by name. `?score` is an `xsd:double`, BM25 without length normalisation: not Lucene's score, comparable only within one query. When `?s` is unbound the hits seed the rest of the pattern (a type pattern is probed per hit, not scanned); when it is bound the hits are tested against it. Where the index alone cannot answer (a property, `AND`, `NOT`, a phrase, a score) the candidates' literals are read and tokenized as the builder did. A file with no text index, a property or graph outside the index's scope, an edited view and a prefix over 1,024 words are errors (`SparqlError::TextQuery`), never zero rows. No format change. See [Full-text search](docs/sparql.md#text-query).

- **Query limits: a query that would exhaust memory or run on stops with a named error.** Four budgets, none set by default: the rows one intermediate relation holds (`--max-rows-held`), the bytes fetched through the range reader (`--max-fetch-mb`), seconds of evaluation (`--timeout-s`) and the rows of the answer (`--max-result-rows`). They are flags of `rete sparql`, `sparql-url`, `gql` and `edges`, and of `rete federate`, where they bound the federation as a whole; in Rust they are `QueryLimits` in `QueryOpts::limits` (`rete_core::guard`). A query that runs past one stops with `query budget exceeded: intermediate rows 1,048,576 > limit 100,000` (`SparqlError::Budget`), exits 1 and returns nothing in part. The checks run at operator boundaries and every thousand or so rows, so the amount reached can be a little past the limit. See [Query limits](docs/sparql.md#limits).
  - **Bytes fetched** are counted through the range reader, with a block cache or without one, for every file generation: readers say whether they count (`RangeReader::counts_fetches`), the HTTP reader counts its own requests, the block cache counts what its inner reader does not, and the lazy open counts for any other. A table-driven test runs the three generations (0x05, 0x06, current) through five reader stacks. A remote file of up to 8 MiB is fetched whole by the open, so on `rete sparql-url` and `rete federate` the open's bytes count against the flag (`--max-fetch-mb 0` stops at once, naming the bytes); `gql` and `edges` on a URL count only what the query fetches after the open.
  - **Rows held** are counted on the streamed-rows path too (`query_rows_stream`, `queryRows({ onRows })`, `eval_select_rows_streaming`).
  - **Threads.** A grouped query keeps its threads under limits. Each worker (a scoped thread natively, a pool worker in the threaded browser engine) works for the query's limits: the bytes fetched are one count, the rows held are the sum over the threads, every thread reads the clock, and a limit spent on any of them is marked (a worker never unwinds, so nothing crosses a thread boundary) and stops all of them with the one named error, never a partial answer. A query under a memory guard (`rete card --memory-budget-mb`) still runs on one thread. The checks count per thread, not on one shared atomic. The threads gate tier runs its corpus with limits armed on both engines and spends each limit on the pool. See [Parallelism in the browser](docs/parallel-browser.md#limits-and-threads).
  - **Browser, Node client and Pyodide.** The limits (`maxRowsHeld`, `maxFetchBytes`, `timeoutMs`, `maxResultRows`) work on `wasm32`, which cannot unwind. A check that finds a budget spent marks the query stopped; every index scan then yields nothing, every loop that builds rows ends, the reader sends no further request, and the boundary returns the same `query budget exceeded: …` error instead of a partial answer. The unlimited path is unchanged within noise (a three-pattern join and a grouped `COUNT` over 5 M triples, native and wasm, median of five). A time limit needs a clock: the browser build installs one, and Rust callers on `wasm32-unknown-unknown` call `rete_core::guard::set_clock`. `rete-wasm` takes the limits as the last argument of `query_opts`, `query_rows`, `query_rows_stream`, `query_partition` and `node_terms`, and as a `"limits"` member of the options of the edge calls; they throw a `BudgetExceededError` with `budget`, `limit` and `reached`. The JavaScript client takes `limits: { maxRowsHeld, maxFetchBytes, timeoutMs, maxResultRows }` on `query`, `queryRaw`, `queryRows`, `edges`, `edgeChunks`, `csr`, `queryEdges` and `nodeTerms`, and exports `BudgetExceededError`. The limit state is atomics behind an `Arc` (`rete_core::guard::LimitHandle`), sound for the rayon workers of the `threads` build. See [Limits in the browser](docs/browser.md#limits).
  - **Playground.** Settings, Limits: on by default (512 MB fetched, 5,000,000 rows held, 1,000,000 result rows, no time limit; each can be set or emptied, or all turned off): the numbers cover every example of a 323-example sample of the catalog with room. A stopped query says which limit it was, what it reached and how to raise it; the page and the worker carry on. The editor, the Cypher tab, federated sources and the WebMCP tools (`run_sparql`, `get_settings`, `set_settings`) all honour them. The new gate check `check_query_limits` trips each one on an in-memory graph and on a lazy local file under both engines.
  - **Python.** `limits={"max_rows_held", "max_fetch_bytes", "timeout", "max_result_rows"}` (`timeout` in seconds) on `Graph.query`, `query_raw`, `query_df`, `gql`, `gql_df`, `LocalGraph.query*` and `rete.federate`, as the edge calls already took. A spent budget raises `rete.QueryBudgetError`, a `ValueError` of its own with `budget`, `limit` and `reached`, so it can be told from a query that does not parse; the edge calls raise it too. See [Python](docs/python.md#limits).

- **`rete local`: edit a `.rete` file without changing it.** `rete local update <base> '<SPARQL Update>'` commits one update request, `rete local query <base> '<SPARQL>'` (`--json`) reads the base with every committed edit, and `rete local snapshot <base> -o <new.rete>` writes the current dataset as a standalone file. `update` and `query` also take `--query-file PATH` (`-` for standard input) and `--quoted-triple-syntax`. The base is never modified. The edits go to a SQLite database in WAL mode beside it (`<base>.sqlite`, with SQLite's `-wal` and `-shm`) that holds only the quads that differ from the base and is pinned to the base's content hash, so a replaced base is refused by name. Any number of processes can read and write at once without losing an update: a request is one durable transaction (all its operations or none), and the writer takes SQLite's write lock before it reads the `WHERE` of a `DELETE`/`INSERT`, so concurrent read-modify-write requests do not lose updates. A lock held for the whole 5 s wait is an error to retry. `LOAD` and `USING` are refused by name. See [direct-open local editing](crates/rete-cli/README.md#direct-open-local-editing).
  - **Reads without loading.** A query reads the base as `rete sparql` reads a file (lazily by range above 1 MiB) with the edits laid over it (`Rete::with_delta` in `rete-core`), so only the edits are held in memory, about 0.4 to 0.6 KiB per edited quad. With 1,000 edits a point query takes 0.01 s and 18 MB at 1 M triples and 0.03 s and 40 MB at 10 M, and a one-quad insert 0.01 s. An earlier design that loaded every quad and rebuilt an image for each query and write took 4 s and 560 MB at 1 M triples and 11 to 18 s and 1.6 GB at 3 M, and could not edit a 10 M base in 4 GiB. `INSERT DATA` and `DELETE DATA` look up only the quads they touch. A query over an edited base runs on one thread and without the file's sorted-range shortcuts, so a full `COUNT(*)` at 10 M triples takes 1.0 s instead of 0.10 s; `rete sparql` and every reader of a file without edits answer as before, in the same time. The sidecar layout is 2; one written by an earlier build (layout 1) is refused by name.
  - **Edit limit.** `RETE_LOCAL_MAX_EDITS` (default 2,000,000) bounds the edited quads a query or a write holds. Past it the error names `rete local snapshot`, which does not hold them: it streams the edited graph into the memory-bounded builder (52 s and 1.5 GB at 10 M triples) and writes a new file with query indexes, without the card, text index or pyramid, never over an existing path. Without edits it copies the base.
  - **A snapshot describes the edited view, not the base.** Its statement count is exact (the base's plus the quads the edits add, minus those they delete), and `view_id` names it: a hash of the base's content hash and the committed edits (`Rete::view_id`; `Graph.view_id()` in Python, and `contentHash` and `viewId` in `Graph.info()`). It changes whenever an edit changes what a query sees, is the same in every process that sees the same edits, and is the base's own hash again once the edits cancel out. `content_hash()` stays the hash of the base file's bytes, since the edits are not bytes of any file; key caches on `view_id`.
  - **Rust.** `rete_cli::LocalGraph` (`open`, `update`, `update_receipt` with the inserted and deleted counts, `query`, `snapshot`, `export`) is the code behind the command. `local_error_kind` tells `Rejected` (a bad request), `Busy` (retry), `EditLimit` (retrying cannot help) and `Other`. `rete-cli` has a `jemalloc` feature, on by default, so a library user can leave the allocator out.
  - **Python.** `rete.open_local(path)` returns a `LocalGraph` with `update()` (an `UpdateReceipt` of inserted and deleted quads), `query()`, `query_raw()`, `query_df()`, `snapshot()` (an ordinary read-only `Graph`) and `export()`. A bad update is a `ValueError` and commits nothing; a lock held for the whole wait is `rete.BusyError` and the edit limit is `rete.EditLimitError`, both `RuntimeError` subclasses; anything else (a replaced base, I/O) is a `RuntimeError`. Not available in the Pyodide wheels. The wheel grows by about 1.5 MB (bundled SQLite and the CLI library).
  - **rete-server.** With `RETE_ALLOW_UPDATES=1` and a token, `POST /sparql/<dataset>` takes a SPARQL Update (`application/sparql-update` or `update=`) for local files only; with no token it answers 403. It answers 204 with `X-Rete-Inserted` and `X-Rete-Deleted`, 400 for a bad update, 503 with `Retry-After` for a busy file, 409 for a replaced base and 507 with `X-Rete-Error: edit-limit` for the edit limit (a read of a sidecar past the limit answers 507 too).

- **`rete.federate` for Python, and federation in `rete-core`.** The routing and
  merge of `rete federate` moved into `rete_core::federate`, so every client can
  use them; Python gets `rete.federate(sources, query)` over open graphs, paths
  or URLs, with the same modifier rules as the CLI (`disjoint=` for `COUNT` and
  `SUM`). `rete federate` now takes `--max-rows-held`, `--max-fetch-mb`,
  `--timeout-s` and `--max-result-rows`, which bound the federation as a whole
  (one deadline and one fetch budget across the sources; see Query limits),
  and Python's `rete.federate` takes `limits=`. A federated ASK
  or CONSTRUCT whose sources are all pruned now answers false or no triples
  instead of an empty SELECT.

- **GQL read queries.** GQL (ISO/IEC 39075) `MATCH … RETURN …` is translated to SPARQL and run by the same engine, with the same options and limits: `rete gql <file-or-url> "<query>"` (`--to-sparql` or `--explain` prints the translation), `gql()` / `gql_df()` / `gql_to_sparql()` in Python, `gql()` / `gqlRows()` / `gqlToSparql()` in JavaScript, `rete_gql()` / `rete_gql_to_sparql()` in R, `gql()` / `gqlToSparql()` in Java, the `gql_query` tool of the Claude Desktop extension, `POST /api/gql` and a `gql_query` MCP tool on rete-server, a GQL tab in the playground next to Cypher (names and examples from the dataset's schema, the SPARQL it ran, a link and History that bring the query back, a `run_gql` WebMCP tool), and `rete_core::{gql_to_sparql, eval_gql}`. It reads `MATCH`, `OPTIONAL MATCH`, `LET`, `FILTER`, label expressions, quantified edges (`{m,n}`, `+`, `*`), aggregates with `GROUP BY`, `ORDER BY`, `OFFSET`/`LIMIT`, `UNION` and `USE <graph>`. Bare names are looked up in the file, by the IRI's local name. Writes, path variables, `SHORTEST`, edge properties, `WITH`, `CASE` and `EXISTS` are refused by name. `docs/gql.md` has a feature table generated from the tests and the list of where rete's reading differs from the standard.

- **The graph as integers: an id-level edge projection.** `rete_core::edges`, `rete edges`, `Graph.edges / edge_chunks / csr / query_edges / node_terms` in Python (numpy views over the engine's bytes, optional Arrow) and the same in the JS client and `rete-wasm` (`Uint32Array` copies) read a graph's edges as integer columns straight from the index, with no term decoded: every triple whose object is a node, optionally only some predicates, in the default graph, a named graph, several, or the union. Nodes come back dense (`0..n`, with the map to the file's ids) or as the file's own ids; `node_terms` decodes only the ids asked for. Any SELECT can give its node variables as id columns, with an unbound, literal or computed cell an error, a sentinel or a dropped row. A CSR (forward or reverse) is built from the sorted index with no comparison sort when it gives the rows in order. Chunked reads keep one chunk in memory; the native query budgets apply. `rete edges` writes csv, raw `uint32` or `.npy`. No format change. See [The graph as integers](docs/edges.md).

- **`rete manifest` version 2: several writers can publish to one graph, on disk or in an S3-compatible bucket.** The manifest file becomes a small head that names an immutable revision (parent, generation, request id and the pinned segment log); a write stages its segments and the candidate revision at content-addressed keys, then replaces the head only if it is still the one it read (a lock and an atomic rename on local disk; `If-None-Match: *` then `If-Match` against R2, S3, MinIO or RustFS, signed with SigV4, no SDK). A write is **committed**, **already committed** (a retry with the same `--request-id` returns the first receipt, even after other commits or a compaction; the same id for a different operation is an error), or a **conflict** (`--expected-revision`); exit status 0, 10 and 11. Insert-only batches are rebased over inserts and compactions within `--retries`; deletes, replacements and anything unknown conflict; blank nodes of a batch stay scoped to it. Compaction is pinned to one revision and starts over if the head moves. Version 1 stays readable and writable; `rete manifest migrate` upgrades in place and an older `rete` refuses the result. `status` and `query` take `--revision`. See [concurrent writers](docs/manifest.md#concurrent-writers-version-2).

- **`SERVICE <file.rete> { … }`: join two files in one query, no server.** An
  IRI whose first bytes are the `RETE` magic number is opened lazily (HTTP
  ranges, or a local file) and the block is evaluated against it, joined on
  terms with the rest of the query. Outer rows are pushed into the file in
  batches as bound lookups (a term the file lacks reads no tile) when the
  outer side is much smaller than the block; otherwise the block is evaluated
  once and hash-joined. `SILENT`, `OPTIONAL`, `FILTER` and the query limits
  (bytes fetched, rows held) apply; blank nodes of two files do not join.
  `rete sparql` and `rete sparql-url` open http(s) files and take
  `--service-file IRI=PATH` and `--allow-local-service` for local ones; Rust
  callers install `FileServices` (an opener, or open graphs registered under
  an IRI); Python gets `g.query(q, services={iri: other})` and
  `register_service`; the browser opens `.rete` IRIs over its range reader.
  Endpoints behave as before. See [SPARQL support](docs/sparql.md#service-over-a-rete-file).

- **`SERVICE <file.rete>` in the playground, next to the Sources strip.** A query
  can name a `.rete` file in `SERVICE` and run over a remote dataset or one held
  in memory (the page runs it in the engine worker so the file can be read by
  ranges). The strip stays: both ways are there, and
  [Federated queries](docs/federation.md#two-ways-the-sources-strip-or-service-in-the-query)
  says when each fits. Every example that adds a partner has a sibling,
  "… (written with SERVICE)", that asks the same thing in the query. A source
  chip with an address has a **SERVICE** button that inserts the block. With
  sources added and a `SERVICE` in the query, the query runs as written and the
  page says the added sources are not used. The result line counts the files
  `SERVICE` read apart from the dataset (`RemoteGraph.stats()` gains
  `serviceBytes` and `serviceRequests`).

- **SPARQL 1.2 functions.** `LANGDIR`, `STRLANGDIR`, `hasLANG` and `hasLANGDIR`.
  String functions keep a base direction on their result, and two strings are
  compatible only when language and direction agree. `VERSION "1.2"` may follow
  the `PREFIX` lines (SPARQL 1.2's prologue), as `VERSION "1.1"` may.

- **SPARQL 1.2 reifiers: `<< s p o ~ ?r >>`, `s p o ~ ?r` and `s p o {| … |}`.** They
  read as the SPARQL 1.2 sugar for `?r rdf:reifies <<( s p o )>>`; the grammar is
  the SPARQL 1.2 one (`spargebra` 0.4, `sparql-12`), used as a front end to the
  existing parser, in queries and in SPARQL Update (`INSERT DATA`, templates;
  `rete_core::parse_update`). They were refused by name before.

- **RDF/XML 1.2 input** (`oxrdfxml` 0.2): `rdf:parseType="Triple"`, `its:dir`,
  `rdf:version` and `rdf:annotation`. A build without the `rdf12-turtle` feature
  still reads RDF/XML 1.1 only.

- **`quoted_triple_syntax` on queries.** `--quoted-triple-syntax rdf12|rdf-star` on
  `rete sparql`, `sparql-url`, `federate`, `serve` and `local query|update`;
  `QueryOpts::quoted_triple_syntax` in Rust; `quoted_triple_syntax=` on
  `Graph.query`, `query_raw`, `query_df`, `federate` and `LocalGraph.update` in
  Python. `VERSION "1.2"` / `VERSION "1.1"` in the query says the same, and is the
  way in the browser, R, Java and the other clients.

- **`rete validate` runs in bounded memory, on inputs of any size.** It used to
  hold every statement as four Strings (about 220 bytes each, 2.1 GB at 10 M
  statements, killed in 4 GiB at 50 M). It now reads once and keeps counters:
  peak RSS is about 10 MB from 1 M to 50 M statements, N-Triples, Turtle or
  gzip. The one count that needs state, the distinct named graphs, stays exact:
  it is held in a set that spills to an external sort past `--memory-budget-mb`
  (default 512; `--tmp-dir` for the spill). `--progress` works as on `build`.
  The report, the warnings and the errors are unchanged. JSON-LD and YAML-LD
  documents are still expanded whole.

- **A memory-bounded build can be stopped and resumed.** `rete build --memory-budget-mb N` with an output file keeps its spill and a `state.json` of checkpoints (each sealed chunk, the merge, the remap, each permutation, the quad, text, label and card stages); SIGTERM/SIGINT or any error stops it with exit code 75 and prints the command that continues it. `--resume` continues and writes the same bytes as an uninterrupted build (apart from the build record); `--discard-spill` starts over; `--no-checkpoint` keeps the old behaviour. A changed input, option or state version is refused, naming the field. On 20 M triples at 512 MiB checkpointing took 126 s against 114 s and the spill peak was 494 MiB against 457 MiB. A stop inside the remap or the final write repeats that stage; inside the dictionary merge it loses at most two minutes of merging. See [the CLI reference](docs/cli.md).

- **A multi-threaded browser engine, opt-in, with a fallback.** A second build of
  the engine (`docs/rete_wasm_threads.js`, `_bg.wasm`, `_worker.js`; built by
  `scripts/build_wasm_threads.sh`, which `scripts/build_wasm.sh` runs with the others) runs
  grouped queries (`GROUP BY` and the aggregates) and batch reach on a pool of Web Workers
  over one shared memory. It is off by default: the playground uses it only when Settings,
  Threads asks for it on a cross-origin isolated page, and says which engine runs and why;
  the default page never requests a threaded file and stays single-threaded and
  `file://`-able. The JS client takes `init({ threads })` in a Web Worker and reports
  `engineInfo()`; the npm package does not carry the threaded files. A local `File`, the
  dictionary decode and a query with a `SERVICE` block never fan out. Needs the pinned nightly
  (`scripts/wasm_nightly_pin.sh`) and a page served with COOP and COEP; Node is not
  supported. It has its own small-block allocator (`crates/rete-wasm/src/slot_alloc.rs`):
  with the system allocator's single lock a second thread made a grouped scan slower, not
  faster (`COUNT` per group over 5 million triples, in memory: 124 ms on one thread, 219 on
  two, 812 on four); with it the same query takes 100, 45 and 51 ms, and over HTTP a grouped
  query is 20 to 35 percent faster on two threads (memory peaks about a quarter higher). A new gate tier,
  `bash tests/gate/gate.sh --threads`, checks that both engines return identical results,
  `SERVICE` (an endpoint and a second `.rete`), streamed rows and Cypher included.
  See [Parallelism in the browser](docs/parallel-browser.md).

- **FZK-Haus: Brick 1.5.0 next to the house's own terms (services data 2026-12-09).** Most things have a Brick class in addition to their `sys:` type: a specific one (breakers, luminaires, valves, pumps, tanks, meters, PV panels, thermostats and more), or a generic one (Equipment, Electrical_Equipment, ICT_Equipment) where Brick has no more specific class; pipes, fittings, structure and furniture have none, and the inspector says why for each type. Places use RealEstateCore classes. The inspector shows a thing's class with Brick's definition quoted in English, its parent classes and its class IRI, and its simulated Brick points with the value of the state variable each stands for, live. The Services panel has a Brick section: a short note (the technical one is folded), the counts, the classes used (a click selects their things in 3D), a colouring of the things by class root with no extra draw call, the result of Brick's own shape check as the data states it, and a link to brickschema.org. The category Brick has the nine ready queries 97 to 105 of the data, in the page language, and the read-only tool `get_brick` answers the same from an agent. Nothing is called valid or compliant: the points are simulated and Brick has no classes for much of the house. The page asks for `fzk-haus-systems-2026-12-09`; `check_building_brick.mjs` asserts all of this against the data.

- **FZK-Haus: a cellar under the whole house (designed).** One room of 107 m2 and 2.34 m clear under the footprint, with RC walls, columns and downstand beams under the load-bearing walls, reached from outside by an open stairwell on the east facade (guard, handrails, foot drain, a steel door whose lining stays in the wall). It is a design, not part of the KIT model, and says so everywhere. The ground is cut open over the stairwell on the page, nothing in the stairwell appears or disappears when the door opens, and the cellar interior is drawn whenever it can be seen (open door, x-ray, section, selection, walker below). Services data 2026-12-07.

- **FZK-Haus: the cellar has what a room of its size needs, and its sump drains.** Six ceiling lights on three switches, ten sockets (a new circuit C22 for the general ones), two smoke detectors (circuit 8, linked with the others) and two Cat 6a data outlets, by the house's own per-room rules; the floor drains and the stair-foot gully end in a sump with a pump to the sewer line, so 'Which fixtures drain to the sewer' lists them. Typical values, designed.

- **FZK-Haus: a water reservoir for the house.** The cellar holds a 1000 l potable tank (4 persons x 125 l a day x 2 days, designed) with a float valve, a booster pump, a pressure vessel and switch, and a bypass, piped between the water meter and the main valve. With the mains cut the house keeps its water until the tank is empty, then the pump trips. Level, pump and valves are states you can operate; the water gauge reads level, flow and pressure. Typical values, simulated.

- **FZK-Haus: the pool can be emptied.** A drain pump in the cellar sends the pool water straight to the sewer (no tank). Emptying is a procedure, not a button: circulation pump off, the drain valve opened with the valve key, the flow checked with the water gauge, the drain pump on; the level falls on the page clock (about 3.4 h for 44.8 m3, from the data), the dry-run protection trips when the pool is empty, and the refill is the reverse through the auto-fill. Wrong orders are harmless and explained. Typical values, simulated.

- **FZK-Haus: names from the model come out in the page's language, English included.** The house is a German IFC sample, so the English page showed "Wohnen", "Innentuer-1", "EG-Fenster-4" and "Antenna outlet, Wohnen". Every name the data owns now goes through one layer (`names.js`, called by `L()` and `dl()`): the data's own English, Spanish and German names first, the numbered families (`Innentuer-3`, `Sparren-12`, `Wand-Ext-ERDG-2`) by rule, and the model's room and part words inside longer data texts. The inspector has a "Name in the model" line, the search finds the model's name and the translated one, WebMCP tools keep `label` and add `displayName`, raw SPARQL results stay raw. New check `check_building_names` builds its detector from the data and walks every surface in en, es and de.

- **FZK-Haus: a door's frame stays in the wall.** The three interior doors and the front door swung open with their lining, because the IFC mesh welds lining and leaf into one solid. The lining is now cut from the leaf (every triangle inside the opening is the leaf, the faces of the opening that look into it are the lining), so only the leaf and its handle turn about the hinge. The windows and the terrace door were already right. A check asserts, for every door, that the frame is the same open and closed (1 mm), the hinge is in it, the closed leaf is inside it and the leaf moves.

- **FZK-Haus: the stair is yours to climb.** In first person the stair is no longer a scripted climb: walk onto it with W A S D or the stick, the eye follows each tread (a riser at a time, a wall is not climbed), stop half way and you stay, turn round and walk to go down. The sides of the flight and the opening of the upper floor are solid, the walker is slower on the stair, Shift and crouch work there, and the storey in the minimap, the rooms and the tools changes half way up. The old behaviour (E, a click or walking into the stair climbs it for you) is kept as the setting "Stairs: climb automatically", off by default, in Spanish and German. Other stairs can be added with `app.walk.addStair({ from, to, width, risers })` (documented in `docs/building/README.md`).

- **FZK-Haus: Acoustics and Gases sections in the Services panel (simulated).** Two sections of their own, next to the swimming pool, for the air and acoustics models that so far had a block in the Thermal panel. Acoustics: per room the reverberation time and the level in dB(A), what makes noise now, what the open doors do, and a tint of the room floors by level. Gases: CO2 per room in ppm with the colour scale and thresholds of the data, the CO2 sources now, the air changes, the ventilation unit and the wind, a reset of the air, and the propane service (appliances burning, cylinders, solenoid valve, detector). Both update while open, have a palette command each (Simulate menu), and are in Spanish and German. There is no history of the CO2 in the model, so no sparkline.
- **FZK-Haus: vision modes.** The orbit view (and first person and flight) can repaint the whole house by one quantity, in false colour with a small HUD: Thermal (every surface by its temperature from the page's thermal model, the same palettes, legend and warm devices as the thermal camera, ESTIMATED), Noise (the level in dB(A) of each room from the room acoustics model, with rings round the sources that are on: a picture of the model's result that stops at the walls and comes through an open door, not a sound simulation, SIMULATED) and Air (CO2 per room banded by the thresholds of the data, SIMULATED), and, once their result exists, Wind (the mean pressure coefficient Cp of each element's outside face from the wind run, in the Wind pane's own map and range) and Structure (the utilisation of each member and slab from the last structural run, in the structure view's map; rafters, purlins and beams get a texel of their own for it); until then their chips are disabled with a hint to run it first. Noise now has an automatic range by default (2nd to 98th percentile, at least 15 dB), because every room of the house sits within a few dB; a second button fixes 20 to 80. The cellar (one room under the whole footprint, its columns and beams, the outside stairwell and door, the reservoir set) is drawn in the Cellar layer and in Explode; it is in none of the thermal, CO2 and acoustics models, so there it is the neutral "not modelled" grey (a row of the legend), never an assumed reading. The shell is see-through (ghosted walls and roof, solid floors, a faint glow in each room) and the storeys are layers: show one on its own or pull them apart. `B` cycles the modes, the top bar chip, the View menu, the command palette and a button on narrow screens choose one; a click reads the value of what is under the pointer. Values follow the models' own events (a television, a window, a person) and the fade, the storeys and the rings are the only things that animate. No second copy of the scene: the batches are drawn again with an override material (the machinery of the thermal camera's full view), nothing is made until a mode is first used. A scanline and vignette layer (CSS) is off under reduced motion and in Settings. A mode is one registered object (`app.vision.registerMode`, described in the README) so that further analyses can plug in. WebMCP: `set_vision_mode`, `get_vision_mode`. Check: `check_building_vision.mjs`.
- **FZK-Haus: wind round the whole house (simulated).** A Wind entry in the rail runs a real three-dimensional flow in the browser: a lattice Boltzmann solver (D3Q19, Smagorinsky closure) in a Web Worker, the wind of the weather source (or set by hand) over a logarithmic boundary layer, the house, the garden's trees and the fence in the grid. Shown in 3D: the pressure coefficient painted on the house with a legend, streamlines, tracer particles, a movable cut plane with arrows, the speed at 1.5 m over the garden, a probe; per facade, roof plane and window mean Cp and Pa, the means taken over a stated averaging window. Coarse and illustrative (the effective Reynolds number is a few hundred): the pattern of the flow and relative pressures, not a wind-engineering assessment, and labelled so. Off by default and free while off. The run is linked data (parameters with QUDT units, the elements it used, results about the house's own elements, PROV) in the analysis graph, with five ready queries and tools (`run_wind`, `get_wind`, `get_wind_cp`, `get_wind_pressures`, `probe_wind`, `set_wind_view`); its 17 governing equations (LaTeX, content MathML, symbols with units) are in the equations file. `app.wind.pressures()` gives the wind load in Pa for the structural analysis, and an optional, off-by-default switch gives the air model the simulated window pressures. Verified in node against Poiseuille flow (second order), the lid-driven cavity (against its own finest grid), a wall-mounted cube and a gable house, and in the browser (`check_building_wind.mjs`).
- **FZK-Haus: finite element analysis in the browser, with its equations as linked data (simulated).** Four new rail entries (the rail now scrolls: sideways on a phone). **Structure**: a linear static model of the load-bearing structure derived from the house graph (3D Timoshenko frames for the roof, the cellar beams and columns, flat MITC4 shells for the four slabs, springs for walls and the ground), solved in a Web Worker (about 14 s, 71,000 unknowns, cancel in under 100 ms, results cached per input hash). Self weight is density x volume of the graph (the model weighs what the graph says), imposed floor load and snow as cases plus two combinations, each load with its source. Results: displacements, member forces, slab moments, stresses, reactions and a utilisation (stress over characteristic strength, an indicator and not a code check), drawn as a deformed shape with contours, a colour-blind-safe legend, force diagrams, reaction arrows and a ghost of the undeformed model (a layer that is off by default, at most 8 draw calls). **Bridges**: 2D heat conduction on four sections cut from the model (plain wall, slab edge, window jamb, cellar wall and floor) with psi, the minimum inner surface temperature and fRsi as an indicator. **Equations**: 270 equations that the page computes with (the FEA, and the room thermal model, air and CO2, acoustics, gas, rain, pool, reservoir, energy and sun), each with LaTeX and content MathML, symbols with QUDT kind and unit, the module and function that implement it, in the tracked `docs/building/fea/analysis.rete` built from Turtle sources (`fea/build.sh`). Material analysis properties (E, G, nu, strengths, class) come from a tracked table with origin per value, can be changed in the Materials panel, and every change is an override in the graph. Every analysis is a PROV run in one graph next to the house and services (store "House + services + analyses"), with ready queries, SHACL shapes in the Validate tab and WebMCP tools (`run_structure`, `get_structure_results`, `run_bridge`, `list_equations` and more). Verified against closed forms and independent solutions (cantilever and beams 1e-15, a portal frame against a stiffness-method solver, patch tests, Navier plates with second order convergence, a 1D wall equal to the layer U-value, flux conservation) in `check_building_fea_kernel` and in the browser checks `check_building_fea*`. A linear model for illustration: no stability, cracking, connections, dynamics or code factors.

### Changed

- **BREAKING: SPARQL arithmetic is exact and keeps XSD types (#617).** `+ - * /`,
  `SUM`, `AVG`, `ABS`, `CEIL`, `FLOOR`, `ROUND` and the numeric casts ran in
  `f64`. Now they follow SPARQL 1.1 §17.3 type promotion: integer with integer
  is `xsd:integer` (`/` gives `xsd:decimal`), a decimal is exact, and a float or
  double stays IEEE. What changes for you: `0.25 * 4` is the decimal `1.0`, not
  the integer `1`; `1.5e0 * 2` is the double `3.0E0`; `AVG` of integers is a
  decimal; `SECONDS()` is always a decimal; a double result is written `3.0E0`
  and a cast to `xsd:double` or `xsd:float` likewise. Integers are 128-bit
  and exact (`9007199254740993 + 0` was `9007199254740992`); a result beyond
  about 1.7e38 is now an error (unbound, with an `overflow` warning), where a
  product beyond 2^63 used to saturate at `9223372036854775807`. Decimals are
  exact for `+ - *` up to 38 digits and a quotient has 34 significant digits
  (was 15). `ORDER BY`, `MIN` and `MAX` order integers and decimals exactly.
  Unary `-` of a double zero is `-0`. Code that compared a computed value's
  text, or read `DATATYPE()` of arithmetic, sees the new types. See
  [Numbers](docs/sparql.md#arithmetic).

- **BREAKING: SPARQL 1.2 is the default reading of queries and updates.** In a
  query or update with no `VERSION`, `<< s p o >>` is now a SPARQL 1.2 reified
  triple (sugar for `?r rdf:reifies <<( s p o )>>`), not an RDF-star quoted
  triple as a subject. On a file built from RDF 1.2 input it finds the reifiers;
  on a file built with `--quoted-triple-syntax rdf-star` (or from N-Triples-star)
  it now finds nothing. For those files pass `--quoted-triple-syntax rdf-star`
  (`quoted_triple_syntax="rdf-star"`) or start the query with `VERSION "1.1"`.
  `<<( s p o )>>` is a triple term under both. The starter queries of a card's
  star layer begin `VERSION "1.1"` (every release ignores the line). Text the
  engine writes for itself (a `SERVICE` block's query) now spells a quoted triple
  `<<( s p o )>>`. Measured on 400,000 annotated statements: an annotation
  `?a ?b ?c {| :q ?v |}` joins on `TRIPLE(?a, ?b, ?c)` and runs in 0.4 s (it took
  over 120 s as a filter over a cross product), and a `TRIPLE()` bind that cannot
  fail is a hash-join key, which also makes the hand-written
  `BIND(TRIPLE(...))` form linear.

- **BREAKING: RDF 1.2 is the default reading of Turtle and TriG.** In a Turtle
  or TriG input, `<< s p o >>` is now an RDF 1.2 reifier (`_:r rdf:reifies
  <<( s p o )>>`), not an RDF-star quoted triple, and `<<( s p o )>>` and
  `{| … |}` read without a flag. It applies to `rete build`, `rete
  validate`, the browser builder, and the Python, JavaScript, R, Java and MCPB
  clients. To keep the old reading, pass `--quoted-triple-syntax rdf-star`
  (`quoted_triple_syntax="rdf-star"`, `{ quotedTripleSyntax: "rdf-star" }`).
  `rete export` already wrote RDF 1.2, so an export now builds back into the
  same graph with no flag. The same bytes are a different graph under each
  reading, so an input that uses `<< s p o >>`, has no `VERSION "1.2"`
  directive and was read without the flag now gets one warning on stderr (a
  `UserWarning` in Python, `console.warn` in JavaScript), and the build record
  counts it. N-Triples, N-Quads and RDF/XML are unchanged. A build of
  `rete-core` without the `rdf12-turtle` feature reads plain Turtle and
  refuses `<<`, `{|` and the rest by name. See
  [compatibility](docs/compatibility.md#rdf-star--rdf-12--both-and-selectable).

- **SPARQL results carry RDF 1.2 terms the SPARQL 1.2 way.** A base direction is
  `"xml:lang": "ar", "its:dir": "rtl"` (it was `"xml:lang": "ar--rtl"`), and a
  triple term is `{"type": "triple", "value": {"subject": …, "predicate": …,
  "object": …}}`: in `rete sparql --json`, `rete serve`, `rete-server` (JSON, CSV,
  TSV and the home view) and the readers of `SERVICE` and the playground, which also
  take the old spelling. The text output and CONSTRUCT print a triple term as
  `<<( s p o )>>`. JSON-LD export writes `@direction`.

- **SHACL shapes are read as RDF 1.2** (they were read by the RDF-star reader, which
  rejected `<<( … )>>` and `VERSION`). The browser's `QuadCursor` writes triple
  terms as `<<( s p o )>>` by default, as `rete export` does. The JSON-LD and HDT
  refusals say "triple terms", in RDF 1.2 words.

- **Cypher and GQL look a name up with one routine.** A bare label, relationship type or property resolves to its class or predicate in one shared function, so a name means the same in `rete cypher`, the playground's Cypher tab and GQL, and an unknown or ambiguous one is reported in the same words. The Cypher grammar and the SPARQL it emits are unchanged.

- **Minimum Rust is 1.89** (was 1.87). `rete local` uses SQLite through
  rusqlite, and the first release with a bundled SQLite past
  RUSTSEC-2026-0459 needs it.

- **FZK-Haus: the gravel bed round the house is cut by segment.** It was cut over the whole ring, so the rerouting round the cellar stairwell (land data 2026-12-07) moved every quad of it. Now only the part by the stairwell changes. The scenario model counts the water set's bypass valve and drain cock from the state they rest in (closed), as the page does, so the data's affected sets for the power and water scenarios match again.

- **FZK-Haus: ray casts skip what is hidden.** Aiming, picking, measuring and the instruments tested every triangle of about 170 hidden cable and pipe
  proxies on each cast (57,000 triangles, about 1.8 MB of garbage and 5 to 10 ms) and then dropped the hits. They now step over hidden subtrees
  (`castVisible` in batch.js): the same hits on visible objects, a tenth of the garbage. The browser's memory grew by gigabytes during the instruments' tests and ran
  out in a 4 GB container; the tools check now peaks at about 2.2 GB.

- **FZK-Haus: the page's own texts in Spanish and German, audited.** A new check, `check_building_i18n_audit.mjs` (its static part runs inside `check_building_static`), fails on a `t()` key without both translations, on a user-facing literal that skips `t()`, on one key with two different translations in two packs, and, in the browser, on text in the wrong language on any surface in en, es and de, wide and at 390 px. What it found and what is fixed: German was written with both "du" and "Sie" and Spanish with both "tú" and "usted" (now "du" and "tú" throughout); 92 keys had a different word in two packs, and where one English word had two meanings the later pack's word showed in the wrong place (the "Clear" button read "Despejado", the graph's "Grid" layout read "Red", the pool's "Fill" button; each meaning now has its own key); the phone's compass letters, the pool display, the log lines of the tour and of downloads and the session graph's date and clock labels were English; the shortcut caps read "Ctrl" and "Enter" in German (now "Strg", "Eingabe", and "Mayús", "Intro" in Spanish); a few numbers had a decimal point in Spanish and German (section cuts, the reverberation limits, air changes per hour).

### Fixed

- **`a - b - c`, `a / b / c` and `a - b + c` grouped from the right.** In every
  release up to 0.7.11, `10 - 3 - 2` was read as `10 - (3 - 2)` and gave 9, not
  5; `8 / 2 * 2` gave 2, not 8 (the grammar of `spargebra` 0.3.5, which rete read
  queries with, folds chains of `+ -` and `* /` to the right). rete now carries a
  copy of that grammar with the chains folded to the left, as SPARQL specifies.
  Queries with SPARQL 1.2 syntax go through `spargebra` 0.4, which printed
  `10 - (3 - 2)` back as `10 - 3 - 2`; the printed text now keeps its
  parentheses. A `SERVICE` block with parenthesised arithmetic is shipped with
  them too. `spargebra` 0.4 is pinned to 0.4.8, which fixes the same chains.
- **An OPTIONAL joined on a variable another OPTIONAL binds, and an OPTIONAL inside an OPTIONAL, no longer evaluate the right side whole.** `OPTIONAL { ?c :isPartOf ?p } OPTIONAL { ?p :title ?t }` for three values of `?c` evaluated every title of the file and hashed it (2.5 s and 2.0 GB on 30 M triples; killed at 4 GB on a billion). A small left side now seeds the right side's index lookups, with SPARQL's left-join semantics for rows where the variable is unbound (0.01 s, 20 MB). See [star joins](docs/star-joins.md).
- **`isIRI(<<s p o>>)` was true.** A quoted triple is not an IRI.
- **`<< <s> <p> ?o >> <q> ?x` and the SPARQL 1.2 reifier forms look up the quoted triples with that prefix** (one run of dictionary ids) instead of reading every `<q>` or `rdf:reifies` triple: 3.3 s and 220 MB to 0.01 s and 19 MB at 2 M annotations.- **`isIRI(<<s p o>>)` was true.** A quoted triple is not an IRI.

- **FZK-Haus: no pipe, duct or cable crosses a walkway (services data 2026-12-08).** The cellar redesign left pipes across the hall at body height: the reservoir's supply and return and the hot-water pipe, the antenna bonding cable at 0.45 m, and the water service across the cellar at 1.64 m. They are laid the way a plumber would: down through the floor beside the meter, under the cellar soffit (2.09 m over the floor), in the ceiling zone or along a wall. Same ids, same ends and feeds; lengths and the bill of quantities follow. The new `clearways` section of the data states the rule (nothing between 0.10 and 2.00 m over the floor and more than 0.30 m from a wall, with three listed exceptions), the generator checks it and `check_building_clearways.mjs` asserts zero violations. The page asks for `fzk-haus-systems-2026-12-08`.
- **FZK-Haus: every rectangular window has both shutter stacks.** The window at the back (EG-Fenster-8, east) had one, because the A/C service switch stood on the wall where the second one goes. The switch is lower now (data 2026-12-08); `check_building_facade.mjs` no longer allows an exception and asserts that every window's closed stacks cover the whole opening.
- **FZK-Haus: the same camera draws the same picture.** The near plane of the orbit, first person and flight views was only changed when the formula moved it by more than 8 %, so after a trip away and back (a top view and back to the start) the same camera had a slightly different near plane and a detail at the edge of a depth step could flip one pixel. A vision-mode check that compares screenshots failed about one run in five on that. The near plane is now exactly the formula.
- **FZK-Haus: a vision mode frame that recolours the house cost 100 ms in Thermal.** It refreshed the thermal model's temperatures three times (the frame, the mode's prepare and the warm-device marks). The mode refreshes once and the marks read the table it filled: 31 ms (most of it the model's own refresh), 18 in Noise, 4 in Air. A still view draws a frame in 2.5 ms against 2.1 in Normal; the check asserts at most 3 times, 100 ms for a recolouring frame and twice the draw-call budget.
- **Playground: AVIF pictures.** An address ending in `.avif` (or `.avifs`) is drawn as a picture, as `.jpg` and `.webp` addresses are. The 4K AVIF copies in the davidrumsey examples showed as plain links.

- **Playground WebMCP: the tools that run a query wait for a federated run.** `select_example`, `show_query` and `run_tab` reported a federated query finished, with an empty result, about 0.2 s after it started, while the page went on working. This hit all 46 federated catalog examples. The wait looked for activity only inside the active panel, but results are drawn in the results band below it, and a federated run leaves the Run button as it is. It now also looks in the visible result pane. A gate check serves a federation partner slowly and asserts the tool waits for the merged answer.

- **geoadmin-tiles: the starred example highlights the regions again.** "Graph + vector tiles in ONE .rete" asked for the IRIs of its sibling dataset geoadmin and returned 0 rows, so the map highlighted nothing. It now uses the file's own IRIs and highlights Spain's 19 regions. Its share card is refreshed.

- **One failed fetch no longer breaks the playground's concurrent reader.** When
  a range fetch failed ("Failed to fetch"), the suspended engine kept the block
  cache's in-flight marks, so the next read of those blocks panicked (`rete-wasm
  panic … no_threads.rs`) and the page switched readers. The failed fetch now
  returns an error to the engine, which unwinds, and the next query runs.

## [0.7.11] - 2026-12-05

0.7.11 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).
No answer changes: the new join plan and the faster arithmetic give the same
results, and `rete cypher` `MATCH (n) RETURN n` now returns its nodes. A
`--memory-budget-mb` build with `--pyramid-algo types` now writes a pyramid,
so the same command makes a different file.

### Added

- **FZK-Haus: simpler rainwater (services data 2026-12-04, designed).** Each downpipe now discharges at its foot, next to the house: it ends 0.15 m above the ground in an open shoe over a precast splash block (about 0.30 x 0.60 x 0.06 m, new node type `rain-splash-block`) that lies on a gravel strip along the plinth, which falls 2 % away from the house. The gullies, the two soakaway pits, the inspection chamber, the pit under the rain garden and all buried rainwater pipes are gone from this version; the rain garden stays in the land graph as a hollow and only takes surface water. The barrel and the diverter stay (the second diverter state is labelled "to the ground"; its id is still `to-drain`). On the page a stream falls from each shoe while it rains and a sheet of water grows on the block and the gravel in front with the rain rate and fades after the rain; `app.rain.garden()` answers with 0 l and `app.rain.splash(id)` is new. Water released next to the foundation is not ideal: the data says so in the block's note. Versions 2026-12-01 to 2026-12-03 are unchanged.

- **FZK-Haus: the garden is data (land data 2026-12-04, designed).** The fence and its gate, rocks, 8 more shrubs, patches of tufts, the stone path, the terrace with table, chairs and parasol, pots, lamps, the sundial, the flag, the weathervane and everything that hangs on the house (shutters per window, flower boxes, the number plate 12, the trellis) are items of the land graph with a box, a host and links to the ground, the nearest tree, the pool and the buried runs; the page reads them back (an item that is not in the data is not drawn), a click says what the data says, `list_garden` and `get_garden_item` list them, and the far trees, the far landscape and the birds stay page scenery on purpose. The land file is local until it is uploaded; without a `garden` section the page keeps its own layout.

- **FZK-Haus: CO2 in every room with basic wind (services data 2026-12-04, simulated).** A simple zone model on the page clock: people, the hob, infiltration and the ventilation unit, and the windows and doors that are open or tilted, driven by the weather's wind (what-if included) and the temperature difference. A window on the windward side ventilates more than the same window on the leeward side, two windows on opposite facades give a through flow that follows the wind. A new Air block in the Thermal panel and the tools `get_air` and `run_air`.

- **FZK-Haus: the stove's door adds CO2 (services data 2026-12-04, simulated).** The wood stove has a glass door that can be opened (click it, or use the inspector). With the stove lit and the door open, the living room gets the CO2 of the fire (about 1.55 m3/h at 6 kW, a typical figure) times 0.02, or times 0.10 while the flue spillage rule holds (assumptions); the Air block and `get_air` list it, and the CO2 kit's LED follows the room.

- **FZK-Haus: simple room acoustics (services data 2026-12-04, simulated).** The reverberation time of each room by Sabine (it equals the data's design values with the doors closed; an open door adds absorption), and the level in dB(A) from a television, the hood, the washing machine, the ventilation unit and the others, in the source room and through walls, floors and doors into the next rooms. An Acoustics block in the Thermal panel and the tools `get_acoustics` and `get_sound_between`.

- **FZK-Haus: a homemade CO2 monitor kit on a side table in the living room (services data 2026-12-04).** A designed example, not part of the house's controls: a breadboard, an Arduino Uno-class board, an NDIR CO2 sensor, three LEDs, resistors, a USB power supply and 12 wires in their own colours. The LED that the living room's CO2 asks for is lit (green below 800 ppm, amber to 1200, red above), dark when the kit has no power. The inspector shows the thresholds, the wiring and the firmware with a copy button; the tool `get_kit` and four ready queries cover it.

- **FZK-Haus: trackpad in first person and flight.** A two-finger scroll looks around and a pinch zooms the view, the mouse wheel still switches instruments; Settings has "Trackpad: scroll looks around" (auto, on, off). After X or Esc the aim stays at the crosshair until the cursor has moved more than 4 px.

- **FZK-Haus: a guided tour.** About > Take the tour (or `/`, "Take the tour", or the `start_tour` tool) glides through eight steps of the basics and puts the page back when it ends.

- **FZK-Haus: small things.** The view bobs a little while walking and breathes while standing (camera only, off with reduced motion or `app.walk.setBodyMotion(false)`). The loading screen shows a percentage. In x-ray the data cables are lime and the television cables magenta, and they glow, so they read inside the walls. In first person the right button held zooms in with the bare hand too (a short right click is still the menu). While the mouse is captured, Ctrl plus another key is no shortcut any more (Ctrl is the crouch): the page cancels what a page can, and in fullscreen Chrome and Edge also hold Ctrl+W, T and N.

- **FZK-Haus fixes.** The infrared thermometer reads a device that is warm while it runs (the lit stove 180 C, its flue, a lamp, the television) with the same stated typical value the thermal camera paints; it showed the room air. The first pick of the flashlight no longer holds the page for seconds: its light is in the scene from the start.

- **FZK-Haus: walk on the roof.** In first person the roof is a surface: a flight that comes down over it lands on it, the eye follows both slopes and the ridge, the chimney blocks, walking off the eave is a fall to the ground, and `app.walk.info().on` says where the walker stands.

- **Heat in the playground's file meter.** Over the strip of the file, a
  histogram shows how many times its bytes were fetched in this tab (earlier
  runs and the one running, counted exactly over the byte ranges), and bytes
  fetched more than once turn amber, orange or red, on the histogram and on
  the strip's marks; a federation's strips take the same colours. The line
  under it says how much was fetched again, in how many parts of the file and
  up to how many times. See [The file meter](docs/playground-guide.md#the-file-meter).
- **A tidier bar under the query editor.** Output and Strategy, each with a
  small `?` by its caption, and the Labels, Reason and All graphs switches,
  each with its own, sit on one line; the Sources, SPARQL AI and Run Query on
  the next, in one frame. A phone keeps its ⚙ Settings.

- **The graph-map and topic-map are rebuilt from a current file.** The tiles
  now come from `wikidata-2025-11-07.rete` (Wikidata 100 MB, format `0x08`) with
  the 0.7.10 CLI, and the viewers read them from
  `graph-map/wikidata-100mb-2025-11-07/` and name the graph, with a link to it in
  the playground. The two map viewers show a file meter: a strip of the whole
  `.pmtiles` with a mark for every byte range the page fetched, and a line saying
  how much of the file was read in how many requests. `build_topic_map.py` reads
  the `{communities: [...]}` shape `rete communities --json` returns now, and
  `run_all_shots.sh` uses the repo's own Range server. See
  [Graph-map and topic-map](docs/graph-map.md).

- **Each example has its `.rete`.** `examples/` carries the built file next to
  each source (`causal.rete`, `deps.rete`, `papers.rete` and the rest, 18 to
  30 KB each, with a card), so an example opens or answers a query without a
  build first. `scripts/build_examples.sh` writes them and the CLI smoke test
  checks they are what their sources build. The old `docs/examples/causal.rete`
  (format 0x02, which no current reader opens) is gone.

- **A DuckDB extension: SQL over `.rete` files.** `clients/duckdb` is a Rust
  extension on DuckDB's stable C API, so one binary per platform loads in
  DuckDB 1.3.0 and later. A class is a table and a predicate a column
  (`rete_tables`, `rete_columns`, `rete_table`, with LIST columns for repeated
  predicates and types read from the values); `rete_sparql` returns a SPARQL
  result as a table and `rete_triples` (or `FROM 'x.rete'`) the triples. Local
  paths and `http(s)://` URLs work alike; a remote catalog comes from the card
  or the SCHEMA section and is never walked. No filter pushdown yet, so a
  selective `WHERE` reads the whole table. Each release carries
  `rete-duckdb-<version>-<platform>.zip`; it is not in DuckDB's community
  registry yet. See [its page](docs/duckdb.md).

- **Retelens for Firefox.** The same extension, built for Firefox 140 or
  later, does what it does in Chrome: Hugging Face, GitHub and Zenodo pages,
  the viewer, the redirect of `.rete` links, the saved ranges, the light
  engine and the streamed rows. Each release attaches
  `retelens-firefox-<version>.zip` (and `retelens-firefox.zip`); it is not
  on addons.mozilla.org yet, so it loads as a temporary add-on. Its suite
  runs on Firefox stable and on 140.17.0 ESR before a release packs it.
  See [Chrome and Firefox — Retelens](docs/chrome.md#firefox).
- **A SQL tab in the playground.** The open graph as tables, the way the
  DuckDB extension sees it: a table per class, a column per predicate, a
  LIST where a predicate repeats. The sidebar lists the tables; a query reads
  the ones it names from the graph (up to a set number of rows per table,
  over HTTP range for a remote file) and DuckDB-Wasm runs the SQL in the
  page. `rete_tables()`, `rete_columns()`, `rete_table()`, `rete_sparql()` and
  `rete_triples()` work as in the extension. The result streams in: the
  first rows show as DuckDB sends them, more are drawn as the table scrolls,
  and Run turns into Stop while a query runs. While the tables are read, a
  line shows the range requests, the bytes fetched out of the file's size and
  the time, and a query that is only `SELECT … FROM` one table `LIMIT n` reads
  n rows of it (on the 1.16 GB Hugging Face graph, `SELECT * FROM model LIMIT
  10` went from 32 s and 139 MB to 5 s and 12 MB). Agents get a `sql_query` tool
  (23 WebMCP tools). See [the playground guide](docs/playground-guide.md#sql).
- **The FZK-Haus page in Spanish and German, with weather, solar and a bill.**
  The interface and every name from the graphs follow the language (EN, ES,
  DE). A third graph holds hourly weather for the site from two public
  sources, a typical year (PVGIS) and the real year 2025 (ERA5 through
  Open-Meteo), joined to the house by its site IRI; it drives the thermal day
  and can be overridden to simulate rain, snow, fog, a heat wave or a storm.
  The services graph gains a 10 kWp solar array, an inverter, a battery, a
  tariff and the connections from the street; an Energy tab works out
  production, use and the bill by day and year. Also new: first person with
  a free mouse, click to use, a context menu and a jump; shadows from the
  trees onto the walls and into the rooms; the moon, and the sun's paths
  over the year; a minimap; readings with gauges and plots; a graph view
  with boxes, right-angled edges, one- and two-hop views and moving flows; a
  redesigned inspector that draws supply and load paths as steps; a bottom
  panel that docks on the right. 73 WebMCP tools. The services and energy
  layers are a design, not a survey, and the models are simple ones on
  typical climate. See [its guide](docs/building-guide.md).
- **FZK-Haus page, second batch: the land, the pool, signals, a year overview and more.**
  A land graph (terrain, kinds of ground, 8 trees and 26 shrubs with root
  space, growth and foliage by temperature) shapes the garden; without it the
  ground stays flat. New in the page: a swimming pool with its plant house, a
  roof window, a propane hob with an extract hood, rainwater to a barrel and
  a rain garden, façade shutters, flower boxes, a stone path, a weathervane
  and a flag, passing cloud shadows, a television, simulated signal
  strengths (mobile, Wi-Fi, FM, DAB+, GPS), a year overview, a Materials tab
  with the bill of quantities, a photo camera and a thermal camera,
  instruments you can put down, steps, the spiral stair and swimming in first
  person, a terminal, and a session graph of what the page computes, with its
  inputs, in the query stores; a running line of tips over the top bar.
  122 WebMCP tools. The services, the land, the pool, the signals and the
  television are designed or simulated; the README says which.
  The two round gable windows open (centre pivot: closed, tilted 15, open 60
  degrees), the data and television cables lie in conduits with flush pull
  boxes, and what rests closed or unplugged on purpose is standby, not a
  fault.
  Data: services 2026-12-03, weather 2026-11-29, land 2026-11-30.
  See [its guide](docs/building-guide.md).
- **The playground shows a remote query's rows while it runs.** A
  `SELECT` on a remote graph puts its rows in the output you chose as they
  are found (up to the 500 a table holds, 2,000 in the other outputs; each
  within a tenth of a second of being found), with the count so far, and the result replaces them when
  it ends; Cancel keeps them. Both readers do it: the plain one through
  `query_rows_stream`, the concurrent (Asyncify) one through a new driven call
  in its glue. Views other than Table now read their rows through the same
  result handle. See [the guide](docs/playground-guide.md#watching-the-bytes-and-the-caches).
- **Playground tables have pages.** Under a table: « ‹ *Rows 1–12 of N* › »
  and Rows per page (12, 50, 100, 500), in place of Show more. A remote
  table reads its first 500 rows as before; a later page is read from the
  result the engine worker keeps (its rows stay ids; only that page is
  decoded), so every row of a 20,000-row result can be reached. The engine
  worker now runs its queries one after another, each with its own
  counters: two posted at once used to interleave on the concurrent reader
  and could lose rows.
- **The playground's file meter, in place of the spinner.** While SPARQL,
  Cypher, SHACL, the SQL tab or another read of a remote file runs, the
  landing page's strip of the file shows each part fetched (bright while
  new, the parts of earlier runs faint), byte 0 to the file's size, with
  what the run is doing above it and *Read X of a Y file (p%) · N requests
  · T* under it. A graph held in the tab is one full bar. See
  [the guide](docs/playground-guide.md#the-file-meter).
- **Federation in the playground runs its sources at once, and shows them.**
  Remote sources other than the open dataset run on a pool of up to four
  engine workers instead of one after another, so the eight deps.dev shards
  are read side by side. While it runs, each source has a line (state,
  requests, bytes, rows, time) and a strip of its file where the parts
  being fetched light up, as on the landing page; a log says what each source
  was asked (the join's `ASK` probes, each step's sub-query) and what it
  answered, and stays under the result. A union `SELECT` shows its merged
  rows as they arrive, with the time to the first row. The worker's progress
  messages now carry the file's length and the byte spans of each fetch.
  See [Federation](docs/federation.md#in-the-playground).
- **A Cypher tab in the playground.** Write `MATCH … WHERE … RETURN … LIMIT`
  against any catalog dataset, bundled or remote. Labels, relationship types
  and properties are looked up in the file's schema by local name or label
  (`(p:Paper)-[:cites]->(q:Paper)`), the sidebar lists the names you can use,
  and the examples come from the dataset's own classes and relations. The
  SPARQL each query becomes shows under the editor and opens in the SPARQL
  console with one click; results, Cancel, History and links (`mode=cypher&cq=…`)
  work as they do for SPARQL. A name that is not in the schema is an error that
  says which names are. The CLI and the browser share one translator, now in
  rete-core, exported to JavaScript as `cypher_to_sparql`; agents get a
  `run_cypher` WebMCP tool, and `read_page` in the Cypher tab returns the
  query, its SPARQL and the result line. See [the guide](docs/playground-guide.md#cypher).

### Changed

- **Retelens, the Claude Desktop extension and the Blender add-on name the
  release version in their sources.** Their manifests read 0.0.0 or 0.1.0;
  the builds stamped the right version into what they shipped, except the
  Blender add-on's `bl_info`, which older Blenders show. `sync_versions.py`
  now sets and checks them with every other channel.
- **The FZK-Haus page on a phone.** It draws nothing while nobody touches
  it at low quality (it drew about 40 frames a second before), a frame
  costs about a third less CPU, the house fits a portrait screen, and low
  quality is sharper on dense screens. A phone gets a note, once, that the
  page works there and a desktop shows more. A browser without WebGL is
  told so in words. In first person, crouch is Left Ctrl or C: Cmd no
  longer crouches.
- **FZK-Haus: problem marks only in sight.** A Display switch hides the X
  of a device without supply when the device is behind a wall, a floor or
  the roof. Off by default: the marks show through walls as before.

- **Tables show 100 rows a page**, and Rows per page offers 100, 250 or 500
  (it was 12, 50, 100 or 500).
- **The playground's mode rail stays in view on a short window.** It scrolled
  away with the page whenever the window was shorter than the whole rail
  (about 990 px with the header): it now takes tighter buttons, then icons
  only (each keeps its tip), so it fits under the header and stays put.

- **`rete build --memory-budget-mb` writes a `types` pyramid.** With
  `--pyramid-algo types` the memory-bounded build reads the default graph back
  from its finished index and writes the `rdf:type` pyramid, so `rete summary`
  and the community views work on such a file. It is the in-RAM build's, except
  that a subject with several types joins its smallest class, where the in-RAM
  build takes the first type it reads. It needs 12 bytes per statement and about
  170 per subject, and when that is more than half the budget, or no subject has
  a type, the build says so, writes no pyramid, and its build record says none.
  Louvain, the default, still needs the in-RAM build. See
  [the memory-bounded build](docs/cli.md#rete-build-inputs--o-outrete---format-nttlnqtrigrdfxmljellyjsonldyamlld---merge-files----graph-per-file---graph-base-iri---context-irifile---fetch-contexts---quoted-triple-syntax-rdf12rdf-star).
- **Parallel range reads are on by default in the playground.** The page
  reloads once into cross-origin isolation on the first visit, then fetches
  each query's ranges across a pool of workers. Safari, which cannot isolate
  the page this way, and automated browsers keep the sequential reads;
  turning it off in Settings is remembered, and `?parallel=0` or `?parallel=1`
  decides for one visit. The SQL tab and the Explore backends (DuckDB-Wasm,
  SQLite) work under it. On the 1 GB Hugging Face graph a `FILTER` scan
  went from 17.9 s to 11.9 s.
- **The playground's details panel stays in view while the workbench
  scrolls.** It sticks under the headers and scrolls on its own when taller
  than the window.
- **A query of two parts, each starting at its own constant, joins them as
  two halves.** Two tables compared by territory and period (`?s1 :table <T1>
  ; :territory ?t . ?o1 :series ?s1 ; :period ?p` and the same for `<T2>`)
  were joined one pattern at a time: the 8,890 rows of the first part met
  every series of their territory before `<T2>` applied, and the query ran
  out of 3 GB. The second part is now joined on its own and hashed to the
  first: 0.2 s. The same rows; only the plan changes. See
  [Star joins](docs/star-joins.md#two-halves-each-with-its-own-constant).
- **Arithmetic in a query costs about a third of what it did, and a sum over
  a joined column about two thirds.** `?a * (1 - ?b)` wrote the inner result
  as a literal and read it back, and `SUM` looked every computed value up in
  a cache by its text. Operations now stay in numbers until the result is
  written, rounding to 15 digits is done in arithmetic when that is provably
  the same number, a computed value is read instead of cached, and a node
  read only for its number is no longer kept as text too. On 600,572 TPC-H
  line items: `SUM(?p)` over a two-predicate star 65 ms to 44 ms,
  `SUM(?p * (1 - ?d))` 142 ms to 74 ms. The same results, digit for digit.
- **The FZK-Haus browser checks run locally, not in CI.** CI keeps the static
  check of the page (modules, imports, translations, files, data versions);
  the browser checks, 38 with the dashboard, run on a GPU with
  `bash tests/gate/run-building.sh` before a PR (see `tests/gate/README.md`).

### Fixed

- **A card for a file with large literals ran out of memory.** The card pass
  decoded the literals of a window of 65,536 ids at once and sized the slice
  from its first and last term only, so a run of large ones between two small
  ones was decoded together: a 7.9 M-statement file with 10,548 photographs
  stored as `xsd:base64Binary` (11 GB as text) was killed at 4 GB under
  `--memory-budget-mb 2048`. The literals are now read one at a time, and the
  same file is carded inside the budget. `rete recard` and `rete merge --card`
  take the same pass.
- **`rete cypher` `MATCH (n) RETURN n` returned one empty row.** A node with
  no label or relationship bound nothing. It is now anchored on any triple
  the node has, and each node comes back once. Text comparisons in `WHERE`
  match the lexical form, so `n.name = "Alice"` finds `"Alice"@en`. A
  variable that `MATCH` does not bind is an error, and a full IRI in
  backticks, `//` comments and a trailing `;` are accepted.

## [0.7.10] - 2026-11-28

0.7.10 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).
It changes how SPARQL joins are planned, which changes no answer, and how
aggregates treat a row without a value, which does.

### Added

- **The FZK-Haus page is a house you can operate.** On top of the IFC model
  there is a second graph with a designed services layer: wiring, water,
  drainage, heating, cooling, ventilation, network, structure down to the
  foundations, the inputs of a thermal model, and states with rules. Labels
  are in English, Spanish and German. The page is now a dashboard: menus,
  side panels, an inspector, a SPARQL console, a clustered graph of the whole
  data, SHACL validation with 19 example shapes, scenarios (trip a breaker,
  close the water main, remove a bearing wall), a thermal day, and logs. The
  viewport has four views, sections, walk and fly modes, doors and windows
  that open, the sun at the site's real orientation, and a reset. 56 WebMCP
  tools. The data is on R2. See [its guide](docs/building-guide.md).

### Changed

- **Result-changing: `SUM`, `AVG`, `MIN` and `GROUP_CONCAT` leave out a row
  without a value.** A variable left unbound by an `OPTIONAL` (or an argument
  that errors) made the aggregate unbound for the whole group since 0.3.3,
  following the letter of SPARQL 1.1 §18.5.1. `SELECT ?t (COUNT(?d) AS ?n)
  (MIN(?kd) AS ?best)` with `?kd` optional reported 833 designs and no best
  value, without a warning. The row is now left out, as `COUNT` and `MAX`
  already did and as SQL does with NULL. A bound value of the wrong kind is
  still an error (a non-number in `SUM` / `AVG`, a non-string in
  `GROUP_CONCAT`), and W3C conformance is unchanged. See
  [Expression errors](docs/sparql.md#errors).
- **Star joins are one merge.** Patterns on one subject
  (`?s :a ?x ; :b ?y ; :c ?z`) are joined in a single pass over their
  subject-sorted streams when each is estimated above 65,536 triples; only
  the first two were merged before, and each further pattern was scanned into
  a relation and hash-joined. A query that is one star streams; a star inside
  a larger pattern is built once and joined as one relation. A file built
  with `--permutations 3` keeps the previous plan. On TPC-H at scale factor
  0.1 as RDF (12.5 M triples, a file built by 0.7.8), as SPARQL: Q1 5.45 s to
  0.31 s, Q6 1.47 s to 0.04 s, and Q1's peak memory 1.6 GB to 0.3 GB. See
  [Star joins](docs/star-joins.md).
- **A small pattern is scanned once instead of being looked up per row.** When
  more than 512 rows ask about a pattern of at most about a million triples,
  they are more than a 512th of it and they do not bind its subject, it is
  scanned and hash-joined. A lookup by object into a large predicate cost
  330 µs: joining 20,000 parts to their 600,572 line items took 6.6 s by
  lookup and 0.3 s by scan. TPC-H Q3 7.46 s to 0.33 s, Q5 4.91 s to 0.33 s,
  Q14 9.67 s to 0.68 s, Q19 8.00 s to 0.26 s.
- **Patterns are ordered by what they add per row.** After the first pattern,
  the next is the one that adds the fewest rows to each row already joined
  (its size divided by the measured number of distinct subjects or objects of
  its predicate), not the smallest on its own. Two stars that share two
  variables were joined on one of them and filtered on the other afterwards:
  7 M intermediate rows and more than 4 GB for an answer of 1,332 rows, now
  0.1 s. A join whose intermediate result is measured above two million rows
  streams instead of being built in memory.

### Fixed

- **A lookup inside a wide group seeks.** One subject with tens of thousands
  of values for a predicate (or one object with as many subjects) was read
  from the start of its group on every lookup. The block now keeps
  checkpoints inside such a group: 72 µs to 5 µs per lookup on the measured
  case.
- **`schema()` runs in bounded memory.** The schema profile of a file without
  a stored one is derived by streaming the sorted sections, as the card is.
  On the 12.5 M-triple TPC-H file it ran out of 4 GB; it takes 0.5 s and
  112 MB. Python, R, JavaScript and `rete inspect` use it.

## [0.7.9] - 2026-11-28

0.7.9 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).
rete-server replaces the relay and ships as `ghcr.io/caviri/rete-server` from this release on.

### Added

- **`media_preview` in rete-server.** A model can look at a picture a graph
  points to: an IIIF manifest page, an IIIF image or a plain image URL comes
  back as one small JPEG. Public hosts only, with size and time limits;
  `--no-media-preview` turns it off.
- **The playground shows what an agent does, and gives it more tools.** A
  label names each WebMCP call while it runs and Settings → Agents lists them
  all. With "Follow the agent" on (the default) the reading tools show what
  they read: a query lands in the editor with its result, the card opens, the
  Schema tab comes forward. Seven new tools, 22 in all: `describe_dataset`,
  `get_settings`, `set_settings`, `get_cache`, `clear_cache`, `get_history`
  and `get_activity`.
- **The BIM pair viewer offers its actions as WebMCP tools.** An agent can
  switch project and view and query the 224-model corpus; eight tools. See
  [its guide](docs/bim-pair-guide.md#agents).
- **The playground offers its actions to browser agents as WebMCP tools.**
  An agent can list and open datasets, read the card and the schema, run
  SPARQL and get the rows, load an example, switch tabs, and build a `.rete`
  from RDF text and save it, on the page the person is looking at. Fifteen
  tools; nothing is registered in a browser without WebMCP. See
  [the playground guide](docs/playground-guide.md#agents).

- **semantic-site, a second Claude Code plugin in the repo's marketplace**
  (`plugins/semantic-site`, `/plugin install semantic-site@rete`). It builds a
  static website from CSV, JSON, JSON-LD, NDJSON, N-Triples or N-Quads, and
  every page it makes is HTML content, schema.org JSON-LD, an entry in a static
  JSON API (`api/index.json`, a file per list and per item, OpenAPI,
  `llms.txt`) and a set of WebMCP tools registered with
  `document.modelContext` (search, list and filter items, read one, see and
  change what the user is looking at, and SPARQL when an endpoint is set).
  Three skills: `semantic-site`, `webmcp-tools` (WebMCP on any page, with a
  dependency-free kit) and `site-check` (pages, links, JSON-LD, the API, and a
  run of every read-only tool). Node 20 or newer, no packages; it does not need
  rete.
- **The graph view in Claude Desktop, the file explorer and the desktop app
  draws rows as Retelens does.** The table draws pictures, IIIF manifests,
  geometries as small maps and links in its cells, with a chart of each
  column's values under its name (a click on a bar filters the rows); cards
  gain IIIF, Map, Markdown and Map layer fields; a new Map tab draws WKT
  geometries or latitude and longitude over the open OpenStreetMap basemap,
  with `.pmtiles` columns as layers. A query's hints choose the tab
  (`# view: map`, also `graph_view`'s `options.view: "map"`) and name the
  columns. In the file explorer and the desktop app, a SPARQL result opens on
  Graph, Table, Cards or Map.
- **Retelens, a browser extension for Chrome and Brave** (`clients/chrome`). It opens `.rete` files
  where they are hosted instead of downloading them: on Hugging Face datasets
  and buckets, GitHub and Zenodo inside the page, in each site's look, and any
  other `.rete` link in a viewer with a Download button. It shows the file's
  Dataset Card, tables from its example queries, results as a table, cards or
  a graph (force, hierarchical, radial, hive plot, circos and chord layouts),
  and a SPARQL console. Every release attaches `retelens-<version>.zip` and
  `retelens.zip`, built with the engine of the same commit.
  Each table column shows its statistics under its name, as Hugging Face's
  dataset viewer does (a histogram or the values, % empty), and a click on a
  bar filters the column. Maps use an open PMTiles basemap: OpenStreetMap
  as the Protomaps basemap (zoom 0 to 12) on data.graphplaza.com and in the
  rete-public bucket, or any archive set in the popup.
  The query list and the Examples panel filter queries by words and by view
  (also in a Hugging Face or Zenodo page's box, where the list did not open).
  The query's SPARQL starts folded in the viewer and the Data Studio too.
  The graph view's labels stay light in dark mode on Hugging Face, whose
  colours are now oklch (Tailwind v4), which the graph drew as black.
  A `.pmtiles` file page on Hugging Face (dataset or bucket) or GitHub shows
  the archive as a map with its header, layers and attribution, where the
  site says it cannot display a binary file; a raster archive is drawn over
  the open basemap.
  The SPARQL console colours the query and numbers its lines. On a
  Hugging Face dataset with nothing its own viewer can tabulate, Retelens
  takes the viewer box at once (about 0.8 s after the page loads, from 3.3 s),
  and says what it is doing while a file opens.
  When a page has several `.rete` files, Retelens opens none of them: it
  lists them and asks which one to open, each with an About that shows its
  card (title, description, statements, licence) read on its own, a few kB.
  Example queries can carry hints in their comments (`# view: map`,
  `# column ?var: Label — note`): the query lists show the suited view and
  the explained columns, and each query opens in its view. A column of
  `.pmtiles` URLs is drawn as a map layer. The default example is the comarca
  de Antequera (points, lines, polygons and a relief raster), the first file
  of the rete-graphs dataset on Hugging Face.
  Results are drawn as in the playground: thumbnails, IIIF manifests as paged
  viewers, WKT geometries as locator maps, audio and video players, a render
  type per column, cards with the picture first and a swipeable focus view,
  and a Map view for results with geometry. `.pmtiles` links open as a map,
  and a PMTiles archive inside a `.rete` is drawn under the result. On request,
  *Read this page's data* turns a web page's schema.org JSON-LD and microdata
  into a reader view (a recipe as its ingredients and steps, without the page
  around them) and a `.rete` built in the tab, to query or download.
- **Query like a child**, a page that sketches a SPARQL query by dragging
  blocks (`site/query-like-a-child/`, served at `/query-like-a-child/`). It
  works without a file: open slots stand for variables and the query can be
  copied. With a `.rete` link it lists the file's kinds and properties from
  its card, ranks the properties that fit a kind, finds things by name, and
  shows the rows beside the sketch. Documented in
  `docs/query-like-a-child.md`, under Tools and integrations.
- **`rete-server`: the REST API, SPARQL endpoints and MCP server as one app, with token auth.** `ghcr.io/caviri/rete-server` (amd64 and arm64; not published to PyPI), or `pip install ./clients/server` from a checkout, then `rete-server --token …`: `/api` (REST, documented at `/docs`), `/sparql/<dataset>` (SPARQL 1.1 Protocol), `/mcp` (streamable HTTP, 16 tools), `/health`. With one or more tokens set, every route but `/health` needs `Authorization: Bearer <token>` (a token file or Docker secret works; `?token=` only when `RETE_QUERY_TOKEN=1`, and it is stripped before the access log). It answers for the catalog published at `https://data.graphplaza.com/catalog.json` (re-read every 10 minutes by ETag; a bundled copy of 103 datasets stands in when it cannot be read), for a folder of `.rete` files (`--data`, each described by its own card), or for any catalog file or URL (`--catalog`). Every flag is also a `RETE_*` variable, so the image needs none. Compared with the relay it replaces: one process with shared graph handles instead of two workers with a copy each; a graph is opened once when many first queries arrive together; catalog lookups are a dict access instead of re-reading `catalog.json` and walking the data folder on every request; `POST /sparql` no longer runs its query on the event loop; a request waiting for a busy graph gets 503 after the query timeout instead of holding a thread; `url=` refuses loopback, private and link-local addresses (`RETE_ALLOW_PRIVATE_URLS=1` lifts it). The relay's own token only covered its byte plane; `/api`, `/sparql` and `/mcp` were open. See `clients/server/README.md`.
- **`rete-server`: the REST API, SPARQL endpoints and MCP server as one app, with token auth.** `ghcr.io/caviri/rete-server` (amd64 and arm64; not published to PyPI), or `pip install ./clients/server` from a checkout, then `rete-server --token …`: `/api` (REST, documented at `/docs`), `/sparql/<dataset>` (SPARQL 1.1 Protocol), `/mcp` (streamable HTTP, 19 tools), `/health`. With one or more tokens set, every route but `/health` needs `Authorization: Bearer <token>` (a token file or Docker secret works; `?token=` only when `RETE_QUERY_TOKEN=1`, and it is stripped before the access log). It answers for the catalog published at `https://data.graphplaza.com/catalog.json` (re-read every 10 minutes by ETag; a bundled copy of 103 datasets stands in when it cannot be read), for a folder of `.rete` files (`--data`, each described by its own card), or for any catalog file or URL (`--catalog`). Every flag is also a `RETE_*` variable, so the image needs none. Compared with the relay it replaces: one process with shared graph handles instead of two workers with a copy each; a graph is opened once when many first queries arrive together; catalog lookups are a dict access instead of re-reading `catalog.json` and walking the data folder on every request; `POST /sparql` no longer runs its query on the event loop; a request waiting for a busy graph gets 503 after the query timeout instead of holding a thread; `url=` refuses loopback, private and link-local addresses (`RETE_ALLOW_PRIVATE_URLS=1` lifts it). The relay's own token only covered its byte plane; `/api`, `/sparql` and `/mcp` were open. See `clients/server/README.md`.
- **The graph view in rete-server.** `graph_view` draws a query's results, an entity's neighbourhood or a dataset's schema as an interactive graph in the conversation, the same view the Claude Desktop extension shows: the server sends the page as an MCP App (`ui://rete/graph-view.html`) and the client renders it. `graph_view_update` and `graph_view_state` are Claude's side; six app-only tools serve the page, so the data never passes through the model. A file attached to the chat opens when the user chooses or drops it in the view and becomes a `generated/…` dataset (`RETE_UPLOAD_MAX_MB`, default 64; off with `--no-author`). The page is the extension's own build, copied by `clients/mcpb/build-explorer.mjs` and checked by CI; the tools are a Python port of its `views.mjs`, tested in Chromium behind the MCP Apps SDK's host bridge.
- **Skills from rete-server.** Four skills travel with the MCP server (Skills over MCP, the `io.modelcontextprotocol/skills` extension): `build-rete` (a complete `.rete`: model, card, examples, shapes, build, verify), `query`, `network-analysis` and `web-pages`. A client that supports them, such as Claude Code (beta, v2.1.331+), lists only their names and descriptions and loads one when it is needed; every SPARQL block in them is run against a real graph by the tests. Clients without skills still get the short workflow in the server instructions.
- **Long queries as MCP tasks in rete-server.** `sparql_query`, `validate_shacl` and `build_rete` run as background tasks for clients that ask for them (the `io.modelcontextprotocol/tasks` extension, protocol 2026-07-28: Claude Code v2.1.304+, new claude.ai chats), so the conversation goes on while a big query runs. A task has its own time limit (`RETE_TASK_TIMEOUT_S`, default 900), workers (`RETE_TASK_WORKERS`, 2) and engine handle, so quick calls are not kept waiting. Other clients get the usual answer. Cancelling drops the result; the engine still finishes the query it is in.
- **Big answers stay out of the conversation.** A `sparql_query` answer over 200 rows (`RETE_INLINE_ROWS`) is stored for an hour and comes back as its first rows, a `result` handle and a `resource_link`; `result_rows` pages through it, and `GET /api/results/{id}` downloads it as JSON, SPARQL JSON, CSV, TSV or N-Triples.
- **A home page for rete-server.** `/` is now a page in the landing's design: the datasets with their cards, a SPARQL box with starter queries, a drop zone, and how to connect an agent. Dropping an RDF file or a `.rete` sends it to the new `POST /api/uploads`, which builds it into a dataset (with authoring on); the same endpoint takes a file from `curl`, so Claude Code can send one without it entering the conversation. In browsers with WebMCP the page offers its actions as tools, named like the playground's. The page's HTML, CSS and JS load without a token; it asks for one and sends it with every call, and all data still needs it.
- **`catalog.json` next to the data.** `scripts/export_catalog.py` (was `export_space_catalog.py`) projects `catalog.js` for rete-server; `catalog-publish.yml` uploads it to R2 on every catalog change on `main` (it needs the `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_S3_ENDPOINT` secrets) and fails a PR whose bundled copy is stale.

### Changed

- **rete-server's home page is friendlier, and the public server is open.** The page speaks like the landing ("Your RDF graphs in one place. *Query them here, or from your agent.*"), walks through three steps (pick a graph, ask a question, connect your agent), runs a graph's starter questions in one click with the SPARQL behind a toggle, shows the fastest catalog graphs first and the server's own files in a collapsed group, and has connection tabs for Claude Code, claude.ai, ChatGPT and Python. An open server shows no token UI; a server with uploads off offers the playground and `docker run` instead of a drop zone. The Hugging Face Space runs it open and read-only (`RETE_AUTHOR=0`), and `docs/agents.md` describes that server (16 tools, the graph view, skills, tasks; no media tools).
- **The ISWC demo's agent extension is the 0.7.8 `rete.mcpb`.** It names the
  new addresses of the batch 3 catalog files and has the graph view's card
  view and hive layout.
- **The plaza is redesigned and lists the whole catalog.** graphplaza.com now
  shows every dataset of the playground catalog (103, from a generated
  `plaza.json`) with search and filters, a schema preview drawn from each
  file's card, and a query page per dataset. It runs the 0.7.8 engine (0.7.5
  before). In browsers with WebMCP, the pages offer their search
  and query functions to agents as tools.

### Removed

- **The relay (`clients/relay`, `ghcr.io/caviri/rete-relay`).** Its byte plane (HTTP Range over a FUSE-mounted bucket) has had no users since the files moved to R2, which serves ranges and CORS itself; its query planes live on in rete-server. The media tools (`embed_media`, `media_preview`, `/api/media/*`) and the `branding.json` landing page did not move over.

### Fixed

- **The BIM pair viewer's query panel works again.** It still asked for
  `gni-bim.rete`, a name that went away when the catalog files got their
  dates, and every query failed with "bad magic". It reads
  `gni-bim-2026-07-22.rete` now, a missing file is reported as such, and a
  gate check runs the panel against the live file.
- **`--progress json` and `plain` always open with the start line.** A run
  shorter than one tick of the progress sampler (a recard of a small file)
  could end with `done` and no `start` before it. This also made the
  `progress recard` smoke check fail now and then in CI.
- **Deriving a card for a graph with large literals stays inside the memory
  budget.** `rete build --memory-budget-mb` and `rete recard`
  read every literal once to profile it, 65,536 at a time. Literals that
  embed a file (an image as `xsd:base64Binary`) made one such batch several
  gigabytes, whatever the budget: a 14 GB graph of paintings was stopped at a
  4 GB limit. A batch is now also cut by the bytes it decodes, about 64 MiB
  at a time. The card is the same.
- **`LIMIT`, `OFFSET` and `ORDER BY` on CONSTRUCT and DESCRIBE.** They were
  ignored: every solution was written, also when the cut sat in a subquery
  (`CONSTRUCT { … } WHERE { { SELECT … LIMIT 5 } }`). They now sort and cut
  the solutions before the template is filled, and a `LIMIT` stops the scan
  there, so a CONSTRUCT with a small `LIMIT` on a large remote file reads
  what a SELECT with that `LIMIT` reads.

## [0.7.8] - 2026-11-22

0.7.8 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Changed

- **8 more catalog files have new addresses.** `causenet`, `databnf`,
  `epfl-graph`, both `gharchive` months, `orcid`, `wikiart` and
  `crossref-citations` are format `0x08` with a full card, under
  `<name>-<version or source date>.rete`. `web/datasets.moved.json` lists each
  old and new address. `wikiart` was written by 0.7.7, with the small
  dictionary directory: 23.46 GB (was 25.4 GB).

### Security

- **`url` 2.5.9.** The lockfiles move from `url` 2.5.8, which RUSTSEC-2026-0592
  flags (a stack overflow in `Url::origin()` on nested `blob:` URLs).

## [0.7.7] - 2026-11-20

0.7.7 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Added

- **The MCPB graph view has a card view and a hive layout.** Cards is a third
  tab beside Graph and Table: one card per row, as a masonry, with a Fields menu
  that picks how each column is drawn (text, link, button, image, audio, video,
  3D, PDF, number; detected from the value when left on auto), as in the
  playground. Media loads when a card scrolls into view. In Claude Desktop it
  loads only from the sites the extension declares (`RETE_VIEW_MEDIA_DOMAINS`
  replaces the list); elsewhere the card shows a link. Hive is a new layout:
  nodes sit on a few axes (by class, role, kind or degree) and are ordered
  along them by their links. `graph_view` takes `view: "cards"`, `card_fields`,
  `layout: "hive"`, `hive_axes` and `hive_order`. The file explorer's copy of
  the view has both.

### Fixed

- **A format 0x08 file of very large typed literals has a small dictionary
  directory.** The routing key between two dictionary chunks of typed
  literals (an embedded image as `xsd:base64Binary`, a WKT polygon) was the
  whole first literal, so a file of 137 KiB literals carried an 800 MB
  directory that the first query read and decoded (a `LIMIT 1` scan read
  800 MB and the card's `ov-one-row` was dropped; an aggregate over the
  literals was killed at 8 GB). The key is now the literal cut one byte past
  where it differs from its predecessor. Files written before keep working;
  they get the small directory when they are written again (`rete convert`).

## [0.7.6] - 2026-11-19

0.7.6 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Changed

- **The ISWC demo's agent extension is the 0.7.5 `rete.mcpb`** (#494). The
  0.7.4 bundle still named the old addresses of the 36 catalog files moved in
  0.7.5.
- **The landing page's console queries Linked Jazz and Wikidata paintings**
  (#496). The hosting-cost section is hidden for now.

### Fixed

- **`EXISTS` outside a `FILTER` reads the row** (#497). In a `BIND`, a projected
  expression, an aggregate's argument, a `GROUP BY` or an `ORDER BY` key,
  `EXISTS` was `false` on every row and `NOT EXISTS` `true`, so
  `BIND(IF(NOT EXISTS { ?s :path ?p }, "no-path", "has-path") AS ?x)` gave
  `"no-path"` for every `?s`, and `SUM(IF(EXISTS { … }, 1, 0))` was 0. A bare
  `(EXISTS { … } AS ?x)` was unbound. Each is now decided per row against
  the active graph, as in a `FILTER`.
- **The plaza runs the 0.7.5 engine** (#495). It ran 0.3.0, which reads no current
  catalog file, and its card reader knew only the `0x05` header, so its five
  remote datasets (all format `0x08`) did not open. It reads `0x05` to `0x08`
  now, including the zstd-compressed cards of `0x06` on.

## [0.7.5] - 2026-11-15

0.7.5 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Added

- **File explorer: a home, catalogs, and the graph view** (#492). The home
  lists the files you opened and the files of the catalogs you subscribe to,
  each with a picture drawn from its card; paste a catalog's link (any JSON
  list of `.rete` links) to subscribe. rete's own catalog is subscribed by
  default and replaces the old hard-coded list. A third layout, Graph, is the
  Claude Desktop extension's graph view hosted in the explorer: it draws the
  schema, a sample, a class, an entity and its links, or query results.

### Changed

- **36 more catalog files have new addresses** (#488). The large single files
  and the shards of `deps-dev` and `wikidata-xxl` are format `0x08` with a full
  card, under `<name>-<version or source date>.rete`. `web/datasets.moved.json`
  lists each old and new address. Sizes in the catalog are those of the
  published files: `switzerland-fedlex` went from 1.04 GB to 232 MB (its 497,905
  named graphs are one quad index now) and `nanopubs` from 3.88 GB to 2.52 GB.
  The relay's catalog has 103 datasets.
- **`opencitations` is no longer a catalog dataset.** `opencitations-meta` has
  the same works in the OpenCitations Data Model. The README's remote example
  and the playground guide's link use it now.
- **The ISWC demo's agent extension is the 0.7.4 `rete.mcpb`** (#485). The old
  three-dataset build (engine 0.3.0) could not read format `0x08` and still
  named open-pulse's old address. The agent page now describes the extension
  it serves, and its table gives the published files' counts and sizes.
- **The landing page's How it works draws live figures, and a section says
  what hosting costs** (#491).

### Fixed

- **File explorer: format `0x06`–`0x08` files** (#492). Its header reader knew
  only the `0x05` layout: on a current file it showed the file's length as its
  statement count, no card, and no sections. It reads `0x05` to `0x08` now.
- **Desktop extension: expanding a node in the graph view read all its links**
  (#492). The engine does not apply `LIMIT` to a `CONSTRUCT`, so expanding a
  hub, or the 300-statement sample of an opened file, read everything. Both
  are `SELECT … LIMIT` queries now.
- **Desktop extension: a schema with parallel relations drew half** (#492).
  Two predicates between the same two classes (the MTG schema has three from
  Battle to Color) made the layered layout throw.
- **Catalog sizes of the 62 files moved in 0.7.4** (#486). 45 of them still
  showed the size of an earlier conversion, not of the file that is published
  (open-pulse said 57.8 MB for a 50.2 MB file). The playground, the relay
  catalog and the share pages and cards now give the published sizes.
- **Playground: the ontology reference of a file with no schema and no
  ontology.** The live sample of classes and predicates was passed to the
  renderer in an old shape and threw; the panel stayed empty.
- **The last pages that read old catalog addresses** (#489). The YASGUI page
  opened `wikidata-100MB` and the ISWC demo notebook `zenodo-records` at their
  old addresses; they open the new files. The plaza's manifest names the new
  `chemotion` and `getty-ulan` files too, but the live plaza still runs the
  0.3.0 engine, which reads no current catalog file, until its redesign ships.

## [0.7.4] - 2026-11-14

0.7.4 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Changed

- **62 catalog files have new addresses.** They are format 0x08 with a full card, named `<name>-<version or source date>.rete` (#473). `web/datasets.moved.json` lists each old and new address. The relay's catalog is exported again from the playground catalog (104 datasets, all on their current addresses), and the pages that still ran a reader older than 0.7.0 now run the current engine: the ISWC demo's playground (now the current playground), the historical atlas and the Lombardi drawings. The plaza still runs the 0.3.0 engine.

### Fixed

- **`rete summary` reads a file whose root is longer than the first read.** On a format 0x06 to 0x08 file with a pyramid and a root over 128 KiB, `rete summary`, `rete cost` and the other readers of the pyramid by range (`rete summary-url`, federation source selection) stopped with `0x06: range not held by this reader`. The file was sound. The root has the first key of every dictionary leaf, so it is long in a file with long literals that differ late: one catalog file of map geometries has a root of 242 KiB. The rest of the root is now read.

## [0.7.3] - 2026-11-13

0.7.3 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Fixed

- **`rete convert` keeps the source's community pyramid.** A file with a pyramid, or with per-graph named graphs, was rebuilt in memory, and the pyramid was computed again with Louvain whatever the source had been built with. A file built with `--pyramid-algo types` came out with another summary (one catalog file went from 4 communities and 25 superedges to 1,065,104 and 9,635,405) and a larger file. A file of some tens of millions of statements did not fit in memory: one of 23 M was killed under `docker --memory 4g`. Every source now goes through the memory-bounded builder, and the pyramid is written as it is, the superedges under the new predicate ids. `rete summary` prints the same before and after. The 23 M file converts in 109 s and one of 51 M statements (32 M superedges) in 297 s, both under `docker --memory 4g` with the default budget. Files converted with 0.7.0 to 0.7.2 from a source with a pyramid carry the recomputed one; convert the source again to get its own.
- **`rete convert` keeps the type predicate of the source's schema.** The schema of the converted file was always computed with `rdf:type`. A source built with `--type-predicate`, or one without `rdf:type` whose typing predicate the build had found (a Wikibase export typed with its "instance of" property), lost its classes. The predicate now comes from the source: from its SCHEMA section, or for a `0x05` file from the classes of its rollup.

### Security

- **The Claude Desktop extension's `hono` and `@hono/node-server` are updated** to 4.13.18 and 2.1.8 (were 4.13.13 and 2.1.5), for seven advisories published on 2026-11-13: GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-jpvv-r467-5p4w and GHSA-qv5m-9pm6-hqp3. Both come in through `@modelcontextprotocol/sdk` (#476).

## [0.7.2] - 2026-11-12

0.7.2 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Added

- **A graph view in the Claude Desktop extension.** Claude Desktop renders MCP Apps, so `graph_view` shows a query's results, an entity's neighbourhood or a dataset's schema (`schema: true`) as an interactive graph in the conversation. It can draw dots, boxes listing each entity's properties, or a class diagram. The user can change labels, layers and layout, search, expand and aggregate nodes, switch to a table, and send a selection back to the chat. Claude changes an open view with `graph_view_update` and reads what the user selected with `graph_view_state`. The view fetches its data through tools only it can call, so the triples do not pass through the model. See `docs/agents.md` and `clients/mcpb/README.md`.
- **Files attached to the chat reach the extension.** The path Claude sees for an attachment (`/mnt/user-data/uploads/…`) is in its own sandbox, not on the user's computer. Given that path, the extension uses a file of that name in a granted folder. Otherwise `graph_view` asks the user to choose or drop the file, which goes straight to the extension. A `.rete` up to 512 MB (RDF text up to 32 MB) then works with every tool as `chat:<name>`.
- **`dataset_card` says what a graph supports**: a schema, name search, full-text search. It reads this from the file's header and card in two small reads, without opening the graph. `dataset_schema` falls back to the classes and predicates the card lists when the file has no schema section, and `find_entities` says so when a file has no name index.
- **An `about` tool** gives the extension's version and build commit, credits, how to cite rete, and links.

## [0.7.1] - 2026-11-12

0.7.1 writes and reads the same formats as 0.7.0 (writes 0x08, reads 0x05 to 0x08).

### Added

- **`rete build` reads JSON-LD and YAML-LD.** `.jsonld` and `.yamlld` files are detected by extension (also with `.gz`); `.json`, `.yaml` and `.yml` are not, and take `--format jsonld` or `--format yamlld`. Named graphs stay named graphs, and `--collapse-graphs` works as for TriG. YAML-LD is the YAML document turned into JSON and read as JSON-LD. The YAML parser is `yaml_serde` on `libyaml-rs`, which is libyaml translated from C and uses `unsafe`, and it puts no limit on alias expansion: a YAML-LD file from a source you do not trust can use a lot of memory. A build fetches no remote `@context`: a document that needs one fails with an error naming its IRI, and `--context IRI=FILE` (repeatable) or `--fetch-contexts` supplies it. The same flags are on `rete validate`. A document is read whole, so it is refused under `--memory-budget-mb`. The browser engine's `build(text, "jsonld" | "yamlld")` and the Python, R and JavaScript `build` accept the two names, with inline contexts only. See `docs/cli.md`.
- **`rete build` reads a folder.** `rete build papers/ -o papers.rete` reads every RDF file under the folder, in sorted path order, and puts each file in a named graph named after it (`urn:rete:file:2024/march` for `2024/march.ttl.gz`; `--graph-base` changes the start). Quads that name a graph keep it. `--merge-files` reads the folder as if the files had been listed, and `--graph-per-file` gives a list of files the same graphs. Hidden files and files with no RDF extension are skipped, and two files that give one graph name are an error. It works with `--memory-budget-mb`. See `docs/cli.md`.

### Changed

- **Blank nodes of different input files are different nodes.** `rete build a.nt b.nt` kept blank node labels as written, so `_:b0` in both files became one node with the statements of both. A label means something only inside its document: each input's labels are now prefixed (`_:b0` of the second file is `_:f1_b0`), in every position and inside quoted triples, for a list of files, a folder, and the memory-bounded build. A build from one input is unchanged. `--shared-blank-nodes` gives the old reading, for one document cut into several files.

### Fixed

- **The concurrent browser engine ran out of stack on nested function calls.** A query with `IF(…, IF(…, …))` nested about ten deep in a page (twenty in Node) failed with "Maximum call stack size exceeded" on the Asyncify build, the default reader of the playground and the explorers; the sequential build takes about 280. The Asyncify pass ran without optimization, which leaves every function it instruments with its spill locals unmerged, and the query parser recurses about a dozen functions for each nested call. The pass now runs at `-O1` (`scripts/build_playground_async.sh`): the two builds reach the same depth, and `rete_wasm_async.wasm` is 7.5 MB instead of 17.4 MB. The gate holds 100 nested calls on both builds (`tests/gate/checks/check_nested_calls.mjs`).

## [0.7.0] - 2026-11-12

0.7.0 writes format 0x08 and reads 0x05 to 0x08. Readers up to 0.6.1 refuse a 0x08 file by name (`unsupported .rete format 0x08; this Rete build reads 0x05..=0x07`), so convert a published file (`rete convert`) only once its readers are on 0.7.0.

### Added

- **The union default graph is streamed on a quad index, and every surface has the switch.** With the opt-in union default graph on (a pattern outside `GRAPH` matches the default graph and every named graph), a `0x07` quad index no longer builds a merged index of every graph's triples: a pattern is answered from SPOG, POSG or OSPG with the graph column dropped and the repeats of a triple (adjacent, because the graph sorts last) counted once, merged with the file's own default graph. A selective query reads the few tiles it routes to, locally or over HTTP; `COUNT`, `GROUP BY`, joins, `ORDER BY`, `LIMIT`, `DESCRIBE`, `CONSTRUCT` and the multi-threaded aggregation see the same de-duplicated triples as the merge gave. A file without graph-last orders (a container per graph, or an older quad index) still merges, and the query's warnings carry a `materialized-union` hint saying so. The switch is now `rete sparql --union-default-graph` (also `sparql-url` and `federate`), `rete serve --union-default-graph` (server-wide), Python `query(..., union_default_graph=True)`, R `rete_query(..., union_default_graph = TRUE)`, Java `query(sparql, true)`, JavaScript `query(q, { unionDefault: true })` and the MCPB `union_default_graph` option. No file-format change. See `docs/sparql.md#union-default-graph`.

### Changed

- **Format 0x08, step 1: the dictionary is in SPARQL order, so `ORDER BY` sorts on ids.** Ids are lexical ranks, and up to `0x07` the order was the bytes of the stored token: `<…Ng8130_provenance>` sorted before `<…Ng8>` (`1` is below `>`, so it does for every nanopublication), `"a b"` before `"a"`, literals before IRIs before blank nodes. A `0x08` section sorts blank nodes, then IRIs by their text (code point order), then text literals (simple, `xsd:string` and tagged: lexical form with escapes resolved, then datatype, then tag), then typed literals (the token's bytes), then quoted triples (SPEC §5.2); the dictionary unit root records how many terms of each group a section has, which also says where the literal ids are (they are the run after the IRIs, no longer a prefix). Within a section, ids of the blank, IRI, text and triple groups compare as `ORDER BY` compares the terms (`value::order_cmp` is held to it by a test over every pair of a corpus); typed literals sort by value in `ORDER BY` and by token here, so they are not exact and the engine decodes them. Chunk routing keys are separators in the new order (an IRI pair gets the shortest separator of the two texts written as an IRI, a text-literal pair the shortest separator of the lexical forms). One comparator (`term_order::TermOrder`) serves the in-RAM builder, the memory-bounded merge, the lookups (`term -> id`, ranks, chunk and leaf routing) and `verify`; the order is the generation's (byte order for `0x05`-`0x07`, SPARQL for `0x08`, and a `0x05` image carries a header flag for it, so the in-RAM image a build hands to the writer and the browser's datasets stay readable).

  The engine: an `ORDER BY` key that is a plain variable bound to a dictionary id is a `Slot` and is not decoded. Two keys of one section compare as their ids; two keys of different sections (a subject column holds shared and subject-only ids) are placed by one rank (a binary search in one chunk of the other section, for the one key that is decoded already, a bound of the top-k), so a bounded sort decodes the keys it keeps and the rows it shows. A typed literal, a computed value, a mixed column of values the dictionary cannot order, or a `0x05`-`0x07` file fall back to decoding, as before. DISTINCT, GROUP BY and the merge joins compare ids for equality and never assumed string order. The card derivation breaks ties by this order too, so a build and a re-card still derive the same card.

  The 2018 nanopub dump (378.7 M quads, 43.2 M graphs), `SELECT ?s ?p ?o WHERE { GRAPH ?g { ?s a bao:BAO_0002095 . ?s ?p ?o } } ORDER BY ?s LIMIT 25` (653,639 subjects of the class, same 25 rows), `sparql-url` over a range server at 120 ms a request and 4 MB/s, 0.6.0 on `0x07` and this build on the `0x08` conversion of the dump:

  | file | time | requests | bytes |
  |---|---|---|---|
  | `0x07`, clustered (as published) | 146.4 s | 817 | 206.3 MB |
  | `0x07`, not clustered | 191.6 s | 869 | 332.8 MB |
  | `0x08`, not clustered | 55.4 s | 134 | 151.1 MB |
  | `0x08`, clustered (`convert --cluster-subjects-by-class`) | 10.8 s | 81 | 24.0 MB |

  The 181 MB of dictionary the `0x07` runs read was every one of the 653,639 keys decoded to sort them; the `0x08` run decodes the 25 rows it shows. `ORDER BY DESC(?s) LIMIT 25 OFFSET 100` on the same rows: 146.7 s, 817 requests, 206.3 MB (clustered `0x07`) to 11.1 s, 83, 24.2 MB (clustered `0x08`); not clustered, 190.3 s, 869, 332.8 MB to 56.2 s, 136, 151.4 MB. A full result, `SELECT DISTINCT ?s … ORDER BY ?s` (653,639 rows, which must be decoded to be shown): 139.1 s, 744 requests, 184.0 MB (not clustered `0x07`) to 54.5 s, 12 requests, 183.9 MB (not clustered) and 51.0 s, 12 requests, 184.0 MB (clustered `0x08`): the dictionary is read once, in a batch, after the sort. Every pair returns the same rows. On the OpenCitations sample (local, through the CLI) the 141,468 titles `ORDER BY ?o ?s` take 0.7 s where `0x06` took 1.2 s, and the 16 starter queries of its card and 13 more (ORDER BY ASC and DESC, LIMIT, full results, groups, named graphs) return the same rows in the same order from the `0x06` file and its `0x08` conversion.

  Size: the dictionary of the nanopub dump goes from 995,549,459 to 994,962,742 B (−0.06%; its directory leaves +18 KB, the dictionary root +0.8 KB), and the OpenCitations sample's from 26.16 to 26.03 MB (−0.5%). The permutations come out a little smaller on OpenCitations because ids that sort together are adjacent (index 56.69 to 54.05 MB, −4.6%; the file 157.89 MB as `0x07` to 154.87 MB, −1.9%), and a little larger on the nanopub dump (the four quad orders 1,511.9 to 1,519.6 MB, +0.5%; the file 2,514,968,632 to 2,522,156,005 B, +0.29%, both not clustered).

- **`rete convert` to 0x08 is a re-encode, not a copy.** Every term gets a new id, so the payload cannot be copied: the statements of a `0x05`, `0x06` or `0x07` input are walked through the source and written by the memory-bounded builder (`rete merge` of one file): the dictionary sorted and merged, every permutation and quad order sorted and tiled again, the label index, the text index (with its scope), the SCHEMA section and, with `--cluster-subjects-by-class`, the class clusters rebuilt for the new ids; the card (with its annex) and the build record are kept. It runs inside `--memory-budget-mb` (default 2048) and spills into `--tmp-dir`; a source with a community pyramid or per-graph named graphs is re-encoded in memory. The output is the file `rete build` writes for the same data (same content hash from a `0x05`, `0x06` or `0x07` source, byte for byte but the record), converting twice gives the same bytes whatever the budget, and a `0x08` input is written again under the current leaf policy (payload copied). `rete verify` checks the new order (every section strictly increasing, the root's group counts, every routing key) and `rete info` lists the order and the groups. The OpenCitations sample (202.5 MB, `0x06`, 18.9 M quads): 110 s, 2.0 GB peak at a budget of 2,500 MiB, to 154.9 MB. The nanopub dump (2,482 MB, `0x07`, clustered; 378.7 M quads, 43.2 M graphs, 105.1 M terms) under `docker --memory 4g` and `--memory-budget-mb 2800`: 1,708 s, 2.80 GB peak, to 2,522 MB (not clustered: `convert` writes subject order unless `--cluster-subjects-by-class` is given), `rete verify` of the result 24 s. With `--cluster-subjects-by-class`, 1,697 s, 2.80 GB peak, 2,486.7 MB (+0.18% on the clustered input): run with `RETE_QUAD_RUN_ROWS=50000000` (sort runs of 50 M rows instead of 100 M); a first attempt at the default was killed from outside (exit 137, not an out-of-memory kill) and was not repeated at the default size.

- **Format 0x08, step 2: derived IRI families, found by the builder.** Some IRIs are a function of terms already in the file: in the OpenCitations Index every citation `…/ci/<citing>-<cited>` is its `hasCitingEntity` and `hasCitedEntity` OMIDs, and those names are 99.7% of the Index's dictionary (11.2 GB of 111 GB). A family is a template, `https://w3id.org/oc/index/ci/{PREDICATE|PREFIX}-{PREDICATE|PREFIX}`, and one input per hole: the text of a hole is what follows PREFIX in the object of the subject's PREDICATE triple. **Nobody writes one.** `rete build`, `rete merge` and `rete convert` find them in the data, with no flag and nothing specific to a dataset: the writer samples 64 windows of subject-only ids, finds in each subject the single-valued IRI objects whose text occurs in the subject's own IRI, takes the shape most windows share, then rebuilds every term of the section from the index, compares it byte for byte, and drops the body of every chunk whose terms all match (a chunk with an exception stays stored). It takes a family only when the bytes it removes are at least 5% of the file (and 256 KiB): a lookup of one name costs two more requests and `rete export` about twice the time, so a small saving is not worth it. `--no-derive-iris` turns it off; `rete info` and the build record (`derive_iris`) say what was found, what each family removed, and why a candidate was left. Ids, ranks, group counts and routing keys are untouched, so `ORDER BY` on ids is as exact as before; the reader rebuilds a term from the index and the object dictionary when it needs it (sync, ranged, wasm, the batched row prefetch, `rete export`), and looks a string up by splitting it, finding its OMIDs and reading their rows. `rete verify` rebuilds the dropped chunks. The file says so in header flag bit5 and root unit 7, and a reader that does not know the flag refuses the file by name. `Rete::query_ranged` (the one-request single-pattern path, which holds no index) refuses such a file by name. Not looked at: literal objects (their lexical form is not their text in the file), subjects that are also objects (the shared section), and files with neither PSO nor an unclustered SPO. Found with no flag on a 1/3 sample of the OpenCitations Index (123.9 M statements; the same family, 5,106 of 5,106 subject-only chunks), the file goes from 1,125,962,059 to 1,005,880,538 B (−10.7%; the step-2 template build of the first sample cut: 1,146,794,531 to 1,026,170,687 B, −10.5%) and the rows of every query are the same bytes; on the 2018 nanopub dump the sample finds no family, the file is the same data (same content hash), and the detection costs 0.02 s. On the first cut (20.4 M citations, 126.4 M statements) the dictionary went from 135.9 to 15.3 MB. Cold through `sparql-url`, 120 ms and 4 MB/s: the works citing one work (1,107 rows, name and citing work) 10.5 s, 174 requests, 37.1 MB to 5.8 s, 167 requests, 18.2 MB; one citation by name 6 to 8 requests (1.18 to 1.31 MB); 300 scattered citation names 49.2 s, 377 requests, 75.1 MB to 55.6 s, 344 requests, 62.4 MB. See SPEC §5.3.

- **Result handles on a 0x08 file** (`eval_select_rows`, `SelectRows::page`, `query_rows`, `queryRows`): an `ORDER BY` on a plain variable of an order-exact group sorts on ids and decodes no key, so the handle of a sorted result costs no term, and a page decodes only its rows, derived IRIs (step 2) through the same batched path as every other term. Tests: `crates/rete-core/tests/select_rows_order_0x08.rs`, and `derived_iris_0x08.rs` (a page is the same slice of the full result, on a file with a derived family too).

- **`REGEX` and `REPLACE` skip the regex engine for a few simple patterns.** With no flags, `^lit`, `lit$`, `[^SET]*$` and `^.*[SET]` (and a literal in `REPLACE`) run as plain string searches, native and wasm, with the engine's exact results (checked by a differential property test under both engines). Anything else, a flag, or a replacement containing `$` or `\` uses the engine as before.
- **The site front page is the landing page; the docs moved to `/docs/`.** `https://caviri.github.io/rete/` now opens the landing page with a live query, and the docs overview is at `/docs/` (`/docs/sparql.html`, and so on). Every old URL still works: old `.html` paths forward to the new place and keep the query string and `#anchor`, and old data, wasm and image paths are still served.
- **Grouped queries run on several threads.** A `GROUP BY` or bare aggregate whose driving scan can be cut into slices is evaluated on several threads (native builds with the `parallel` feature: the CLI, the Python and R clients, the desktop app), and the rows and their order are the single thread's. The scan is a basic graph pattern of one or several triple patterns, or a block under `GRAPH ?g`; above it `FILTER`, `BIND`, `UNION`, joins and `OPTIONAL`s. What the slices share is built once and read by all of them (a hash join's table, a pattern's prefix): solution rows are now `Send + Sync`. Aggregates are merged from per-slice partials; `COUNT(DISTINCT …)`, `GROUP_CONCAT(DISTINCT …)` and a slice with more than 100,000 groups send their rows to one fold instead. A file read over HTTP is cut into fewer, larger slices that each read their tiles in one batch; a per-row lookup join is not sliced there. `RangeReader::is_local` (new) says which a reader is. `RETE_QUERY_THREADS` (default: the cores, at most 16; `1` turns it off) or `rete_core::query::set_query_threads`. The file format is unchanged. Also sliced: two large patterns merge-joined on their subject (by subject range), `MINUS` (its right side indexed once), `EXISTS` in a `FILTER` (its solutions evaluated once), and a sub-select that only projects. See `docs/sparql.md#threads` for what is covered and the measurements (nanopubs, DBLP, a simulated link).

### Fixed

- **`rete merge` (and `convert`) walk a quad-index file's named graphs in one pass.** The walk listed every graph name first (`graph_names()` keeps a string per graph for the life of the open) and then opened each graph: over the 43.2 M graphs of the nanopub dump that is 4 GB of names, and a 4 GB container was killed 31 s into the read (peak 4.2 GB). A new `Rete::dump_named_quads` yields the named-graph quads in graph order from the graph-leading tiles, in batches, holding no list of the graphs; the output is the same bytes.

- **The browser engine ran out of memory after two heavy queries.** A remote file was opened with no cap on its caches of decoded dictionary chunks and index tiles, and a wasm heap never shrinks: on the 2018 nanopub dump the evidence query left 2,341 MiB behind, the licence query added its own 1,868 MiB, and the engine trapped (`unreachable`) at 4 GiB. A remote file is now opened with a memory budget of 1024 MiB, the one the native clients have (`set_memory_budget_mb(n)` before opening changes it, `0` removes it; `memory_budget_mb()` reads it). Natively the same query peaks at 276 MB under that budget against 2,650 MB without, in the same time. In the browser, on the 2018 nanopub dump (a local clustered `0x07` file, sync engine), the `sources` question took 119.6 s and 1898 MiB before and takes 31.2 s and 941 MiB now; evidence then licences, which trapped at 4 GiB, answers in 51.2 s then 37.2 s with the heap near 1 GiB. The Asyncify engine is 1.3 to 1.6 times slower than the sync one.
- **Per-row string work in aggregates.** Seven nanopub explorer queries took 53 to 372 s on a local file and now take 12 to 31 s on one thread and 1.5 to 4.3 s on sixteen, with the same rows (table in `docs/sparql.md#threads`). What was wrong, each on its own: the result of a `BIND` was canonicalized against the dictionary on every row (several term lookups, and chunk reads on a ranged file), now once per distinct value; `REPLACE` compiled its regex on every row; the `regex` crate ran without its DFA and literal optimizations (now the `regex-perf` feature, on by default for native builds; a wasm build is unchanged); a `FILTER` written before the `BIND`s of its group ran after them even when it read none of their variables; a file with more than 2,097,152 graphs kept only one read-ahead window of its graph directory, so a join that looks up each row's graph re-read and re-decoded a directory block for nearly every row; finding a graph in a quad tile walked the tile's segment headers instead of searching an index of them; and every decoded term took the dictionary cache's lock. That cache (decoded dictionary chunks and index tiles) is now split into 64 independently locked parts and a lookup writes nothing that every thread shares; before, a query decoding scattered terms was slower on sixteen threads than on eight.
- **A block under `GRAPH ?g` that is not a plain basic graph pattern was evaluated in every graph.** `GRAPH ?a { ?i a :C ; :at ?t OPTIONAL { ?i :lat ?l } }` walked all 43.2 M graphs of the nanopub dump for its 80 k matches (349 s, 366 MB read). The graphs are now found from the pattern every solution of the block has to match (the left of its `OPTIONAL`s and `MINUS`, under its `FILTER`s and `BIND`s): 0.8 s and 15 MB on one thread.

## [0.6.1] - 2026-11-11

A patch release: a graph variable bound by id no longer decodes graph names, and a result handle decodes only the page asked for. The file format is unchanged (0x07, reads 0x05 to 0x07).

### Added

- **A result handle: decode only the page shown.** `query` returns every row of a SELECT as JSON, so it decodes every term of every row; a page of 25 rows of a big result still costs the whole result's dictionary chunks (ids are lexical ranks, so a result's terms are scattered: the 653,639 subjects of one nanopub class touch 11,651 of 24,121 shared chunks, 181 MB fetched for a first page that needs 0.04 MB). `rete_core::eval_select_rows(rete, query, opts)` runs a SELECT to an id-level `SelectRows` (exact `len()`, `vars()`, `warnings()`), and `SelectRows::page(rete, offset, limit)` decodes one window, as one batch of dictionary chunk reads. What the query itself needs is decoded as before (an `ORDER BY` sorts on decoded keys, a FILTER reads its inputs); every other column waits for the page. `DISTINCT` and `GROUP BY` already work on ids. The same in the browser engine: `Graph.query_rows(query, reason, union_default)` and `RemoteGraph.query_rows(…)` return a `QueryRows` (`.vars()`, `.len()`, `.page(offset, limit)`, the JSON envelope of `query` plus `offset`, `total` and `warnings`), with the Asyncify exports `reteQueryRowsRemote` and `reteRowsPageRemote`; and in the npm client `graph.queryRows(q)` returning a `ResultRows` (`vars`, `length`, `page(offset, limit)`, `all()`, `free()`). The existing all-rows calls are unchanged. The docs playground's remote Table run uses it: the table never showed more than its first 500 rows, so it now decodes those 500 and counts the rest ("Showing first 500 of N rows"); the other views keep the whole result. See `docs/javascript.md` and `docs/browser.md`.

### Fixed

- **A graph variable joined twice decoded every graph name.** `GRAPH ?g { ?x <p> ?e } OPTIONAL { GRAPH ?g { ?e <q> ?l } }` looked the right-hand graph up by name for each left row: it decoded the graph IRI to text (a 64 KiB chunk fault for a scattered one), then looked the text up again in the dictionary. The row already held the graph's dictionary id, and the quad directory is keyed by it. The join, and the `GRAPH ?g` walk that binds each graph, now go by id, and no name is decoded unless the query has `FROM NAMED` or the file has a graph per container. The nanopub explorer's `evidence` query (18 rows) decoded 10.1 M terms and read 799 MB; see the PR for the numbers. `rete_core::terms_decoded()` counts the terms decoded from the dictionary sections, for tests and diagnostics (`crates/rete-core/tests/decode_count.rs`).

## [0.6.0] - 2026-11-10

The writer now produces format 0x07. This release reads 0x05, 0x06 and 0x07; readers up to 0.5.7 refuse a 0x07 file by name, so a published file should be converted (`rete convert`) only once its readers are on 0.6.0.

### Changed

- **Format 0x07, step 1: the label root leaves the root, and a card annex.** Every writer writes `0x07`; the reader reads `0x05`, `0x06` and `0x07`, and an older reader refuses `0x07` by name. The label index's root node (47 KB of OpenAIRE's 48 KB root, 37 KB of Meta's 41 KB, incompressible) is now a front section of its own (kind 7) read only when a label search runs; the root keeps the 32-byte preamble and the section table entry is its pointer. A card field over the 8 KiB hot cap (`extra`, `description`) moves whole into a cold annex (kind 22, the last section, inside the content hash); the hot card carries an `annex` marker, and `rete card --full`, `rete card-url --full` and `read_card_full_ranged` bring the fields back. The CLI accepts up to 1 MiB for each of the two fields and the writer decides what is hot. A re-card that changes the annex is a copy. `rete convert` writes `0x07` from `0x05` or `0x06`, copying the payload. See SPEC §4.10.

- **Format 0x07, step 2: the quad orders SPOG, POSG and OSPG, order-major.** A quad index now stores four orders, whatever `--permutations` says: GSPO as before, and the graph-last SPOG, POSG and OSPG (SPEC §6.5). The root's quad unit declares the set (order numbers `0, 6, 7, 8`), so it is no longer tied to the permutation mask; the graph-leading `G+POS`, `G+OSP`, `G+SOP`, `G+PSO` and `G+OPS` are not written, and the reader still reads them in a `0x06` file. A graph-last tile is the §6.1 grouped-delta rows with one more varint a row for the graph, `zigzag((g − s) − (g' − s'))` against the previous row of the tile (one byte for 85 to 93% of the rows of the nanopub dump); the tiles are cut like the others and listed in leaves with their first and last `(a, b)` key and a `(c, g)` synopsis. The layout is order-major always (a graph-last order has no graph neighbourhood to cluster, and a hot term's tiles read as one range), a leaf entry has no offset code, and the graph directory's blocks hold 8,192 graphs instead of 1,024, which takes the nanopub root from 104,221 B to 33,175 B. A graph-unbound pattern with a bound term is a seek: `GRAPH ?g { <s> ?p ?o }` reads SPOG, `{ ?s <p> ?o }` POSG, `{ ?s ?p <o> }` OSPG, and two bound terms the longest matching prefix; rows come in `(a, b, c, g)` order and a multi-pattern `GRAPH ?g` visits the graphs found in graph order. A `GRAPH <g>` view reads its GSPO tiles and builds its POS and OSP from the graph's own rows; a graph over 2^20 quads (`RETE_QUAD_SYNTH_MAX`) reads them from POSG and OSPG instead. Every writer derives the three orders from GSPO, so `rete convert` makes them from a `0x05` or `0x06` file, one sort per order: up to 100 M quads are sorted in RAM, past that sorted runs of that size are spilled and merged straight into the tiler (`--tmp-dir`, default beside the output; `RETE_QUAD_RUN_ROWS`), and the bytes do not depend on either. The memory-bounded build writes GSPO only into its spill and derives the rest at the end, and takes any permutation set. `rete info` lists the orders; `rete verify` decodes every tile of every order and checks keys, synopses and that the four hold the same quads.

  The 2018 nanopub dump (378.7 M quads, 43.2 M graphs), `0x06` to `0x07` under `--memory 4g`: 3,882 to 2,515 MB (−35.2%; GSPO 359.2, SPOG 407.4, POSG 333.0, OSPG 412.3 MB) in 68 s, 1.8 GB peak, 1.6 GB of spill. Cold, over a range server at 120 ms a request, no block cache, same rows each time:

  | query | `0x06` | `0x07` |
  |---|---|---|
  | `GRAPH ?g { <s> ?p ?o } LIMIT 1` | 311 s, 28,186 requests, 332 MB | 2.1 s, 18 requests, 0.29 MB |
  | `GRAPH ?g { <s> ?p ?o }` | 363 s, 32,284 requests, 475 MB | 4.3 s, 32 requests, 0.50 MB |
  | `GRAPH ?g { ?s ?p <o> }` | 382 s, 30,382 requests, 780 MB | 1.8 s, 16 requests, 0.24 MB |
  | G48 Q1, `COUNT(*)` of `GRAPH ?h { ?np a np:Nanopublication }` | 207 s, 15,901 requests, 531 MB | 3.6 s, 25 requests, 1.3 MB |
  | `GRAPH <g> { ?s ?p ?o }` | 1.2 s, 32 requests, 0.72 MB | 1.2 s, 30 requests, 0.61 MB |

  On the OpenCitations sample (12.9 M named quads in 1.49 M graphs, 202.5 to 157.9 MB, 3.6 s, 0.43 GB): a bound subject across graphs 15.3 s, 1,103 requests, 16.3 MB to 1.6 s, 16 requests, 0.25 MB; a bound object 14.4 s, 1,082 requests, 27.3 MB to 1.3 s, 11 requests, 0.19 MB; `GRAPH <g> { ?s <p> ?o }` on the biggest graph (4,587 quads) is unchanged, 12 requests, 0.17 MB. `rete convert` takes `--tmp-dir`; `--quad-clustering` applies to a `0x06` output only.

- **Format 0x07, step 3: class clustering of the subject-leading permutations, opt-in (G50b).** `rete build --cluster-subjects-by-class` and `rete convert --cluster-subjects-by-class` write the default graph's SPO (and SOP, when stored) in `(class run, subject, predicate, object)` order instead of subject order (header flag bit4, a cluster unit root, SPEC §6.6). Ids are not renumbered. The 32 classes with the most subjects (at least 1,000 each) get a contiguous run of tiles, a subject of several classes goes to its rarest listed class, everything else to run 0; no tile or leaf spans two runs. A type-scoped probe join (`?r a <C> . ?r <p> ?x`, with the bounded windows and batched reads) reads the class's run; a lookup of one subject looks in every run (one batch of leaves, one of tiles) and remembers the answer; the run of the last subject is tried alone first. One implementation for every writer (in-RAM, memory-bounded, `convert`): it reads the `rdf:type` rows of POS into one byte per subject id, partitions the SPO rows stably by cluster, tiles each run and appends the tiles as extra address space; `convert` without the flag merges the runs back and writes the bytes of the file that was never clustered. Without the flag the files are byte-identical to before. `rete info` lists the runs, `rete verify` checks every row against its subject's class, and unbound SPO scans no longer come in subject order (no merge join is offered over a clustered permutation). Synthetic OpenAIRE-shaped file (30 M triples, 1,800 Software records scattered): `?r a <Software> . ?r <subject> ?t` over 120 ms and 4 MB/s 16.3 s, 59.0 MB to 1.13 s, 1.77 MB; a bound subject 0.7 s, 5 to 7 requests to 0.9 to 1.0 s, 12 to 14 requests (the cost); file +1.5%, build 69 to 72 s at 2.1 GB. OpenCitations sample: a rare class 2.6 s, 5.3 MB to 1.7 s, 2.0 MB, a common one slightly worse. The nanopub dump has no default-graph triples: the flag changes nothing there, and its SPOG would gain (a 653 k-subject class join: 213 s, 325 MB today); step 4 clusters the quad index.

- **Format 0x07, step 4: class clustering of SPOG, and the subject-probe route.** `--cluster-subjects-by-class` also writes the quad index's SPOG in `(class run, subject, predicate, object, graph)` order, over its own classes (the `rdf:type` rows of any graph, the 10 with the most subjects, at least 1,000 each; a subject goes to its rarest listed class), declared in the cluster root as order 6 with its leaves cut at the runs (SPEC §6.6). Same writer as step 3 for the in-RAM build, the memory-bounded build and `convert`, which also undoes it; without the flag the files are byte-identical. A bound subject (`GRAPH ?g { <s> ?p ?o }`) reads the covering leaf of each run whose subject range holds it, then the candidate tiles, the last-hit run first. `GRAPH ?g { ?s a <C> . ?s ?p ?o … }` (a star on one subject, a constant class) now has a second route next to the graph-by-graph walk: the subjects of `C` from POSG, probed in SPOG in windows of 256 growing to 65,536 (one batch of leaves and one of tiles each, the class's run first, the dictionary terms of the result fetched a window at a time), chosen unless the directory estimate says it reads half as much again as the walk, and not under a small `LIMIT`; the same rows, `RETE_CLASS_ROUTE=probe|walk` forces one. `rete verify` checks SPOG's runs and `rete info` lists them. On the 2018 nanopub dump (378.7 M quads in 43.2 M graphs) over 120 ms and 4 MB/s: convert 74.9 s to 80.0 s, 1.8 GB peak, the file 2,514,968,632 to 2,482,116,370 B (SPOG -8.1%); 653,639 subjects of one class with all their rows 213.7 s, 1,008 requests, 325 MB by the walk, 102.8 s, 138 requests unclustered with the probe, 59.1 s, 86 requests, 206 MB clustered (182 MB of it the dictionary); another class (1.0 M rows) 326 s, 2,001 requests to 58 s; 8.8 M subjects counted 269 s to 6.6 s, 24 requests, 7.1 MB; a bound subject 1.8 s, 15 requests either way. 4 and 32 classes were measured too (SPEC §6.6): 10 keeps the lookup at its unclustered cost. The OpenCitations sample has one class in its named graphs (no gain from clustering; the probe still takes a count from 37 s to 10 s). The candidate tiles of a subject probe in the quad index are read as exact ranges (`read_many_scattered`, as in the default graph's probe join, 0.5.7).

### Fixed

- **Concurrent builds in one process no longer share a spill directory.** The directory the `0x07` quad orders (and class clustering) spill their sort runs into was a process-wide setting, so a memory-bounded build deleting its private directory could make another writer in the process (a thread, two jobs of a server, Python threads) fail with a missing spill file, and a finished build reset the `--tmp-dir` of the CLI. It is now a field of the write options (`WriteOpts::spill_dir`; the system temporary directory when unset), passed down by each writer, and spill file names carry a per-process sequence number. The bytes written do not change.

## [0.5.7] - 2026-11-10

### Fixed

- **`card-url` stops at the end of the card.** On OpenAIRE and OC Meta the card ends inside the first 64 KiB (61.6 KB and 50.6 KB), but 0.5.6 read on to the end of the front (the card region holds as much slack again as card and record: 95 KB and 81 KB), a second request. `card-url` now reads to the end of the card, and of the build record when the format prints it (every format but `--format croissant`), no further. A new request-count test serves a file whose card ends before its front does: one request of 128 KiB, and a follow-up that ends at the record. No format change.

### Changed

- **A probe join reads its scattered tiles as exact ranges** (G50, no format change). On the one-file OpenAIRE, the Software probe join fetched 1.77 GB for 24,452 tiles that store 463 MB: each tile was rounded out to its 128 KiB cache block and neighbours were merged across gaps. The tiles of a probe window are scattered by construction, so they now go through a new `RangeReader::read_many_scattered` (default: `read_many`): the block cache serves what it holds and asks the inner reader for the rest as it is, without rounding and without caching blocks around it; the HTTP reader merges two tiles only when at most 32 KiB apart (`RETE_HTTP_SPARSE_GAP_KB`) and keeps up to twice `RETE_HTTP_CONCURRENCY` (at most 64) of these small requests in flight. Bulk scans keep the block cache and the old coalescing. Measured on local synthetic files (32.6 M triples, 164 MB, `?r a :Software . ?r :subject ?t`, 7,884 and 31,509 rows, identical to before) behind a range server with a fixed delay and one shared throttled link, release CLI, wire requests and bytes from the server's log, median of two runs. Software types in one group in twelve (scattered): at 120 ms and 4 MB/s 110 requests, 46.0 MB, 12.7 s become 296 requests, 7.6 MB, 3.1 s; at 30 ms and 50 MB/s 1.51 s becomes 1.03 s. One group in three (dense): at 120 ms and 4 MB/s 8 requests, 59.5 MB, 16.5 s become 259 requests, 48.2 MB, 13.5 s; at 30 ms and 50 MB/s 2.2 s becomes 1.7 s. The 32 KiB gap is the one that does not lose on either link: 8 or 16 KiB is faster on the slow link (8.6 s on the dense file) but slower than before on the fast one (3.3 s against 2.2 s), and 128 KiB merges the dense file back to 13 requests of 59 MB. No query reads more than before.

- **The open reads the first 128 KiB, not 64 KiB** (no format change). Every reader takes its first read, which is also the length probe, at 128 KiB (`v06::FIRST_READ`, and the HTTP reader's `OPEN_READ` follows it): the CLI, Python, R, Java, Node, MCPB and the browser engines all go through the one constant. A front of 64 to 128 KiB (a big card, or a root with leaf lists) is now one request instead of two. Measured against 0.5.6 on the three published files and the OC sample (120 ms per request, 4 MB/s): `card-url` goes from 2 requests to 1 on OpenAIRE, OC Meta and nanopubs (0.37 to 0.21 s on OpenAIRE), and a cold bound-subject lookup from 8 rounds to 7 on nanopubs and from 5 to 4 on the OC sample. It costs 64 KiB more per open, about 16 ms at 4 MB/s. The writer's 40 KiB root budget is unchanged. SPEC §4.6, docs/hosting.md and the CLI docs say 128 KiB.

- **The decode-ahead of a variable-predicate scan is capped across the scan** (G52, #415 review). `canon_ahead` prefetched the projected terms of min(LIMIT+OFFSET, 64) triples in every run of 64 scanned triples that met a new predicate, so the cap restarted at each run, and a scan whose rows a FILTER or a join dropped fetched dictionary chunks for rows that were never decoded. The rows already prefetched are now counted across the whole scan, and the decode-ahead is set only when the query is one triple pattern (inside at most `GRAPH <iri>`), where every scanned row reaches the projection. On a lazily opened `0x06` file of 60,000 triples and 6,000 predicates, `SELECT ?s ?o WHERE { ?s ?p ?o FILTER(STRSTARTS(STR(?p), ".../p/00")) }` (1,000 rows survive) went from 23 read calls and 1.59 MB of a 1.98 MB file to 4 read calls and 121 KB; rows are identical, and a bare `LIMIT 100` scan still reads 122 KB in 3 calls. No format change.

## [0.5.6] - 2026-11-09

### Fixed

- **`rete estimate` measures the file instead of guessing it** (G38). On the 9.9 M-triple graph of the build tutorial, with `--memory-budget-mb 512`, it said 47.5 to 71.3 MB, 20 to 34 s and a 2.1 GB spill; the build wrote 105.9 MB in 50 s and spilled 114 MiB. Three errors. The size came from three constants fitted to scholarly graphs and had no term for the label index, the text index or the card. The spill was taken from the raw size of the input, 18 times too high here and 2.2 times too high on a 30 M-statement graph of long text. The time had no term for the card's starter queries (6 to 15 s, the larger part of a build of a million statements). Now the estimate keeps a sample of 1,000,000 statements (windows of consecutive statements drawn from the whole input, so a dump that opens with a block of one kind does not skew it), builds it in memory with the writer `rete build` uses, and measures every section: the index, label index, text index and directories are scaled by the statement count, the dictionary by the bytes of its distinct terms (counted from a hash-chosen sample of them over the whole input). An input no bigger than the sample is built whole, so its size is exact. The spill, the time and the number of chunks come from the measured sections and from the parse and the sample's build timed on the machine, with constants fitted to builds and named in the source. New flags `--label-index`, `--text-index`, `--card`, `--no-card-costs`, `--sample-statements` and `--json`. A bounded build (`--memory-budget-mb`) projects no pyramid. The sample adds 2 to 5 s and about 0.4 GB of memory to the estimate; it still writes nothing to disk. Against real builds of two shapes at 0.8, 7.8 and 29.9 M statements (scholarly, with long text) and 1.0, 9.9 and 29.8 M (the tutorial's solar graph), at budgets of 512 and 1500 MiB, every real size, spill and time fell inside the projected range:

  | graph | size MB, before / after / real | time s, before / after / real | spill MB, before / after / real |
  |---|---|---|---|
  | solar 0.99 M | 5.1-7.7 / 10.3-10.9 / 10.6 | 2-4 / 10-22 / 17.7 | 212 / 9.9-16.5 / 11.2 |
  | solar 9.91 M | 47.5-71.3 / 92.9-126.7 / 105.9 | 21-35 / 39-77 / 50.3 | 2,100 / 99-165 / 119.6 |
  | solar 29.8 M | 140.8-211.2 / 278.3-379.5 / 322.8 | 58-97 / 107-202 / 127.3 | 6,400 / 297-494 / 381.6 |
  | papers 0.78 M | 7.8-11.6 / 41.9-44.5 / 43.2 | 2-4 / 11-25 / 17.8 | 189 / 65-108 / 99.0 |
  | papers 7.80 M | 54.5-81.7 / 361.2-492.6 / 449.2 | 20-34 / 66-126 / 98.0 | 1,900 / 617-1,028 / 880.9 |
  | papers 29.9 M | 119.8-179.7 / 1,371.5-1,870.2 / 1,761.9 | 73-122 / 239-448 / 345.5 | 7,300 / 2,382-3,971 / 3,379.2 |

  Not a format change. The weakest term is the dictionary of a graph of long text at 30 M statements (17% under). Peak memory is projected as 0.2 to 1.15 of the budget plus 128 MiB; the 30 M scholarly build went 27% past a budget of 512.

### Changed

- **Python `Builder.card(base_iri=...)` sets the curated field, and an unknown keyword is an error** (G40). `base_iri` was written into the card's `extra` bag while the card reference calls it a curated field. It now overrides `signals.base_iri` as in `--card-file` (it needs `derive_card()`, and `run()` says so without it). A keyword that is not a curated field raises `TypeError` and names the fields; custom fields go in `extra={...}`.

- **The Python build record has the CLI's `run` block and names its inputs** (G41). `run` holds `wall_ms`, the phases, `peak_rss_bytes`, `memory_limit_bytes` and `cpus`, and is left out under `RETE_BUILD_RECORD=reproducible`. `add_file` records the file name instead of `string`, and `add(text, name=...)` names in-memory text.

- **`rete card-url` reads the front of a file in one first read and at most one sized follow-up** (G41). It no longer fetches a small remote file whole, and it reports the requests that went over the wire, not the reads of memory it already held. The test counts the requests at a local range server.

- **`rete info` prints a summary, not a Rust `Debug` dump** (G41). Format, size, content hash, flags, counts, codecs, pyramid levels and the sections, one line each. `--raw` prints the header's fields as `Debug` output.

- **A file with small directory leaves takes no more dependent round trips than one with a single leaf per directory** (leaf-batch reader). The small leaves of A1 cut the bytes of a cold `GRAPH <g>` lookup from 2.56 MB to 0.66 MB but made each distinct dictionary or directory leaf a read of its own, so the nanopub dump needed 11 to 29 sequential reads where one leaf per directory needed 9 to 20. The reader now batches them: a variable predicate in a probe (`GRAPH ?a { ?s ?p ?o }` after a bound join) is canonicalized a run at a time as a scan's is, where each new predicate was a leaf read and a chunk read of its own; the terms a plain `SELECT` will decode go out with those lookups, one batch of leaves and one of chunks; and a graph's directory block is read in the same round trip as the first order's tile-directory leaf that holds it (the leaf is routed by the graph id, not by the block). Cold, no block cache, 120 ms per request, 16 KiB leaves: `GRAPH <g> { ?s ?p ?o }` 11 to 8 round trips, a bound subject in a graph 9 to 8, the G48 join 29 to 10, bytes within 10% of before; the one-leaf file gets the same fixes (join 20 to 10) and never more reads. No format change, same rows.

- **The CLI docs and help text describe format `0x06`** (G39). `docs/cli.md` said the label and schema sections sit outside the content hash, which is true only of `0x05` (in `0x06` they are inside it, SPEC §4.8). `rete recard --help` described a 1 KiB header and an appended card, and `rete search --help` said the labels come from the pyramid-meta. `docs/img/file-layout.svg` now draws the 128-byte `0x06` header, the root, the card region and the payload (the `0x05` drawing stays in SPEC §4.9 as `file-layout-0x05.svg`). The big-builds page names `--memory-budget-mb`. The hosting page checks range support with a ranged `GET` instead of `HEAD`, which `scripts/range_server.py` answers with 200.

- **The `0x06` writer keeps directory leaves small** (A1). A directory leaf is what a cold lookup transfers, but the writer doubled the leaf size of the largest directory while the stored root exceeded 40 KiB, with no ceiling. On a big file the root never gets there (the 3.88 GB nanopub dump has a 73,890 B root, mostly the graph directory's block index), so every directory ended as one leaf: 0.73 to 0.99 MB per quad order and a 1.27 MB dictionary directory, read on the first lookup. Leaves now start at 16 KiB and grow (to at most 64 KiB) only to bring the root under 40 KiB, and only if one leaf per directory would get it there; the leaf lists may add at most 256 KiB to the root, past which leaves grow again. No format change: readers need no change and a file written either way reads the same. **A file benefits only once it is rebuilt or converted**: `rete convert old.rete -o new.rete` now accepts a `0x06` input and rewrites its directories under the new policy, copying the payload (3.88 GB in 2.4 s, about 100 MB of memory). On the nanopub dump, `GRAPH <g> { ?s ?p ?o }` cold without the block cache goes from 2.56 MB to 0.66 MB, at 11 dependent round trips instead of 9 (the G48 bound join: 2.55 MB to 0.66 MB, 20 to 29 round trips, because each distinct dictionary or tile-directory leaf is now a read of its own); the root grows from 73.9 KB to 104.2 KB (+30 KB). A file whose root is already under 40 KiB (the 202 MB OpenCitations sample) comes out byte for byte the same. `rete info` lists the leaves per directory.

## [0.5.5] - 2026-11-09

### Fixed

- **The first touch of one named graph reads one tile directory, not six** (G4). A view of a graph in a quad-index file read every order's tile directory, one after the other, before it touched a tile: on the 3.88 GB nanopub dump (43.2 M graphs, six orders) `GRAPH <g> { ?s ?p ?o }` for one nanopub's assertion made 28 requests, 7.05 MB and 14 dependent round trips without the block cache, 5.22 MB of it directories read six times in a row. An order's directory is built when the query first routes to it, so the same query now makes 23 requests, 2.56 MB and 9 dependent round trips (0.73 MB of directory). Live, same file: 28 requests/7.05 MB to 23/2.56 MB. The G48 bound join (`GRAPH <head> { <np> np:hasAssertion ?a } GRAPH ?a { ?s ?p ?o }`) goes from 7.04 MB to 2.55 MB. No format change, same rows. A directory split into several leaves is read by leaf: the reader takes only the leaves whose graph range (the root lists it) holds the graph, one leaf per order for a graph inside one. The nanopub file has one leaf per order (0.73 to 0.99 MB each, because the writer grows leaves until the root fits 40 KiB, which a 74 KB root never does), so it gains from the first change only until it is rebuilt. Also fixes a typo in `reader.rs`.

- **A cold bound-subject lookup over a remote file makes fewer dependent round trips** (G1). `SELECT ?p ?o WHERE { <https://w3id.org/oc/meta/br/0633052> ?p ?o }` over the 62 GB OpenCitations Meta file went from 25 dependent round trips and 34 requests (2.31 MB) to 9 and 31 (1.79 MB), without the block cache; with it, from 20 round trips (5.57 MB) to 9 (4.92 MB). On the 0x06 development sample at 120 ms a request, the same query went from 15 to 9 (no cache) and from 9 to 6 (cache). No format change; every reader that shares `rete-core` gets it. Four changes in the reader and the planner: (1) a lone triple pattern is not estimated, which read the tile-directory leaves of every permutation that leads with a bound id, one after another (two 520 KB leaves on Meta) plus a dictionary chunk for `rdf:type`; a join's estimates fault their leaves in one batch; (2) a variable predicate canonicalizes the predicates of each run of 64 scanned triples together (the lookup was up to three chunk reads per new predicate, one predicate after another) and the predicate section, when it has at most four chunks, comes with the constants; (3) the leaves that route a batch of terms or ids are read in one request across the four dictionary sections, not one section after another; (4) the open's first 64 KiB are no longer fetched a second time as part of a block-aligned span (`RangeReader::resident_prefix`, forwarded by the CLI, Python, R and browser readers); The playground gets (3), (4) and the planner changes with the next wasm build.

- **An `OPTIONAL` after a `FILTER(CONTAINS(…))` is probed for the rows the filter keeps** (G33). `?doi dcite:title ?title FILTER(CONTAINS(?title, "permafrost")) OPTIONAL { ?doi dcite:publicationYear ?year } LIMIT 25` over DataCite ran 1.5 h without finishing; without the `OPTIONAL` it took 189 s. A group's filter scopes over the whole group, so the plan was a filter above the left join: the `OPTIONAL` was evaluated for every title the scan passed, and the filter then threw most of them away. The lowering now applies a conjunct whose variables the left side always binds below the `OPTIONAL` (a conjunct that reads an `OPTIONAL` variable, or holds an `EXISTS`, stays above), so the text-index push-down and the lazy scan see it. The push-down also runs in steps now (256 candidates at a time, the first no wider than a `LIMIT`): it faulted every candidate's term and tile up front, which overran the tile cache past a few hundred candidates (each early tile came back as a request of its own, 12.3 s against 2 s on the local test file since G50a), and a `LIMIT` could not stop it. The first window of a probe join under a `LIMIT` is no wider than the `LIMIT`. Rows are unchanged. On a 15 M-triple file behind a 120 ms-per-request server, the same query shape with 12,000 candidates went from 41 s (0.5.3) and 15 s (main) to 2.6 s.

- **A probe join over a remote file keeps several range reads in flight** (G50a). `COUNT(DISTINCT ?t) { ?r a oaire:Software ; oaire:subject ?t }` over the 113 GB OpenAIRE file took 1,909 s and 15,539 range requests for 3.5 GB, about 1.8 MB/s on a 61 MB/s link, because the requests went out one at a time. Two causes. The join prefetched the tiles of all 221,817 left rows at once (24,452 tiles, 1.7 GB stored): far more than the tile cache holds (a sixteenth of the query budget, at most 256 MiB), so the early tiles were evicted before their probes ran and each came back as a request of its own, a round trip at a time. And a streamed join (a left side too big to hold) prefetched nothing, so every probe was its own request. Now the rows about to be probed go through a window: it fills with the next rows until their tiles reach a bound (1,024 tiles or an eighth of the tile cache in stored bytes), faults them in one coalesced, parallel read, then hands the rows on, in order; the first window is small and each is four times the last, so a `LIMIT` still stops early. The same rows come back, a local file is untouched, and no format changes. Over a local server that answers in 120 ms, a join whose tiles do not fit the cache went from 20.7 s, 174 requests and 45 MB to 2.8 s, 27 requests and 23 MB; one that fits is within a second of what it was.

## [0.5.4] - 2026-11-08

### Fixed

- **`GROUP_CONCAT` of an IRI no longer keeps its angle brackets** (G35). Over `7`, `"_:z"` and `<http://e/i>` it answered `"7|_:z|<http://e/i>"`. `GROUP_CONCAT` is `CONCAT` over its elements (SPARQL 1.1 §18.5.1.7), which takes string literals only, so an IRI, a number or any other typed literal now makes the aggregate unbound for that group, as a blank node already did and as Oxigraph does; `GROUP_CONCAT(STR(?x))` gives the IRI text. A language-tagged element still joins, and `DISTINCT` tells `"a"` from `"a"@en`; the result stays a plain literal (SPARQL 1.1, and the W3C tests; Oxigraph keeps a tag all elements share). Result-changing for a bare IRI or number.

- **`rete federate` applies the query's solution modifiers to the merged result** (G42). Each source answered the whole query on its own and the rows were concatenated, so `ORDER BY ?package` over two files came back unsorted, `LIMIT 5` returned up to five rows per source, and `COUNT(*)` one count per source. Now, with more than one source queried, `ORDER BY`, `OFFSET`, `LIMIT` and `DISTINCT` apply to the merged rows (`LIMIT`+`OFFSET` also goes to each source as an upper bound), and `MIN`, `MAX` and, with the new `--disjoint` flag (no triple is stored in two sources), `COUNT` and `SUM` merge across sources per `GROUP BY` key. What cannot merge (`AVG`, `SAMPLE`, `GROUP_CONCAT`, `COUNT(DISTINCT)`, `HAVING`, an expression over an aggregate, an `ORDER BY` on an expression or an unprojected variable, a `CONSTRUCT` with `LIMIT`) is refused with the reason instead of answered per source. Result-changing: those queries used to succeed with per-source rows. The in-browser federation of the playground is separate and unchanged.

## [0.5.3] - 2026-11-03

### Added

- **Jelly RDF input** (`rete build file.jelly`). [Jelly](https://jelly-rdf.github.io/) is a
  binary RDF stream format; `.jelly` and `.jelly.gz` files, or `--format jelly`, now build
  like any other input, in memory, two-pass, or under `--memory-budget-mb`, one frame at a
  time, with no protobuf build step. Both layouts are read: Jelly 1.0/1.1 (row layout,
  triples, quads and graphs, quoted triples) and 1.2 (column layout, triple terms, base
  directions). Named graphs go to the quad index. Malformed input is refused with the frame
  number; generalized RDF and streams of RDF Messages are refused by name. `rete validate`
  and `rete estimate` read it too. Checked against the Jelly conformance suite and against
  `jelly-cli` on the nanopub registry stream (4,046,199 quads, identical). The clients
  take it as bytes (Jelly is binary): Python `build(bytes, "jelly")` and `Builder.add_file`,
  JavaScript `build(Uint8Array, "jelly")` (new wasm export `build_bytes`), R
  `rete_build(raw, "jelly")`, Java `Rete.build(byte[], "jelly")`, and the Claude Desktop
  extension's `load_rdf` / `build_rete` by `path`. Writing Jelly is not part of this.

### Fixed

- **A graph variable over many named graphs no longer runs out of memory** (G48). On a quad-index
  file of 43 M tiny graphs (the 2018 nanopub dump, 378.7 M quads) every query with `GRAPH ?g`
  was killed at 4 GiB. Three causes: a graph variable bound by an earlier pattern was still
  evaluated over every graph and hash-joined afterwards; the walk over graphs kept a name and a
  cell per graph it passed (about 120 bytes each), and the directory blocks of every graph;
  and each graph was opened as its own view even when the pattern could be answered from the
  tiles. Now `GRAPH ?g { pattern }` with one triple pattern is one streaming pass over the
  best graph-leading order's tiles (skipping tiles by their synopsis), a multi-pattern block
  uses that pass to pick the graphs worth evaluating, `l . GRAPH ?g { ... }` with `?g` bound by
  the left looks that one graph up for each left row, and a walk keeps nothing per graph
  (the directory blocks of a file with more than 2 M graphs are held as one read-ahead window).
  On the nanopub dump: `COUNT` of `GRAPH ?h { ?np a np:Nanopublication }` 4 s and 0.42 GB
  (was killed after 75 s); the bound-graph join 0.02 s and 46 MB (killed after 14 s);
  `GRAPH ?h { <s> np:hasAssertion ?a } LIMIT 1` 4 s and 0.43 GB (killed after 107-263 s). No format
  change. With only graph-leading orders a bound subject or object under an unbound graph is
  a pass over the order's tiles, not a seek.

## [0.5.2] - 2026-11-03

### Fixed

- **`rete convert` measures the starter queries again on the converted file** (G46). The
  `query_costs` a `0x05` build recorded describe the old layout (OpenAIRE: about 142 MB and
  139-193 requests per query; on its `0x06` conversion the same queries read 5-42 MB in 5-66
  requests), so `rete card`, `card-audit` and Python's `build_record()` showed costs of a
  different file. Convert now runs the card's queries cold on the file it wrote, under the same
  guard as the build (`--memory-budget-mb`, a query it stops stays, flagged `over_budget`), and
  records the figures as `query_costs` in the new `conversions` entry, with
  `context.layout: "0x06 (converted)"`. The source's own record, `query_costs` included, is
  still kept byte for byte, and the content hash does not change. Readers use the newest
  conversion's costs when it has them, else the top-level ones: `rete card` (text and `--json`,
  where the build's own figures move to `build.source_query_costs`), `card-audit`'s `recorded`
  (so `agrees` is `true` on a converted file) and `rete_graph.build_record()`. `--no-card-costs`
  skips the measurement; a card-less file or a card with no queries gets no costs. `rete recard`
  and `card-audit --write-costs` measure the file as it is, so they replace the figures a
  conversion recorded.

- **An IRI with an IPv6 host after userinfo is no longer refused** (G47). The IRI check
  did not look past `user@` for the host's brackets, so `http://u@[::1]:/p` was reported
  as an unclassified defect and blocked a build, though it is a valid IRI.

## [0.5.1] - 2026-11-03

### Fixed

- **The card's cost measurement stays inside `--memory-budget-mb`** (G37). With a
  card, `rete build --memory-budget-mb 512` of a 29.8 M-triple graph peaked at
  1,946 MB, against 473 MB with `--no-card-costs`: the starter queries run against the file
  as written, and a query's own working rows (a hash join's build side) are not a
  cache, so the budget did not reach them. Each starter query now runs under a ceiling on
  the process's resident memory, the budget (or what the process holds when the step
  begins plus 32 MiB, if more; once the process is already past the budget, just under the
  container's memory limit), and is stopped when it passes it; the peak stays within the
  budget plus 128 MiB (514 MB for that build). `rete recard` (also `--in-place`) and `rete merge`
  do the same under their own `--memory-budget-mb`. A query the ceiling stops **stays in the
  card** and its `query_costs` entry carries a new `status: over_budget`: whether it trips
  depends on allocator timing and the card is inside the content hash, so a bounded build at
  any budget has the content hash of the in-RAM build. Only the deterministic starter byte budget
  still drops a query. The class map of the streamed card derivation widens from 1 to 2 to 4
  bytes per subject in place, instead of holding both maps for the copy (3 bytes per subject,
  7.7 GB at 2.56 B subjects). The build record's peak RAM now covers the cost measurement on the file as
  written and the write (it was sealed before them), and that step is part of the
  `starter_queries` phase. Without a budget (the in-RAM build) nothing changes. The ceiling needs
  `/proc`, so it is a Linux feature.

### Changed

- **`rete convert` records the conversion in the build record.** It used to copy the
  source's record verbatim, so a converted file claimed to be exactly what the original
  engine wrote. The record now has a `conversions` list: each entry holds the converting
  engine, the time (honouring `RETE_BUILD_RECORD=reproducible` and `SOURCE_DATE_EPOCH`), the
  command and flags, and the source's format, content hash and size. The source's own record
  (engine, inputs, counts) is kept as it was; a file without one gets a record with just the
  conversion. `rete card`, `rete card --json` and Python's `build_record()` show it. The
  content hash is unchanged (the record is outside it).

- **A small left side probes an OPTIONAL or join on format `0x06`, as it does on `0x05`.** The tile
  directory's row estimate counted a leaf it had not read as one tile, so a predicate of millions
  of rows read as a few thousand on `0x06`; the planner then hash-joined it, materializing every
  `rdfs:label` for a 1,000-row left side (the card query `cmp-coverage`: 14.5 GB on an 8 B-triple
  file, against 0.7 GB on its `0x05` copy). `rete cost` byte figures for such a predicate move the
  same way. A bound class or object of a fat predicate (`?s a <small class>`) is estimated from the
  tiles that can hold it (a few leaf reads), and a leafed tile lookup no longer walks a leaf tile by
  tile: a probe join over 94,700 subjects took 126 s on `0x06` against 1.3 s on `0x05`, and takes
  1.2 s now.

## [0.5.0] - 2026-11-02

**Format change: every writer now writes format `0x06`** (#371, #379, #380). A file opens from
its first 64 KiB: a 128-byte header, the root block (every section's range and
BLAKE3 digest, and the first level of every directory), the Dataset Card and
the planner statistics, then the leaf directories; the data follows, one
section after another. The payload blocks are the `0x05` ones, copied
unchanged. Readers of this release read `0x05` and `0x06`; **readers up to
0.4.2 refuse `0x06`** (`unsupported .rete format 0x06`). Convert a published
file only once the readers that fetch it run this release. The format is still
in development and backward compatibility is not guaranteed. Every file now
carries a build record (engine version, commit, options). See
[SPEC §4](https://caviri.github.io/rete/SPEC.html) and
[compatibility](https://caviri.github.io/rete/compatibility.html).

### Added

- **Every writer writes `0x06` and a build record** (#380). The Python, R and Java clients and
  the browser engine used to write `0x05` through `assemble_dataset*`, with no build
  record; cardless CLI builds, `merge` without a card and `repyramid` wrote none either.
  Now one step in rete-core (`rete_core::build_record::finish_in_ram`) turns the in-RAM
  image into the `0x06` file and puts the record in the card region, for all of them, and
  `rete_core::ingest::assemble_dataset_quad` and friends store named graphs in the quad
  index (a `0x06` file has no other layout). The record has a new `front_end` field (`cli`,
  `python`, `r`, `java`, `wasm`). A binding's or the browser's record is the lean one: the
  engine (`rete-core`: version, commit, target, profile, features; the browser's commit is
  `unknown`, its artifacts being byte-compared builds), host, the options of the call, the
  input's length and BLAKE3, the counts. The CLI's hashes every input of every build now
  (it only did with a card), and a build with no card still carries its record.
  `rete_graph.build_record(image)` and `rete_graph.verify(image)` read the record and check
  a file from Python. Two builds of one input differ in the record, so byte comparison is
  of the file without it (`rete_core::attach_build_info(image, &[])`) or under
  `RETE_BUILD_RECORD=reproducible`. `RETE_WRITE_FORMAT=5` stays the test hook for every
  front end. The in-browser build's peak is the `0x05` image plus the `0x06` file. A file with no card gets a
  card region that is its record and nothing more (the `2 × (card + record) + 8 KiB` is for a file written
  with a card): the region is in the first 64 KiB the open reads, where slack would push the leaf directories
  out, so `rete recard --in-place` of a cardless file copies it once. **One layout for every writer:** the
  clients and the browser assemble through the same options `rete build` uses (named graphs as a quad index,
  the community-only pyramid block, a SCHEMA section, and the label index, which is what label prefix search
  needs; that is `rete build --label-index`), so one input and one set of options is one content
  hash whichever front end built it (the browser and the Java client write uncompressed sections, having no
  zstd encoder, so their bytes differ). The public `rete_core::write_file`, `write_dataset` and
  `write_dataset_with_metadata` now return `0x06` (per-graph named graphs become the quad index); the `0x05`
  images are the `_v05` twins. `rete recard` of an existing `0x05` file still writes `0x05`.
- **Card file: `base_iri`** (#375). An optional curated `base_iri` (an absolute IRI) overrides the derived
  `signals.base_iri` and the starter queries built on it. Past the namespace-tally cap the derived
  value is only an approximate dominant namespace.

- **`rete convert in.rete -o out.rete`** (#371) turns a `0x05` file into `0x06` from
  its sections, without parsing RDF: one read and one write of the file (4.7 s
  for the 205 MB OpenCitations sample). The output has the content hash a
  fresh build of the same data gets. A file whose only labels are the
  pyramid's legacy block gains the label index `build --label-index` writes
  (`--no-label-index` skips it); a file with per-graph named graphs is
  re-encoded as a quad index. `--quad-clustering auto|graph|order`.
- **`rete verify --section <name>`** checks one section of a `0x06` file; a
  failed `verify` names the section.
- **`rete info`** on a `0x06` file prints the header, the front and every
  section with its range and digest.
- **Remote reads.** The open is one `bytes=0-65535` GET that also gives the
  length: no `HEAD`. A remote file of at most 8 MiB (`RETE_HTTP_WHOLE_MB`) is
  then fetched whole in one more request, in the CLI and in the browser.
- **Sequential read-ahead.** A run of dictionary chunk misses reads 2, 4, 8,
  then 16 chunks a batch.

### Changed

- **`--named-graphs` defaults to `quad`** (#371), and `per-graph` is refused: `0x06`
  stores named graphs in the quad index only.
- **Query commands open local files lazily** (#371) above 1 MiB (`sparql`, `query`,
  `bgp`, `why`, `cypher`, `search`, `stats`, `graphs`, `schema`, `shacl`).
  On 83 local jobs (the OpenCitations sample and seven catalog files) a
  query took 18.0 s in all, against 59.8 s for 0.4.2 on the `0x05` files;
  an `ASK` on the OpenCitations sample 46 ms and 11 MiB instead of 1.3 s and
  853 MiB. Commands that walk the whole graph (`communities`, `reach`,
  `reason`, `serve`) keep the memory-aware rule.
- **`rete recard --in-place`** on a `0x06` file writes the new card and record
  into the card region's free space and then the 128-byte header: no data byte
  is read or moved and nothing is appended. `card-audit --write-costs` does the
  same with the record alone, so the content hash stays.
- **Starter-query costs are measured on the file as written** (in `0x06` they
  depend on the layout, card region included: the open reads the first 64 KiB).
- **The memory-bounded build and `rete merge` write `0x06` directly** (#379). The sections stay in the
  spill; one write copies each to its final offset and deletes each spill file as soon as
  it is read through, so the disk holds the spill plus an output that grows file by file as the
  spill shrinks (it used to hold the `0x05` file and its `0x06` copy side by side), and there is
  no convert pass. The output is written under a working name beside the final one, synced, and
  renamed; a failure before the first spill file is deleted keeps the whole spill and prints its
  path. The output is byte for byte what the in-RAM build, or the in-RAM `0x05`
  build plus `rete convert`, writes for the same input and what a direct build of the union
  writes for a merge. With a card, the card is derived from the finished sections before the
  file exists, so it goes into the card region of that one file (it used to cost another copy).
  `--progress` now plans `labels+schema`, `card_derive` and `starter_queries` before `write`,
  and no `content_hash` step: the write hashes as it copies. A named-graph input is always
  stored as a quad index.
- **Planner: fewer whole-pattern loads** (G9, G10, G11, G31, #378). `FILTER (NOT) EXISTS` and `MINUS` over
  a fat BGP (cheapest pattern at least a million rows) probe it once per outer
  row instead of loading it. A join with a `UNION` whose branches are BGPs
  pushes the other side's rows (a `VALUES` block, or a preceding pattern) into
  each branch, instead of evaluating every branch whole: on the OpenCitations
  sample `VALUES` over 30 records and three branches went from 1.5 GB and
  2-5 s to 43 MB and 0.12 s. A BGP joined with a few rows now probes when the
  sum of its patterns' estimates is large, not only its cheapest one (the
  journal query: 0.36 s and 76 MB to 0.08 s and 16 MB). `?x a ?c` joined on a
  bound `?x` probes per subject. A pattern inside `GRAPH <g>` is sized by the
  graph's own triple count (the quad directory's), not the file's; the default
  graph keeps the file total. Same rows as before for every shape.

### Fixed

- **`STR()` of a blank node is an error, as SPARQL 1.1 says (G28, #381).** It returned the label (`_:b0`), so a row
  with a blank node bound `?t` to `"_:b0"` and `CONTAINS(STR(?s), "b0")` matched it. Now the expression is an
  error: a `BIND` leaves its variable unbound and a `FILTER` drops the row. The same label no longer leaks through
  the arguments the string functions read by text: `IRI(?b)` (it made `<_:b0>`), the language tag of `STRLANG`,
  the pattern and flags of `REGEX` and `REPLACE`, the replacement of `REPLACE`, and both arguments of
  `LANGMATCHES` must be string literals (a blank node, an IRI or a number is an error). `STRLEN`, `CONCAT`,
  `UCASE`/`LCASE`, `SUBSTR`, `ENCODE_FOR_URI` and the hashes already refused a blank node. `GROUP_CONCAT` is
  CONCAT over its elements (§18.5.1.7), so a blank node in the group makes the aggregate an error (unbound), where it
  used to put the label in the text (`MIN` and `MAX` still order blank nodes). `STRLANG` with an empty or malformed
  language tag is an error instead of a malformed literal. The W3C SPARQL 1.1 suite stays at 239/312.
- **The memory-bounded build accepts more than 2³¹ subject-only or object-only terms** (G30, #376). The provisional
  role-only ids no longer spend bit 31 of a `u32` on the class, so each position may hold up to
  `u32::MAX` terms, the format's limit (the OpenCitations Index has 2.56 B subject-only terms). A final id
  past `u32::MAX` is refused with the numbers when the dictionary merge ends. The build also stops during
  chunking, from a HyperLogLog estimate of the distinct subject and object terms, as soon as one position
  clearly exceeds `u32::MAX`, instead of after the merge.
- A `206` (#371) whose `Content-Range` end or total is not the one asked for, or whose
  body is longer than the range, is refused instead of being cut to fit (a
  file replaced under the same URL could be read as two versions spliced
  together). The block cache refuses a blob of the wrong length.
- Every `0x06` decompression (#371) is bounded by its section's largest block,
  recorded by the writer and checked against the zstd frame header first.

- **Card derivation no longer runs out of memory on graphs with millions of distinct subject
  namespaces** (#374). The tally behind `signals.base_iri` kept one entry per distinct IRI-up-to-last-slash,
  which on DataCite (`https://doi.org/<prefix>/<suffix>`) grew with the record count (about 4 GB a
  minute, past any `--memory-budget-mb`). It is now bounded at 65,536 entries in `build`, `recard`
  and the in-memory derivation, counted in the budget line. Cards of graphs at or under the cap are
  byte-identical; past it the card is marked `truncated`.
- **A corrupt or hostile `.rete` is refused cleanly instead of panicking or
  decoding to wrong ids** (#369). Container lengths and counts are checked before they
  size a slice (a length near 2^64 overflowed `pos + len`; on wasm32 a length or
  offset past 4 GiB kept its low 32 bits and read other bytes). Varints refuse a
  10th byte with more than bit 63 in it. Triple ids, tile-directory ids and
  dictionary counts that do not fit a `u32` are errors, where `as u32` and
  `wrapping_add` turned them into other, plausible ids. Dictionary chunk
  directories must start at run 0 and ascend. The tile-synopsis trailer read is
  capped at 20 bytes per tile. A short read is a failed load wherever it was
  sliced or decoded as if whole: lazy tiles (a raw tile read one byte short lost
  its last rows), the named-graph walk (it panicked), `query_ranged` and the
  card read. New fuzz-style tests overwrite every position of a file with these
  varints and shorten every read of an open in turn.
- **Memory-bounded builds sharing a `--tmp-dir` no longer delete each other's
  spill** (#370). The spill directory was `.rete-extbuild-<pid>-<seq>`, and in a
  container the pid is usually 1, so two builds writing to one folder got the
  same directory and the first to finish removed it under the other; a
  directory left by a killed build was reused. It is now
  `.rete-extbuild-<pid>-<seq>-<random>`, created exclusively: a name that
  exists is never adopted, and no other directory is touched.

- **`docs/yasgui.html` ships the current engine** (#372). Nothing rebuilt it: it said
  "Built 2026-08-08 from unknown." and had no `partition_plan` and no quad
  index. `scripts/build_wasm.sh` now builds it with the playground, stamped with
  the workspace version instead of a date, CI's wasm job fails when the tracked
  page differs from its rebuild, and the gate checks that it embeds this
  build's glue and engine.
- **The playground accepts `localhost:8090/x.rete`** (#372; and any `host:port/…`
  on localhost, an IP or a dotted name), which it refused as an unknown
  scheme; like any address typed without a scheme it opens over https. It
  refuses an `http(s):` address with no host (`https:`, `https:///x.rete`) and
  a port past 65535, which it used to pass to the reader.

### Measured

Cold remote queries through a 50 ms proxy, the 83 runs measured for the
design (the OpenCitations sample's 24 and the catalog's 59), default client:
**501 round trips / 170 MiB**, against 947 / 167 MiB for 0.4.2 on the same
data in `0x05` (median per query 4 against 10). Opening a file is one
request, and so is reading its card; a text search no longer reads the token
table. The
OpenCitations sample is 1.0% smaller as `0x06` (202.5 MB), and its in-RAM
build takes the same time (73.2–77.0 s against 73.7 s). Every one of the 83
queries returns the rows it did on `0x05` (a label prefix search returns more
where `convert` added a label index), and the W3C SPARQL 1.1 suite scores
239 / 312 on both formats, test for test.

## [0.4.2] - 2026-10-31

0.4.2 makes large builds cheaper and remote queries faster, and shows how far
a build has got. The memory-bounded build's spill is a third to a quarter of
what it was, `rete merge` and term-dense input stay inside
`--memory-budget-mb`, and `--frequent-objects` works there too. The native
Python and R packages use every core and the CLI's HTTP reader. The format is
unchanged.

### Added

- **`--progress` on `rete build`, `rete merge` and `rete recard`** (G25, #367):
  `auto` (a live bar when stderr is a terminal, nothing otherwise), `bar`,
  `plain` (a line every `--progress-interval` seconds, for Docker and CI
  logs), `json` (fields in [cli](https://caviri.github.io/rete/cli.html)) or
  `off`; `RETE_PROGRESS` sets it when the flag is not given. It shows the step,
  how far through it, speed, statements, memory against the limit, spill,
  elapsed time, ETA and finish time. Everything goes to stderr and the file
  written is unchanged; the bar keeps the build's own log lines above it on
  Unix.
- **`--frequent-objects N` works with `--memory-budget-mb`** (G3, #363), where
  it was refused. The file is the in-RAM build's, byte for byte. On the
  OpenCitations sample `--frequent-objects 64` makes it 3.8–5.8% smaller for
  about 1% more build time.

### Fixed

- **`FILTER(CONTAINS(STR(?o), …))` no longer loses rows on a file with a text
  index** (#366), wrong since 0.3.0. The pushdown looked through `STR()` into
  the text index, which holds literals only, so a row whose `?o` is an IRI or
  a blank node containing the text was dropped. Through `STR` the index is now
  used only where `?o` is provably a literal (the filter requires it, or the
  predicate's objects are all literals); anywhere else the query scans.
- **Term-dense input no longer takes the memory-bounded build past its
  budget** (G24, #363). A chunk is now also sealed when its dictionary would
  push it past the budget. On the OpenCitations Meta `oc:doiLink` tail the
  chunk phase had reached 14.99 GB at a 12,000 MiB budget; on a synthetic test
  the peak at 1,000 MiB falls from 1,348 MiB to 857 MiB. Where chunks are cut
  does not change the file.
- **`rete merge` stays inside `--memory-budget-mb`** (G22, #363). The reads of
  the input shards are now in the budget, so the 1 GiB of headroom 0.4.1 asked
  for is no longer needed: two halves of the OpenCitations sample merge at
  1,551 MiB with a budget of 2,000 (3,026 MiB before). The merged file is the
  same bytes.
- **A host that ignores `Range` is no longer refused by the CLI, Python or R**
  (G6, #361). Its `200` answer is kept when it is the whole file and at most
  256 MiB, as in the browser readers since 0.4.0; a larger one is refused by
  name without being read.

### Changed

- **The memory-bounded build's spill is compressed, and its statements are on
  disk once** (G23, #360). The spill goes through zstd and the six permutations
  are chained, so there is no `global.tri`. On eight copies of the
  OpenCitations Meta sample the peak spill fell from 1.98 GB to 0.51 GB for 1%
  more time, with the same output bytes. `RETE_SPILL_ZSTD_LEVEL` sets the
  level (default 1, `0` for none). A crashed build resumes from the last
  finished permutation; one killed in the first permutation or the final write
  starts over.
- **The native Python and R packages use every core** (G19, #361): they are
  built with rete-core's `parallel` feature, like the CLI, and write the same
  bytes and answer the same rows. Sorts, permutations and compression on 3 M
  statements take 0.69 s instead of 2.66 s on 6 CPUs; a whole Python build is
  parse-bound and gains 7–22%. The Pyodide wheels and webR stay
  single-threaded. `rete_graph.__engine_features__` lists a wheel's features.
- **Python and R read remote files through the CLI's HTTP reader** (#361), now
  in rete-core behind an `http` feature: kept-alive connections, coalesced
  ranges, retries and the `RETE_HTTP_*` settings.
- **Fewer round trips on remote queries** (G5, #362). A query's constant terms
  resolve in one batched read (a four-IRI `VALUES` through an 80 ms proxy: 19
  round trips to 12, 1.59 s to 1.02 s), and so do label-prefix hits on files
  older than 0.4.0 (13 to 7).
- **The default query memory budget follows the memory available** (G5, #362):
  half of it, between 256 and 4,096 MiB, instead of a fixed 4,096 MiB that a
  4 GiB container cannot hold. `RETE_QUERY_BUDGET_MB` and `--memory-budget-mb`
  override it. It applies to the CLI's queries and to every client that opens
  lazily.
- **`rete federate` opens URL sources lazily** (G5, #362), under that budget,
  and a failed range request now fails the federation instead of dropping
  that source's rows. It used to read each URL's whole dictionary first, which
  ran a 4 GiB container out of memory on the large published files. Supersedes
  #324.
- **The `FILTER(CONTAINS(…))` text-index pushdown covers more queries** (G18,
  #362), with the same rows: a variable predicate confined by `?p IN (…)`,
  `?p NOT IN (…)` or `?p = <…>`, `UNION` branches, `GRAPH <g>`, and `GRAPH ?g`
  on a quad-index file indexed with `--text-index-graphs all`. On the
  OpenCitations sample these went from 10–19 s to under 0.8 s. Anything the
  index does not provably cover still scans.
- **The playground's Dataset Card shows the whole build record** (G14, #364):
  the engine commit, the flags as a command line, the inputs with their
  BLAKE3, time, memory and phases, the spill, and `rete recard`'s record.

### Tooling

- CI runs clippy on the browser engine for `wasm32` (G15, #364).
- The memory-bounded build's card and `rete recard`'s are pinned
  byte-identical by a test (G17, #364).

## [0.4.1] - 2026-10-30

0.4.1 is for people who build large files with `--memory-budget-mb`. The build
now stays inside its budget at any size, so a graph of billions of statements
fits in one file; `--label-index` no longer adds to its scratch disk; and the
full Dataset Card comes out of the same pass, with no second copy of the file,
from `rete merge` too. `rete recard --in-place` replaces a card without copying
the file. The format is unchanged, and a card placed after the data is read by
every reader since the format froze, 0.3.7 included.

One content hash changes: an in-RAM build whose full-text token table is over
4 MiB gets a different hash than under 0.4.0, while its content is identical.
Both builds now compress that table the same way, so in-RAM and memory-bounded
builds write the same bytes at any size (G16).

### Added

- **The memory-bounded build writes the full Dataset Card** (#356): the profile
  and the starter queries, byte for byte what `rete recard` writes, placed after
  the data. It used to write counts only, and the full card took a `recard` and
  a second copy of the file.
- **`rete recard --in-place`** (#356) appends the new card and rewrites the
  1 KiB header last, so a crash leaves either the old file or the new one.
- **`rete merge` writes the full card in the same pass** (#358), and its build
  record names each input shard with its size and BLAKE3; `--no-card-costs`
  skips the starter queries.

### Fixed

- **The memory-bounded build no longer grows with the dataset** (#354): the id
  remap tables go to the spill directory, one chunk's at a time in RAM. On
  half of OpenCitations Meta it peaked at 15.0 GB at a 12,000 MiB budget; on
  151 M statements at a 400 MiB budget the peak fell from 1,084 MiB to
  391 MiB. A dictionary class past 2³¹ terms is now refused instead of
  wrapping.
- **`--label-index` no longer adds to the spill** (#355): the label pass runs
  on ids after the merge, and chunk files go as soon as they are read. On the
  OpenCitations sample the peak spill is the same with or without labels.
- **`--text-index` writes the same bytes in RAM and memory-bounded at any
  size** (G16, #354): see the hash note above.

### Known limits

- `rete merge` can peak about 1 GiB over `--memory-budget-mb` (#358): the
  budget bounds the builder, not the reads of the input shards, so leave that
  headroom under a container's limit
  ([cli](https://caviri.github.io/rete/cli.html)).

## [0.4.0] - 2026-10-30

0.4.0 is about large graphs: it builds them in less memory, stores labels and
named graphs compactly, and reads them with fewer round trips. One `v0.4.0` tag
publishes it everywhere: crates.io, PyPI and npm, the GitHub release (archives,
browser bundle, Blender add-on, Claude Desktop extension, Pyodide wheels), the
GHCR images and the File Explorer installers. The file format stays `0x05`;
everything new in it is optional:

| addition | holds | in the content hash | a 0.3.x reader |
|---|---|---|---|
| kind 8 | the label index (`--label-index`) | no, own digest | ignores it |
| kind 9 | the schema (every build) | no, own digest | ignores it |
| kind 10, flag bit 3, a seal | the quad index (`--named-graphs quad`) | through the seal in the index | refuses the file; `info` and `verify` work |
| kind 11 | a text index over some predicates | no, own digest | ignores it; `CONTAINS` scans |
| flag bit 4 | the text index covers named graphs | header | ignores it |

A new section kind never makes an older `verify` call a valid file corrupt:
0.3.7's `verify` passes on all of them ([compatibility](https://caviri.github.io/rete/compatibility.html)).

Before publishing files written by 0.4.0:

- Keep the default `--named-graphs per-graph` until every reader (playground,
  clients, Pyodide wheels, HF Space) runs 0.4.0.
- Build with `--label-index` (`--pyramid-algo types --label-index --card`):
  without it there is no label index, and a 0.3.x reader finds no labels,
  schema or planner statistics in any 0.4.0 file.
- Rebuilt files get new content hashes: the zstd frames changed, and an
  N-Triples or N-Quads `"x"^^xsd:string` is now stored as `"x"`.

### Added

- **Label index** (kind 8, `--label-index`; A2, #347): every labelled subject,
  with no 8,192 cap, also in `--no-pyramid` and memory-bounded builds; people
  with only given and family names get "family, given". A remote prefix search
  reads one block in 5 requests. `repyramid --label-index` adds one and `merge`
  keeps its inputs'.
- **Schema section** (kind 9; A3, #347): the class hierarchy, rollups,
  coherence axioms, the planner's `query_stats` and characteristic sets,
  computed without the community pyramid, so `--no-pyramid` and memory-bounded
  files have them too.
- **Quad index** (kind 10, `--named-graphs quad`, opt-in; A1, #349): named
  graphs as a fourth column in shared tiles behind a sorted graph directory,
  with the same answers as the per-graph layout. One entity's provenance over
  HTTP on the OpenCitations sample: 414 MB → 3.7 MB. The memory-bounded build,
  `repyramid` and `merge` support it, `Rete::named_graph_quad_count` reads its
  directory, and `dump_batch` jumps between sparse subjects
  ([benchmark](https://caviri.github.io/rete/BENCHMARK.html)).
- **Full-text index in the memory-bounded build, with scopes** (B1, B2, #348):
  `--memory-budget-mb` with `--text-index` writes the in-RAM build's bytes.
  `--text-index-graphs all` also indexes the named graphs (header bit 4);
  `--text-index-include` and `--text-index-exclude` choose predicates (kind 11).
  Leaving out OpenCitations' provenance prose and stored SPARQL updates
  shrinks its index by 65%. The
  scope is stored in the section and the build record; rete-core gains
  `TextIndexScope`.
- **`rete recard`** (B3, #346): a new Dataset Card without a rebuild, derived by
  streaming the file, every other section copied byte for byte; curated fields
  come from `--card-file` or `--keep-curated`. A 2.9-billion-statement file
  took 19 minutes at a 1.78 GiB peak.
- **`rete card-audit` audits the curated `example_queries` too** (D1, #346).
- **The build record says how a file was made** (#353): every carded build,
  `repyramid` and `recard` records in build-info (kind 7, outside the hash)
  every effective flag, the engine (version, git commit, target, features),
  each input by file name with its BLAKE3, the statement counts, and the run:
  per-phase times, peak RSS, memory limit and the memory-bounded build's spill.
  `rete card` shows it, `--format jsonld` maps it to PROV-O, and
  `RETE_BUILD_RECORD=reproducible` leaves out the volatile facts
  ([cards](https://caviri.github.io/rete/dataset-cards.html)).
- **SPARQL 1.2 triple terms** (C7, #345): `<<( s p o )>>` in patterns, `VALUES`,
  `BIND` and templates; under `VERSION "1.2"`, `<< s p o >>` is a reified
  triple, and without it RDF-star as before.
- **Writer knobs** (A4, #350): `--tile-kib`, `--dict-chunk-kib`, `--zstd-level`
  and `--frequent-objects`, or their `RETE_*` variables, change the bytes and
  never the answers; `--frequent-objects 64` made the OpenCitations samples up
  to 6.5% smaller ([cli](https://caviri.github.io/rete/cli.html#compression-knobs)).
- **`rete-bench --build-mem`** profiles the card and text-index phases (D5, #344).

### Changed

- **Single-segment zstd frames** (A4, #350): each tile and chunk records its
  size, so zstd uses its small-input settings; the OpenCitations sample is 7%
  smaller at the same level. The released 0.3.5 and 0.3.7 read them, and
  `RETE_ZSTD_FRAME=stream` writes the old frames.
- **`rete build` keeps labels and the schema out of the pyramid-meta** (A2, A3,
  #347), so a build without `--label-index` has no label index. The schema's
  representative class is the subject's type with the smallest id, and
  `query_stats` counts deduplicated statements.
- **A local file is read whole only when it is small next to the free memory**
  (C1, #344): the limit is a sixteenth of what the process can still allocate,
  container limits included. A one-row query on a 1.07 GB file in a 4 GiB
  container went from killed to 0.035 s.
- **`rete serve` answers from the file until the first update** (C1, #344),
  and refuses with `503` an update that would not fit in memory.
- **Remote reads go out in parallel over kept-alive connections** (C2, #344):
  up to 16 in flight, nearby ranges in one request, transient failures retried,
  and the engine batches more reads. At 80 ms latency a 26-query run took 25%
  less time (`RETE_HTTP_CONCURRENCY`, `RETE_HTTP_COALESCE_KB`,
  `RETE_HTTP_RETRIES`, `RETE_HTTP_TRACE`).
- **`REGEX`, `REPLACE` and `sh:pattern` are Unicode-aware** (C4, #345) in native
  builds, the npm package and the Claude Desktop extension; the browser
  playground keeps ASCII-only classes for its size.
- **`"x"` and `"x"^^xsd:string` are one term** (C8, #345): ingest stores the
  plain spelling, and existing files match either spelling.
- **Starter queries are bounded** (B4, #346): past 2 M statements a template
  ships a `LIMIT`ed or lookup-sized form, or nothing when the card answers it,
  so those datasets' starter sets change. The build measures them within
  64 MiB, and `top-dangling` uses `OPTIONAL … !BOUND`. On the OpenCitations
  sample every starter reads at most 4 MB (up to 992 MB before).
- **The card's `extra` bag allows three levels** (was two; D4, #346).
- **The playground sends each federated pattern to every source that can
  answer it** (E2, #343), and sharded datasets fan out to all their shards: the
  Crossref title join returns rows instead of none.
- **The wasm build downloads nothing** (E3, #343): the dev image pins the
  wasm-bindgen CLI, the output is reproducible, and each package is stamped
  with its engine source.

### Fixed

- **Hosts that hide `Content-Range` or ignore `Range`** (E1, #343): a whole-file
  `200` up to 256 MiB is kept and served, and Zenodo-hosted files open.
- **`rete stats` printed every statement as default-graph triples** (D3, #344);
  it now reports the default and named graphs apart.
- **`--entail` answers each entailed triple once** (C5, #345): counting
  OpenCitations works gave 508,044 where there are 258,268. Domain and range
  axioms now gate only the classes they concern (C6).
- **`FILTER(CONTAINS(…))` inside `GRAPH` returned no rows** on a text-indexed
  file (C3, #345, #348): the pushdown runs only where the index covers the
  active graph and predicate, decided from the header. Sub-`SELECT`s and
  `DESCRIBE … FROM` read the active graph too.
- **Planner** (C9, #345): a literal start no longer materializes a whole
  predicate, a small outside side probes per row, the size gates count rows
  (so the zstd level no longer changes plans), and `rete cost` no longer reads
  the whole file. A work's provenance history: 1.45 GiB → 19 MB.
- **The auto `temporal_extent` no longer reads ORCIDs, page numbers and titles
  as years** (D2, #346).

## [0.3.7] - 2026-10-28

**Where 0.3.7 is published: every channel, from the one `v0.3.7` tag.**
crates.io (`rete-core`, `rete-graph`, `rete-cli`, `rete-wasm`), PyPI and npm
(`rete-graph`), the GitHub release with its native archives, browser bundle,
Blender add-on, the Claude Desktop extension (`rete-0.3.7.mcpb`, and
`rete.mcpb` behind the `releases/latest/download/rete.mcpb` link) and the
Pyodide wheels, the container images on GHCR (`rete-cli`, `rete-relay`,
`rete-dev`), and the desktop File Explorer installers. It is the first release
cut the new way: no `py-v*` / `js-v*` tags, no follow-up PR, no manual upload.

What 0.3.7 changes on top of 0.3.6:

- **Behaviour change: SPARQL comparisons go by datatype, not by what a string
  looks like.** `=`, `!=`, `IN`, `<`…`>=`, `ORDER BY`, `MIN`/`MAX` and the
  arithmetic follow SPARQL 1.1 §17.3 and §15.1: `"01" = "1"` is false,
  `FILTER(?year > 2000)` over string years returns nothing (cast it:
  `xsd:integer(?year) > 2000`), and `ORDER BY` is a total order. The query
  warnings name the new cases. Details under Fixed.
- **The Claude Desktop extension no longer times out on long queries.** Every
  query runs as a job on a worker thread: a call answers within 40 s with the
  rows or a `job_id`, and `query_status`, `query_result` (every row, by cursor
  or saved to a CSV/TSV/JSON file) and `cancel_query` follow it. With
  `partition_by` a long extraction runs as chunks checkpointed on disk, and
  the same call resumes after a cancel, a crash or a restart; `keys_job` runs
  it for the entities an earlier job listed — the works citing a paper,
  listed in `crossref-citations`, then their details from `crossref` —
  without copying them into the query. The extension also queries RDF shared
  in the chat (`load_rdf`), and its instructions now say what a query costs
  and when and how to split one.
- **Node reads batched ranges in parallel** (npm `rete-graph`, and the
  extension that bundles it): listing the 4,758 works citing one paper on
  the 60 GB Crossref graph took 3.5–4.9 s instead of 23–35 s.
- **Split a query by one variable**, from the engine:
  `rete_core::partition_plan` / `eval_query_partitioned`, and in JS
  `Graph.partitionPlan()` and `queryRaw(q, { partition })`. The keys come
  from a `VALUES` list on the variable, else its cheapest constant pattern.
  `SparqlError` gains a `Partition` variant.
- **`--query-file <path>`** (or `-` for standard input) on every CLI command
  that takes a query, for queries past the OS argument limit.
- **Security:** `zstd` 0.14.3 / `zstd-safe` 8.2.0 / `zstd-sys` 2.1.2
  (RUSTSEC-2026-0391, -0395 to -0406, -0410), PyO3 0.30.1 in the Python
  client (RUSTSEC-2025-0020, RUSTSEC-2026-0177), `tokio` 1.54.1 in the File
  Explorer (RUSTSEC-2026-0386), and in the extension the MCP SDK 1.32.1,
  `body-parser` 2.4.0 and `zod` 4.6.7. Every lockfile is now audited in CI
  and nightly against one exception list.

### Added

- **The Claude Desktop extension runs queries as jobs, so a long one no
  longer times out or blocks everything else.** Claude gives up on a tool
  call after 60 s, and the engine's range reads are synchronous: a query on
  the extension's own thread froze it until the query ended, a client that
  had given up could not cancel it, and every later call — even a trivial
  one — queued behind it and timed out too. Asking for title, venue and year
  of the ~4,800 works citing one paper on the 60 GB Crossref graph did
  exactly this. Every query now runs on a worker thread (up to three at
  once). `sparql_query` waits up to 40 s and otherwise answers with a
  `job_id` while the query keeps running; new tools `start_query` (do not
  wait), `query_status` (wait up to 45 s; reads, bytes, elapsed; the first
  rows once done), `query_result` and `cancel_query`. The 200-row answer
  page now carries `next_cursor`: `query_result` pages through every row
  (up to 1000 a page) or writes all of them to a `.csv` / `.tsv` / `.json` /
  `.jsonl` / `.nt` file in a granted folder, never over an existing file —
  agents had been folding rows into one `GROUP_CONCAT` string to get past
  the cap. A client that cancels a `sparql_query` call stops its query.
- **The extension tells the model what a query costs.** Its instructions now
  explain that a published graph costs one network round trip per separate
  place a query touches — so per-entity details for thousands of scattered
  entities are expensive while a COUNT is cheap — how to follow a job, and
  how to split a large extraction into a cheap key list plus `VALUES`
  batches; they also ask the model to check in `dataset_schema` that the
  relation it needs is in the graph it is querying. `list_datasets` returns
  whole descriptions when a filter narrows it to three graphs or fewer: the
  caveat that matters most for a large graph ("keep queries selective") sat
  past the 320-character cut.
- **The Claude Desktop extension queries RDF shared in the chat.** Claude
  Desktop does not hand chat attachments to an extension, so a `.ttl` the
  user attached could not be queried at all — and the path the model sees for
  an upload (`/mnt/user-data/uploads/…`) is in Claude's own sandbox, not on
  the user's machine. The new `load_rdf` tool takes the file's text (Turtle,
  TriG, N-Triples, N-Quads; syntax from the file's extension), builds it into
  a graph held in memory, and every tool then takes it as dataset
  `chat:<name>` — with no folder granted. A file too long for one call goes
  in parts (`append`; a part that does not parse is refused and the graph
  keeps the parts before it); `path` reads an RDF file the user saved in a
  granted folder instead; `save_as` keeps the graph as a `.rete` there. The
  instructions tell the model to convert CSV / JSON / RDF/XML / JSON-LD to
  Turtle first, and to ask for a granted folder or a URL for a `.rete`, which
  is binary and cannot travel through the chat.
- **A long query can run as resumable chunks, split by one variable.** A job
  that ran for many minutes was lost when Claude Desktop restarted or the
  query was cancelled, and an agent splitting the work by hand into `VALUES`
  batches had to keep track of the batches itself. The engine now plans the
  split: `rete_core::partition_plan(rete, query, var)` refuses one that would
  change the answer, saying why — ASK or DESCRIBE, ORDER BY, an aggregate not
  grouped by the variable, a variable some solution may leave unbound — and
  writes the keys query from the one constant pattern on the variable with
  the smallest tiles (read off the tile directory). `eval_query_partitioned`
  runs one chunk, its keys seeded as `VALUES` where the pushdown turns each
  into an index lookup. Both are on the wasm graphs (`partition_plan`,
  `query_partition`) and in the JS client (`Graph.partitionPlan()`,
  `queryRaw(q, { partition: { var, keys } })`). The Claude Desktop extension
  drives them with `partition_by` on `sparql_query` / `start_query`: keys
  first, then chunks two at a time, each sized to take about 15 s, every
  finished chunk written to disk. Sending the same call again after a cancel,
  a crash or a restart carries on from the last finished chunk (a checkpoint
  made on other bytes is discarded); an identical call joins a running one.
  The instructions now say when to split and how to choose the variable.
  `SparqlError` gains a `Partition` variant for the refusals.
- **A split takes its keys from a `VALUES` list, or from an earlier job.**
  The citations of the Crossref graph moved to `crossref-citations.rete`, so
  "title and year of every work citing a paper" lists the works in one graph
  and asks the other for their details. With the works in a `VALUES ?work`
  list, the plan now lists the keys from that list as it stands (`keys_from:
  "values"`, no read) instead of evaluating the whole query once, and each
  chunk cuts the list down to its own keys. In the Claude Desktop extension,
  `keys_job: "<job_id>"` beside `partition_by` takes the keys from an earlier
  job's rows — the listing on the other graph — so the model never copies
  thousands of IRIs into a query. The plan's `keys_from_where` flag becomes
  `keys_from` (`"values"`, `"pattern"` or `"where"`).
- **`mcpb-test.yml`: the extension's stdio suites run on pull requests.**
  They ran only in the release workflow, so a change to `clients/mcpb`
  reached a tag unchecked. The new workflow builds the engine, the JS client
  and the bundle, runs the suites on Node 22 and on the Node 18 floor, and
  validates the manifest.

- **`--query-file <path>` on every CLI command that takes a query**, with
  `-` reading standard input: `sparql`, `sparql-url`, `federate` (in place of
  `--query`), `cost`, `progressive`, `cypher` and `manifest query`. The query
  used to be a command-line argument only, which the OS caps (128 KiB per
  argument on Linux, a 32,767-character command line on Windows), so a query
  with a large `VALUES` block failed before rete ran (OpenAIRE QA, E5). The
  file and the argument are mutually exclusive, and one of them is required:
  both or neither is a usage error (exit 2). The file must be UTF-8 (a
  leading byte-order mark is skipped); an unreadable or blank one is an error
  (exit 1). See `docs/cli.md`.

### Security

- **The 2026-10 zstd, tokio, zod and body-parser advisories are cleared.**
  `zstd` is 0.14.3 (was 0.13.3; the workspace requirement moves from `0.13` to
  `0.14`, no source change), with `zstd-safe` 8.2.0 (was 7.2.4) and `zstd-sys`
  2.1.2 (was 2.0.16), fixing RUSTSEC-2026-0391, RUSTSEC-2026-0395 to
  RUSTSEC-2026-0406 and RUSTSEC-2026-0410 in the workspace, Python, R, desktop
  explorer and fuzz lockfiles. `tokio` is 1.54.1 (was 1.53.1) in the desktop
  explorer, fixing RUSTSEC-2026-0386. The Claude Desktop extension resolves
  `body-parser` 2.4.0 (was 2.3.0, GHSA-27r3-jxmh-p828) and `zod` 4.6.7 (was
  4.4.3, GHSA-mrhx-c7xc-m3w5). No exceptions were added.
- **PyO3 0.30.1 in the Python client** (was 0.23.5), fixing RUSTSEC-2025-0020
  (possible buffer overflow in `PyString::from_object`) and RUSTSEC-2026-0177
  (missing `Sync` bound on `PyCFunction::new_closure` closures) in the PyPI
  and Pyodide wheels. The Python API is unchanged: same functions, same
  signatures, same 61 tests, abi3 wheels still cover CPython ≥ 3.9, and the
  module keeps declaring that it uses the GIL. Both Pyodide wheels (0.29 and
  314) build and answer queries.
- **The Claude Desktop extension's MCP SDK is 1.32.1** (was 1.29.0), with
  `qs`, `proxy-addr`, `fast-uri`, `ip-address`, `hono` and
  `@hono/node-server` moved to patched releases: 32 npm advisories in the
  extension's runtime dependency set, one critical (`proxy-addr` IP spoofing).
  The bundled server actually carried the SDK and `fast-uri` (through `ajv`);
  the rest belong to HTTP transports the stdio server does not bundle. The
  update is a lockfile refresh within the existing version ranges; the
  extension's stdio smoke suite passes and the bundle still runs on Node 18.
- **`fuzz/Cargo.lock` refreshed.** It still recorded `rete-core` 0.3.2 with
  `ruzstd` 0.7.3 (RUSTSEC-2026-0344, decompression bomb); cargo re-resolved it
  on every fuzz run, so the harness built the current engine, but the
  committed file described a dependency set nobody built.
- **Every lockfile is audited, in CI and nightly.** `cargo audit` used to see
  the workspace lockfile only. `scripts/audit_lockfiles.py` now audits the
  workspace, Python, R, Java (resolved fresh), File Explorer and fuzz
  lockfiles and, with `npm audit --omit=dev`, the npm packages that ship,
  against a single exception list, `lockfile-audit.toml`: each exception names
  one advisory and the lockfiles it applies to, with a reason and a review date
  at most a quarter away. Unlisted lockfiles, stale or expired exceptions and
  lockfiles out of step with their manifests fail the run. CI's `security` job
  runs it on lockfile and manifest changes and on the nightly schedule, and the
  crates.io publish gate (`scripts/publish_crates.sh`) runs the same script on
  the workspace lockfile instead of its own copy of the ignore list. The
  accepted exceptions: the two quick-xml findings (blocked on Oxigraph, as
  before), `paste` (unmaintained) in the R client, and the File Explorer's
  Linux GTK backend crates and `unic-*` tables (informational; the app ships
  for macOS and Windows only). See `docs/release.md#dependency-audit`.

### Changed

- **Remote and local queries in Node fetch batched reads in parallel.** The
  engine asks for some reads as a batch — the dictionary terms a result
  decodes, the tiles a join is about to probe — and offers a hook,
  `globalThis.reteReadMany`, to fetch such a batch concurrently. The
  playground has always installed one; the Node client did not, so under
  Node every range of a batch was its own blocking round trip. Its sync-fetch
  bridge now installs the hook: up to 16 ranges in flight, one wait for the
  whole batch, and the engine plans for that fan-out. On `crossref.rete`
  (60 GB) over a residential link, listing the 4,758 works citing one paper
  took 3.5–4.9 s instead of 23–35 s, and title/venue/year for 100 of them
  19–25 s instead of 46–65 s (two cold runs), with identical rows. This
  reaches the npm package and the Claude
  Desktop extension, which bundles it. A batch with any range that is not a
  206 at the requested offset comes back `null` and the engine re-reads it
  sequentially, as before. The hook is installed only with the bridge's own
  XHR (never over a caller-supplied one), and
  `globalThis.reteReadMany = null` before the first `open()` opts out.
- **One `vX.Y.Z` tag releases every channel.** The same tag that builds the
  GitHub release and publishes the crates now also publishes `rete-graph` to
  PyPI (`python-client-publish.yml`) and npm (`js-client-publish.yml`) and the
  container images; the separate `py-v*` and `js-v*` tags are retired (the old
  ones stay as history). The release no longer has a tag order: the relay
  image and the Blender add-on used to `pip install rete-graph` from PyPI while
  they were built, so `v*` had to wait for the `py-v*` upload and for a second
  PR raising the PyPI floors. Both now use wheels built in their own run from
  the tagged commit, by a new reusable `python-wheels.yml` that also builds the
  PyPI wheels, and their builds fail unless the engine they carry is the tag's
  version. `relay-test.yml` and the Docker PR check build the relay the same
  way, on the PR's own wheel. A release is now one PR
  (`scripts/sync_versions.py --set X.Y.Z` stamps the floors and the Binder pin
  too; `--set-published` is gone), its merge, and the tag. Every workflow the
  tag starts first runs `sync_versions.py --check-tag`, so a tag that does not
  match every channel's version publishes nowhere, and `--check` now requires
  every client to carry the engine version exactly rather than its
  `MAJOR.MINOR`. The `pypi` and `npm` GitHub environments admit `v*` tags only,
  like `crates-io`. The trusted-publisher entries on PyPI and npm are
  unchanged: they name the workflow files and environments, which keep their
  names. See `docs/release.md`.
- **The Pyodide 0.29 wheel ships with the GitHub release; a release has no
  manual step left.** `python-client-publish.yml` attaches the two
  `pyemscripten_*` wheels and the copy retagged `pyodide_2025_0_wasm32` for
  Pyodide 0.29 (whose installer predates PEP 783 and cannot use the PyPI
  wheels) to the tag's GitHub release, waiting for release.yml's draft the way
  the File Explorer builders do. `scripts/publish_pyodide_wheel.sh`, which
  uploaded the retagged copy to `data.graphplaza.com/wheels/` by hand after
  each release, is gone, and so is the versioned URL `sync_versions.py`
  stamped into `docs/python.md`. The bucket copies stay, frozen at 0.3.6.
  GitHub serves release assets without CORS headers, so a notebook cannot
  install one by URL: `docs/python.md` now says to download the wheel, upload
  it into JupyterLite and `%pip install emfs:./<file>.whl`. The new assets are
  not in `SHA256SUMS` or the attestations (`docs/release.md`).
- **crates.io publishing needs no manual approval.** The `crates-io` GitHub
  environment no longer has a required reviewer: a `v*` tag publishes the
  crates as soon as the release is assembled. It still admits `v*` tags only,
  authenticates through trusted publishing, and stops on the publish-time
  `cargo audit` / `cargo deny` gate (`docs/release.md`).
- **npm publishing is tag-only and publishes the tarball it tested.**
  `js-client-publish.yml` now has a `build` job (tag/version check, wasm build,
  tests, `npm pack`, `npm publish --dry-run` on tags) and a `publish` job that
  uploads that tarball with `--provenance`, only for a pushed release tag; a
  manual `workflow_dispatch` run used to publish from whatever branch it was
  started on and is now a dry run. npm is pinned to the 12.x major with a
  check for the 11.5.1 trusted-publishing floor. Authentication is unchanged:
  `rete-graph` has been published through npm trusted publishing (GitHub
  OIDC, no token) since 0.2.0; the "npm tokens that bypass 2FA are being
  restricted" notice in the 0.3.6 log is npm's announcement to all publishers
  and does not apply to that path. `docs/release.md` now lists how each
  registry authenticates.

### Fixed

- **SPARQL: comparisons go by datatype, not by what a string looks like.
  This changes query results.** rete compared any two terms numerically when
  both texts parsed as numbers and by their token text otherwise. So the
  plain strings `"01" = "1"`, `"1.0" = "1"`, `"1e3" = "1000"` and
  `"inf" = "Infinity"` were true, `"NaN" = "NaN"` was false (`"NaN"` read as
  a float NaN), `?year > 2000` compared a string year with a number, and
  `ORDER BY` put literals before IRIs and a string after the longer strings
  it prefixes (`"Retired and archived"` before `"Retired"`). Found by the
  OpenAIRE output QA (`e_nan_cmp.rq`). Now, as SPARQL 1.1 §17.3 maps each
  operator by the operands' datatypes:
  - `=` / `!=` / `IN`: numbers by value with type promotion
    (`"1"^^xsd:integer = "1.0"^^xsd:decimal`, `"01"^^xsd:integer = 1`;
    integers and decimals exactly, a NaN equal to nothing); simple literals
    and `xsd:string` by code point; booleans, the XSD date/time types and
    durations by value; language-tagged literals by text and tag, tags
    case-insensitively (`"a"@EN = "a"@en`). A string never equals a number.
    Two different literals of a datatype rete does not know, or ill-typed
    ones (`"abc"^^xsd:integer`), are a type error (RDFterm-equal), as is a
    zoned and an unzoned date/time less than 14 hours apart.
  - `<` `>` `<=` `>=`: defined for the same pairs; anything else (a string
    and a number, two IRIs) is a type error, which drops the row in a
    FILTER. A NaN compares false.
  - `ORDER BY`, `MIN`, `MAX`: unbound, blank nodes, IRIs, literals, quoted
    triples (§15.1); among literals text first (strings, tagged and unknown
    literals together, by text), then numbers by value, booleans, date/time
    values and durations. It is now a total order.
  - `SUM`, `AVG`, `+ - * /`, `ABS` / `CEIL` / `FLOOR` / `ROUND` and the
    `SUBSTR` positions take numeric-typed literals only: a string is a type
    error whatever its text, and the derived types (`xsd:int`, …) now count.

  **Check queries that compare strings with numbers.** `FILTER(?year > 2000)`
  over string years now returns nothing; cast (`xsd:integer(?year) > 2000`)
  or compare text on both sides. The query warnings say so:
  `incomparable` (a type error: the operator is not defined for the pair) and
  a `string-vs-number` hint for an `=` that is false only because a string's
  text spells the number (`"2020" = 2020`). The Claude Desktop extension
  words the new kind. `sameTerm`, joins, `DISTINCT` and `GROUP BY` are
  unchanged: they compare terms, not values.

  W3C SPARQL 1.1: 239 / 312, unchanged. SPARQL 1.0 suite (not gated, CI
  harness): 111 → 121, newly passing `open-world` `date-2`, `date-3`,
  `open-cmp-01/02`, `open-eq-04/06/08/10/11/12`; none newly failing. A new
  Oxigraph differential (`comparison_matrix_agrees_with_oxigraph`, 30
  queries, every value compared whole) agrees; where Oxigraph departs from
  the spec rete follows the spec (`NaN < 1` false, `false < true` true,
  `<a> <= <a>` an error, the zoned/unzoned date pair an error), listed in
  `docs/sparql.md#compare`.

  Measured on the same files with the old and the new binary: the DataCite
  QA battery, 64 of 64 answers unchanged. The OpenAIRE output QA, 192
  queries: four answers change — the repro, two self-joins that counted 7
  agents named "Nan" as different from themselves, and one dataset titled
  "nan" — and `a_years` changes order on three shards, because years of
  fewer than four digits are not valid `xsd:gYear`s and now sort as text,
  before the valid years. Published queries (276 playground examples and
  181 dataset-card starter queries, run on the live files): one example
  broke and is fixed — the `bcul` "Treasures" example filtered
  `FILTER(?date > 1450)` on `xsd:gYear` dates and now compares
  `"1450"^^xsd:gYear`, with the same 50 rows; 3 examples' `ORDER BY …
  LIMIT` window and 9 examples' order move because strings sort by their
  text rather than their N-Triples token (a string before its own
  extensions, an embedded `"` by its code point); 11 temporal-extent card
  starters (`MIN`/`MAX`) and one bounding box change and 15 histogram
  starters change order, all over values that are not of one comparable
  type — strings that hold numbers, ill-typed years, IRIs mixed with numbers
  (IRIs now sort first, §15.1); and three histogram starters (`vidy`,
  `bne`, `wikidata-xxl` shard 3) that panicked with "comparison function
  does not correctly implement a total order" now answer. 409 of the 457
  answer exactly as before; 5 could not be compared within a 900 s / 8 GB
  limit on either binary (`gharchive`, `deps-dev`, the federated
  `openaire-2021`; the two `openaire-2021` ones answer the same on the
  shard that holds their data). Cards are written at build time, so a
  published card changes only when its file is rebuilt.

## [0.3.6] - 2026-10-21

**Where 0.3.6 is published: every channel.** crates.io (`rete-core`,
`rete-graph`, `rete-cli`, `rete-wasm`), PyPI and npm (`rete-graph`), the
GitHub release with its native archives, browser bundle, Blender add-on and
the Claude Desktop extension (`rete-0.3.6.mcpb`, and `rete.mcpb` behind the
`releases/latest/download/rete.mcpb` link), the container images on GHCR
(`rete-cli`, `rete-relay`, `rete-dev`), the Pyodide fallback wheel, and the
desktop File Explorer installers. The extension is no longer uploaded to the
bucket; the copies there stay at 0.3.5.

What 0.3.6 changes on top of 0.3.5:

- **Behaviour change: property-path alternatives and sequences keep their
  duplicates.** `?s (:a|:b) ?o` and a sequence inside an alternative now
  return one solution per matching path, as SPARQL 1.1 §18.4 defines them,
  where 0.3.5 returned each pair once. Counts over such paths can go up
  (DataCite: 8,897 → 8,929 for `?s (dcite:cites|dcite:references) <doi>`);
  add `DISTINCT` to count nodes rather than paths. `*`, `+`, `?` and
  negated property sets are unchanged. Details below.
- **SPARQL runs under a memory budget.** `rete sparql` and `rete sparql-url`
  take `--memory-budget-mb` (default 4096, `0` = unlimited), and
  `Rete::open_ranged_lazy` applies the same default, so the Python, R and
  Java clients and the relay are bounded too. `rete verify` streams the file
  instead of reading it whole.
- **Join planning follows the data's size.** Lazy opens estimate each
  pattern from the tile directory and pick the join order and method from
  it; DataCite queries that ran out of memory at 16 GB now answer in seconds.
- **`COUNT(DISTINCT …)` is exact and bounded,** spilling sorted runs to
  `TMPDIR` past the budget.
- **The Claude Desktop extension downloads from GitHub releases**
  (`https://github.com/caviri/rete/releases/latest/download/rete.mcpb`).
- **Security: the TLS certificate checks are patched.** `rustls-webpki`
  0.103.16 (RUSTSEC-2026-0382) and `webpki-roots` 1.0.10
  (RUSTSEC-2026-0381). These advisories are what kept 0.3.5 off crates.io,
  which goes from 0.3.4 straight to 0.3.6. Details below.

Repository-only changes in this release, with no effect on the published
packages: the DataCite converter keeps one identity per registered DOI and
guards its build (#312), and the dataset pipelines under `scripts/` moved to
a separate dataset repository (#313).

### Security

- **`rustls-webpki` 0.103.16 and `webpki-roots` 1.0.10** (were 0.103.15 and
  1.0.7–1.0.9 across the workspace, Python, R and File Explorer lockfiles),
  fixing RUSTSEC-2026-0382 (certificate verification could accept distrusted
  intermediates) and RUSTSEC-2026-0381 (the bundled roots trusted distrusted
  emSign intermediates) in the TLS stack behind remote reads over HTTPS. The
  browser engine does not link either crate.

### Changed

- **The Claude Desktop extension downloads from GitHub releases.** Every `v*`
  release attaches the bundle as `rete-<version>.mcpb` and, same bytes, as
  `rete.mcpb`, both in `SHA256SUMS` and both attested, so
  `https://github.com/caviri/rete/releases/latest/download/rete.mcpb` always
  serves the Latest release's build. The README, `docs/agents.md` and
  `clients/mcpb/README.md` link there. `clients/mcpb/publish.sh`, the manual
  R2 upload, is removed and is no longer a release step; the objects under
  `https://data.graphplaza.com/mcpb/` are left in place, frozen at 0.3.5, so
  existing links keep working.

### Fixed

- **Property-path alternatives keep SPARQL's duplicates.** `?s (:a|:b) ?o`
  is the union of the two branches (SPARQL 1.1 §18.4), so a pair both
  predicates connect is two solutions; rete evaluated every path as a set and
  returned it once. A sequence nested inside an alternative (`(:a/:b)|:c`) was
  deduplicated the same way. Both now keep their multiplicities; `*`, `+`,
  `?` and negated property sets stay sets, as the spec defines them. On
  DataCite `?s (dcite:cites|dcite:references) <doi>` now counts 8,929 — the
  1,218 `cites` plus 7,711 `references` of the equivalent `UNION` — instead of
  8,897 (32 records state both). Use `SELECT DISTINCT` to count nodes rather
  than paths.
- **`COUNT(DISTINCT …)` is bounded and exact.** It kept every distinct value
  in an ordered set (about 40 bytes each), so `COUNT(DISTINCT ?r)` over the
  610 M PID relations of DataCite ran out of memory at 16 GB. Distinct values
  are now a sorted, deduplicated buffer of dictionary ids (8 bytes each); past
  an eighth of the memory budget (512 MiB by default, `Rete::spill_threshold`)
  it is written to `TMPDIR` as sorted delta-encoded runs and counted by
  merging them. That query now returns 609,765,497 (the card's count of
  `dcite:PidRelation`) in 47 s at 1.5 GB peak RSS, and the ten
  `COUNT(DISTINCT ?s)` invariant checks drop from 3.5–5.3 GB to 1.3–1.5 GB,
  with identical answers. A resident open spills at the same threshold when
  the command has a budget (`rete sparql` always does); the browser engine
  never spills.
- **Join order and join method follow the data's size.** Without a resident
  pyramid (every lazy open, every file built with `--memory-budget-mb`) the
  planner ordered patterns by how many constants they had and pushed
  `?s a :Class` to the end, so on DataCite `?s a dcite:Service ;
  dcite:publicationYear ?y` started from the 109 M years and ran out of memory
  at 16 GB, although there are 517 services. The planner now estimates each
  pattern from the tile directory (tiles routed × triples per tile; no read,
  and per class), looks a pattern up per row when the rows found so far are
  at least 16 times fewer than the pattern (a bound subject becomes an SPO
  range read), streams the whole join when even the most selective pattern is
  large (per-row lookups, small patterns hashed, two large subject-sharing
  patterns merge-joined), and lands sub-select rows as dictionary ids instead
  of strings. On DataCite: the class × predicate joins run in 1.1–56 s within
  4.5 GB (were out of memory), `?r dcite:relationSubject <doi> . ?r ?p ?o` in
  0.9 s (was out of memory, then 968 s), the bound-subject chains `e_join_a`/
  `e_join_b` in 0.9 s (were 32 and 54 s), `?s dcite:doi ?d . ?s
  dcite:fromSnapshot ?x` in 17 s at 1.1 GB (was out of memory). Results are
  unchanged, except that a `LIMIT` without `ORDER BY` may return a different
  (equally valid) page.
- **`rete sparql` and every lazily-opened file now run under a memory
  budget.** The dictionary chunk cache, the index tile cache and the raw block
  cache of a lazy open were unbounded on every query path (only `rete export`
  capped them), so a whole-graph scan kept everything it touched: on the 49 GB,
  9.53 B-triple DataCite file `GROUP BY ?p` was killed at 16 GB and a
  `CONTAINS` over every title peaked at 15.1 GB. `rete sparql` and
  `rete sparql-url` take `--memory-budget-mb N` (default 4096, `0` =
  unlimited) with the same split as `rete export`, and
  `Rete::open_ranged_lazy` applies the 4096 MiB default itself, so the Python,
  R and Java clients and the relay are bounded too (not the browser engine).
  The per-tile group directories that point lookups build now live in the tile
  cache and are evicted with their tile; they used to stay resident forever
  and could outgrow the tiles. The per-query term and number memos are capped
  at 64 MiB each. A local file goes to the lazy reader once it is larger than
  a quarter of the budget (1 GiB at the default, as before). Answers are
  unchanged (75 DataCite QA queries, 36 queries on three smaller files and
  the W3C suite compared). On DataCite, `GROUP BY ?p` now completes (876 s,
  1.1 GB peak RSS), the `CONTAINS` count peaks at 4.0 GB instead of 15.1 GB,
  and `?r dcite:relationSubject <doi> . ?r ?p ?o` completes in 1.1 GB, though
  it still scans the whole graph until the join planner is fixed. See "Memory
  budget" in `docs/sparql.md` for what the budget does not cover.
- **`rete verify` streams.** It read the whole file into memory, so a 49 GB
  file could not be verified in a capped container; it now hashes the sections
  in 8 MiB reads (`rete_core::verify_ranged`).

## [0.3.5] - 2026-10-16

**Where 0.3.5 is published: every channel.** crates.io (`rete-core`,
`rete-graph`, `rete-cli`, `rete-wasm`), PyPI and npm (`rete-graph`), the
GitHub release with its native archives, browser bundle, Blender add-on and
`.mcpb`, the container images on GHCR (`rete-cli`, `rete-relay`, `rete-dev`),
the Claude Desktop extension on the bucket (`rete-0.3.5.mcpb` and the
`rete.mcpb` link), the Pyodide fallback wheel, and the desktop File Explorer
installers.

**Not published to crates.io:** the publish-time security gate blocked it on
RUSTSEC-2026-0381/0382 (advisories published after the tag), fixed in 0.3.6.
crates.io goes from 0.3.4 to 0.3.6.

What 0.3.5 changes on top of 0.3.4:

- **`rete export` keeps peak RSS within `--memory-budget-mb`** (plus about
  0.4 GB). The native CLI now uses jemalloc, the caches count what the
  allocator really hands out, the open's chunk and tile directories are
  counted against the budget, and 1/32 of it is held back for transient
  reads. Output is byte-identical to 0.3.4; a given budget buys less cache,
  so the same number can be slower on very large files. Details below.
- **One GitHub release per tag, marked Latest, with these notes.** This is
  the first release cut by the fixed `release.yml`: a single release for the
  `v0.3.5` tag that holds both the CLI and the File Explorer assets, a
  prerelease only for `-rc`/`-alpha`/`-beta` tags, its body taken from this
  section, and the crates.io receipt attached.
- **Security: the wasm engine's zstd decoder and the TLS stack are patched.**
  `ruzstd` 0.9.1 (RUSTSEC-2026-0344, a decompression bomb on the decode path
  the browser/Node engine uses for every compressed section) and `rustls`
  0.23.46 (RUSTSEC-2026-0346 to -0349). Details below.
- **Java client versions follow the release.** The Java POMs and FFI crate
  are now in the lockstep gate and are stamped 0.3.5 with everything else.

Repository-only changes in this release, with no effect on the published
packages: the scholar export driver (`scripts/export_scholar_nquads.sh`)
charges the `.nq.gz` at a measured 2.25× the `.rete`, watches free disk while
an export runs, and reads its `state.tsv` without shifting empty fields
(#298); the five rebuilt openaire-2021 shards are locked in
`web/datasets.lock.json` (#299).

### Security

- **The pure-Rust zstd decoder is `ruzstd` 0.9.1** (was 0.7.3), fixing
  RUSTSEC-2026-0344: a tiny crafted frame could exhaust memory. This is the
  decoder the browser/Node engine (`rete-wasm`, npm `rete-graph`, the
  playground) uses for every compressed `.rete` section it reads, including
  remote files; native builds decode through the C `zstd` library and were
  not affected.
- **`rustls` 0.23.46** (was 0.23.42–0.23.45 across the lockfiles), fixing
  RUSTSEC-2026-0346 to -0349 in the TLS stack behind remote reads over HTTPS.

### Fixed

- **Release automation: one GitHub release per `v*` tag, and the Latest badge
  moves again.** `release.yml` marked every 0.x release a prerelease, so
  GitHub's Latest badge stayed on v0.3.0 (an empty, hand-made release) through
  0.3.4; only a semver prerelease (`-rc.1`, `-alpha`, …) is a prerelease now,
  and a final release is published with `make_latest` set. `release.yml` and
  `desktop-release.yml` both built for `v*` tags and both created a release —
  v0.3.4 got two. `release.yml` now owns it: it creates a draft right after the
  version check, `desktop-release.yml` waits for that draft and uploads into
  it, and `release.yml` publishes it once its assets are attached. Lookups list
  releases with drafts included, so re-running either workflow reuses the
  release instead of duplicating it. The logic lives in
  `scripts/github_release.py`, tested against a fake `gh`.
- **The release body is this changelog's section for the tagged version**,
  not the static `docs/release.md` that still announced "Rete 0.3.0". A tag
  whose `## [X.Y.Z]` section is missing fails before anything is published.
  `docs/release.md` is now the release guide and documents the flow.
- **Java client versions are in the lockstep gate.** `scripts/sync_versions.py`
  did not know about `clients/java`, which stayed at 0.3.0 through three engine
  releases. It now checks and stamps the parent POM, both module POMs, the wasm
  FFI crate and the engine-version test, and requires them to agree exactly;
  they are at 0.3.5.
- **`rete export` stays within `--memory-budget-mb` on large files.** The
  caches the budget caps did stay within it, but peak RSS did not: on the
  14.75 GiB openaire-2021-relation at the default 4096 MB it reached 7.2 GB
  (1.76×), and 5.1–8.2 GB on other scholar files. The live heap never left
  ~4.3 GB; glibc kept ~2.8 GB of freed memory it could not hand back, and 88 MB
  of chunk and tile directories sat outside every cap. Now:
  - the CLI uses jemalloc (non-MSVC targets, pinned `tikv-jemallocator`
    0.6.1, +0.46 MB to the binary), tuned to return freed pages within
    300 ms from a background thread;
  - the caches charge each body what the allocator really gives it (a chunk
    just over 64 KiB takes 80 KiB), not its length;
  - the open's fixed directories (`Rete::fixed_overhead`) are subtracted from
    the dictionary's share, and N/32 (at most 128 MiB) is held back for the
    window and in-flight reads;
  - a bounded export prefetches at most 64 dictionary chunks per read instead
    of a whole window's worth at once.

  Peak RSS on openaire-2021-relation: 1422 MB at 1024, 4352 MB at 4096 and
  8452 MB at 8192 (0.3.4: 7256 MB at 4096); on datacite (9.8 G quads) 8248 MB
  at 8192, where 0.3.4 peaked at 16.7 GB. The dump is byte-identical at every
  budget and to 0.3.4. A budget now buys less cache than it used to, so the
  same number is slower on a file whose decoded dictionary dwarfs it:
  openaire-2021-relation takes 10 345 s at 4096 against 7 811 s on 0.3.4, and
  5.4 h at 1024; at equal peak RSS (8192 now, 4096 before) it is 3.8× faster.
  `RETE_MEM_TRACE=<seconds>` prints RSS against the caches during an export;
  `scripts/export_memory_profile.sh` is the full-size measurement. What the
  budget bounds, and the floor it keeps, is in [the CLI reference](docs/cli.md).

## [0.3.4] - 2026-10-11

**Where 0.3.4 is published: every channel.** crates.io (`rete-core`,
`rete-graph`, `rete-cli`, `rete-wasm`), PyPI and npm (`rete-graph`), the
GitHub release with its native archives, browser bundle, Blender add-on and
`.mcpb`, the container images on GHCR (`rete-cli`, `rete-relay`, `rete-dev`),
the Claude Desktop extension on the bucket (`rete-0.3.4.mcpb` and the
`rete.mcpb` link), the Pyodide fallback wheel, and the desktop File Explorer
installers.

**For crates.io, npm, the GitHub release and the container images, 0.3.4 is
the first release since 0.3.2 (2026-08-01).** 0.3.3 went to PyPI and the
Claude Desktop extension only, so on those channels this release carries
everything in [0.3.3](#033---2026-10-09) as well as the fix below. It is also
the first workspace release that ships the desktop File Explorer beside it;
until now it was only available as `explorer-v0.3.0-rc*` drafts.

What 0.3.4 adds on top of 0.3.3, for every channel:

- **`build` always terminates.** The Louvain step of the schema pyramid could
  loop forever on some graphs, so `rete build`, the browser/Node `build()` and
  every client that builds in memory never returned. The move test is now
  exact and each level has a pass cap. Pyramids can change on graphs that used
  to converge through a tie move; none of 21 real datasets did. Details below.
- **The relay** (`rete-relay` image and the HF Space) writes quoted triples in
  CONSTRUCT/DESCRIBE answers as the RDF 1.2 triple term `<<( s p o )>>` on
  `/api`, `/sparql` and `/mcp` (`quoted_triple_syntax: "rdf-star"` returns
  `<<s p o>>`; a quoted triple in subject position is refused by name), and
  returns the engine's FILTER type-error warnings on every plane (a `warnings`
  member, and an `X-Rete-Warnings` header on `/sparql`). It has its first
  test suite, run in the relay image. (#294)

What reaches crates.io, npm, the GitHub release and the images for the first
time, from 0.3.3 (the full list is in the 0.3.3 section):

- **SPARQL results change in two places.** Expression errors propagate as
  SPARQL 1.1 specifies, so `FILTER(!CONTAINS(?iri, "x"))` no longer keeps rows
  that Oxigraph and Jena drop, and boolean built-ins have a value outside
  FILTER. String functions read the whole literal, not up to its first
  embedded quote. A correlated zero-length property path returns only terms in
  the graph.
- **FILTER type errors are reported, not silent**: `rete sparql`, `rete serve`,
  Python's `Graph.last_warnings()` and, on npm for the first time, the
  JavaScript client's `lastWarnings()`.
- **RDF 1.2 quoted triples.** Exports write `<<( s p o )>>` by default;
  `rete build` and the clients read both surfaces, including RDF 1.2
  Turtle/TriG. The JavaScript client's N-Quads writers write RDF 1.2 too.
- **Export** runs in bounded memory (`--memory-budget-mb`), with streaming
  Turtle and TriG writers, `--compress zstd|gzip` and `--format hdt`.
- **Format and cards.** The three merge-join permutations are optional
  (`--permutations 3`), Dataset Card derivation moved into `rete-core`, and
  the card says whether a file holds quoted triples.

### Fixed

- **`build` no longer loops forever in the Louvain pyramid step.** On some
  graphs, `rete build`, the browser/Node `build()` and every client that builds
  in memory never returned: `pyramid::louvain_one_level` spun at 100% CPU
  inside one synchronous call. Reported by the Jev Games consumer of
  `rete-graph` 0.3.2 (a 145-triple game position); the smallest graph found
  has 15 triples. The cause was that a node moved when its modularity gain
  `k_{i,c} − Σ_c·k_i/2m` was strictly greater in floating point, and division
  by `2m` is inexact unless `2m` is a power of two. Two exactly equal gains
  could round one ulp apart, so two nodes swapped communities on a gain of
  zero, pass after pass. There was no pass limit. The move test is now exact:
  it compares `k_{i,c}·2m − Σ_c·k_i`, which are integers because every weight
  rete builds is a triple count. They are compared in `f64` while
  `(2m)² ≤ 2^53` (up to about 47 million projected edges) and in `i128` beyond.
  Non-integer weights can only come from callers of the public
  `Graph::from_edges`, and for those a move must beat a rounding-error bound.
  Each level is also capped at `MAX_LOUVAIN_PASSES` (2000) local-moving passes
  as a backstop. Reaching the cap returns the current partition and does not
  panic. On 200 million random graphs (3–200 triples) the old code looped on
  375 and the new code on none. On 300 million smaller ones (3–26 triples) the
  counts were 86 and none. No level came near the cap: the most passes a level
  needed was 24 on random graphs, and 186 on 21 real datasets of up to 11.7
  million triples. Tests: `crates/rete-core/tests/louvain_termination.rs`
  and, through the built JS package, `clients/js/test/louvain.test.mjs`.

  **Pyramids can change (result-changing for the pyramid section only).**
  The old code also moved nodes on exact ties that happened to round in favour
  of the move. Those moves gained nothing, and the new code does not make
  them, so a graph that used to converge after such a move now gets a
  different partition. On the random corpus, 0.77% of the graphs that
  converged before got a different dendrogram. Every one of them traced to such a
  tie move, and none to any other disagreement between the float test and the
  exact one. Modularity moves both ways: among the 200 million graphs, the
  coarsest level of a changed dendrogram scored higher with the new code
  491,347 times, lower 604,564 times and the same 446,892 times, by −0.0005
  on average. **None of 21 real datasets changed.** Old and new `rete build`
  wrote byte-identical files for 14 of them, from 170 to 4.6 million
  triples, and the dendrogram was identical for 7 more of up to 11.7 million.
  Build time is unchanged (for example, davidrumsey with 4.6 M triples took
  28.8 s before and 27.2 s after).
  Ties still resolve to the smallest community id, so a build stays
  byte-reproducible across runs and between native and wasm.

## [0.3.3] - 2026-10-09

**Where 0.3.3 is published: PyPI (`rete-graph` 0.3.3) and the Claude Desktop
extension (`rete-0.3.3.mcpb`, and the `rete.mcpb` "current build" link) only.**
It is **not** published to crates.io or npm, and there is no GitHub release or
container image for it: `rete-core` / `rete-cli` / `rete-wasm` / `rete-graph`
on crates.io and `rete-graph` on npm stay at 0.3.2. The workspace and every
client manifest say 0.3.3, so a build from source reports 0.3.3. The JavaScript
changes below (`lastWarnings()`, the RDF 1.2 N-Quads writers) reach users only
through the extension, which bundles the JS client, until an npm release.

This is the first release since 0.3.2 (2026-08-01). The engine changes below
all reach Python (the wheel embeds the engine) and the extension (it embeds the
same engine compiled to wasm). The ones that matter most:

- **SPARQL results change in two places.** Expression errors now propagate as
  SPARQL 1.1 specifies, so `FILTER(!CONTAINS(?iri, "x"))` no longer keeps rows
  that Oxigraph and Jena drop. And boolean built-ins (`CONTAINS`, `isIRI`,
  `REGEX`, …) now have a value outside FILTER, where they used to be unbound.
  String functions read the whole literal, not up to its first embedded quote.
  A correlated zero-length property path returns only terms in the graph.
- **FILTER type errors are reported, not silent.** `CONTAINS` on an IRI,
  `STRSTARTS` on a number, a failed numeric cast or comparison, `LANG` /
  `DATATYPE` on the wrong kind of term, and similar errors are counted and
  explained with a hint. `rete sparql` and `rete serve` show them. Python
  gets `Graph.last_warnings()`, and the extension's `sparql_query` states them
  in words the agent reads. Results are unchanged.
- **RDF 1.2 quoted triples.** Exports write the RDF 1.2 triple term
  `<<( s p o )>>` by default, so a dump with quoted triples loads in current
  parsers. `rete build` and the clients read both surfaces, including RDF 1.2
  Turtle/TriG. Python's `to_nquads()` and the browser engine's CONSTRUCT
  writers write RDF 1.2 too.
- **Export.** It runs in bounded memory (`--memory-budget-mb`), and gains
  streaming Turtle and TriG writers, `--compress zstd|gzip` and
  `--format hdt`. IRI validity is decided by an RFC 3987 parser.
- **Format and cards.** The three merge-join permutations are optional
  (`--permutations 3`). Dataset Card derivation moved into `rete-core`, and
  the card says whether a file holds quoted triples.

The full list follows.

### Added

- **SPARQL: warnings for FILTER type errors that used to be silent.**
  `CONTAINS(?iri, "x")`, `STRSTARTS(?year, "15")` on an `xsd:integer`,
  `REGEX` on an IRI, and `CONTAINS(?l, "x"@fr)` against an `@en` label are
  SPARQL type errors. FILTER treats them as false, so the query returned no
  rows and gave no reason, and an agent took that to mean "CONTAINS is
  unsupported". Results are unchanged, since the spec requires this and
  Oxigraph and Jena behave the same way. Each such error is now counted per
  function, argument and kind (IRI, number, typed literal, language mismatch,
  unbound, invalid regex, not a dateTime) and reported with one sample and a
  hint ("wrap it in STR()"). An empty result whose constant needle never
  matched on case also gets a hint that string matching is case-sensitive,
  clearly marked as a hint.
  `rete sparql` / `rete sparql-url` print the warnings to stderr, and `--json`
  gains a `warnings` array. In Rust, use `rete_core::eval_query_with_warnings`.
  Queries without errors do no extra work. An extension-function IRI that rete
  doesn't implement now names the IRI in its error. See
  [SPARQL: type errors and query warnings](docs/sparql.md#warnings).

- **SPARQL warnings cover more silent errors, and show where results are
  read.** Besides the string, regex, hash and date/time functions, a
  warning now names:
  - `ABS` / `CEIL` / `FLOOR` / `ROUND` given something that is not a number;
  - `+ - * /` given a non-numeric operand, and division by zero;
  - a comparison (`=`, `<`, …) or `IN` whose operand is unbound, the
    usual result of an `OPTIONAL` that did not match. Comparison semantics
    are unchanged: only cases that already raised an error are reported;
  - `LANG` / `DATATYPE` on an IRI or blank node;
  - `STRDT` / `STRLANG` on a literal that is not simple, and an `STRDT`
    datatype that is not an IRI.

  Operators are reported by their spelling (`function: "/"`, argument 1
  = left operand) and four new `argKind` values (`string`,
  `language-tagged`, `invalid-number`, `division-by-zero`) describe them.
  Results are unchanged. The **playground** shows the warnings above the
  result and counts them in the run summary. **`rete serve`** returns them
  in `Rete-Warnings` (JSON) and `Rete-Warning-Count` response headers, so
  the body stays standard SPARQL JSON / N-Triples.

- **Python: the same warnings.** `Graph.last_warnings()` returns the warnings
  from the most recent `query()` / `query_raw()` / `query_df()` (`[]` when
  there are none), and `query_raw()` carries them as an optional `warnings`
  key. Results are unchanged.

- **JavaScript / browser engine: the same warnings.** `graph.lastWarnings()`
  returns the warnings from the most recent `query()` / `queryRaw()` on that
  graph (`[]` when there are none), for every result form including ASK. The
  rows themselves are unchanged. The engine's JSON envelope carries them as an
  optional `warnings` member, so an envelope with no warnings is byte-identical
  to before. Typed as `QueryWarning` in `index.d.ts`.

- **Claude Desktop extension: `sparql_query` says why a FILTER came back
  empty.** The JSON result carries `warnings`, and a second text block states
  them in plain words for the model, e.g. `0 rows. 1 FILTER type error:
  CONTAINS received an IRI as argument 1 (1 row) — wrap it in STR() to match
  the IRI's text.` The server's agent guidance gains one note: CONTAINS /
  STRSTARTS / REGEX need strings, so wrap an IRI or a number in STR().

### Fixed

- **Browser engine and file explorer: quoted triples in RDF 1.2 form, as
  `rete export` writes them.** A CONSTRUCT result requested as Turtle wrote
  the stored RDF-star token `<<s p o>>`. Current Turtle 1.2 parsers read that
  as a *reifier*, a different graph. It is now the triple term
  `<<( s p o )>>`. `"ttl;quotedTripleSyntax=rdf-star"` keeps the old
  spelling, the counterpart of `--quoted-triple-syntax rdf-star`. A
  subject-position quoted triple, which RDF 1.2 cannot express, is refused
  by name. JSON-LD wrote a quoted triple as an `@id` and now refuses, as
  `rete export --format jsonld` does. The file explorer's N-Triples extract
  (shared by the browser explorer and the desktop app) follows the same
  rules, with an `extract(…, { quotedTripleSyntax })` option. Graphs with no
  quoted triple are written byte-for-byte as before.

- **SPARQL: a zero-length path no longer returns a term the graph does not
  have.** `SELECT * WHERE { VALUES ?v { 1 } ?v <p>? ?v }` answered `?v = 1` on
  a graph with no `1` in it. With both endpoints variables, a `?` / `*` path
  matches graph nodes only. The correlated property-path join (which fixes a
  bound endpoint to drive the path from it) took the rule for a constant
  written in the query instead. The two now agree again. W3C SPARQL 1.1:
  property-path 29 -> 30 / 33, total 238 -> 239 / 312
  (`property-path/values_and_path`, lost in June and now restored).

- **SPARQL: boolean built-ins have a value outside FILTER, and `isNumeric`
  checks the datatype.** `BIND(CONTAINS(?label, "x") AS ?hit)`,
  `(isIRI(?o) AS ?iri)` and `COALESCE(REGEX(…), false)` used to be unbound on
  every row, because only FILTER evaluated `isIRI` / `isLiteral` / `isBlank` /
  `isNumeric` / `isTRIPLE` / `CONTAINS` / `STRSTARTS` / `STRENDS` / `REGEX` /
  `LANGMATCHES`. They now give an `xsd:boolean` (or are unbound on an error)
  wherever they appear, as §17.4.2-3 define them. `isNumeric` is true only
  for a literal of a numeric datatype with a valid lexical form (§17.4.2.4),
  so `isNumeric("10")` on an `xsd:string` and `isNumeric("abc"^^xsd:integer)`
  are false. Both used to be true. No playground example or dataset-card
  starter query uses either form, so no published answer changes.

- **SPARQL: expression errors now propagate as the spec says. This changes
  query results.** rete used to turn an expression error (a type error such
  as `CONTAINS` on an IRI, an unbound variable, a division by zero) into
  `false` at the function that raised it. An enclosing `!` then made it
  `true`, so `FILTER(!CONTAINS(?iri, "x"))` kept rows that Oxigraph and Jena
  drop. The error is now a value of its own and is resolved only where SPARQL
  1.1 resolves it:
  - `!error` is an error. `||` and `&&` follow the three-valued table of
    §17.2: `true || error` is `true` and `false && error` is `false`.
    `IF` errors on an erroring condition, `COALESCE` skips errors, `BOUND`
    never errors, and `IN` / `NOT IN` follow §17.4.1.9-10.
  - **Queries that leaned on the old behaviour change silently. Check yours.**
    The usual case is `!=` (or `!`) against a variable that has no value
    where the FILTER sits, most often a FILTER inside a `UNION` branch that
    names a variable bound only outside it:
    `?g :toMove ?me . { ?t a :Player . FILTER(?t != ?me) } UNION { … }`.
    SPARQL evaluates each group bottom-up, so `?me` is not in scope inside
    the branch and the comparison is an error. 0.3.2 kept every row,
    including `?t = ?me`, so that FILTER never filtered anything; 0.3.3 and
    later drop them all, and `lastWarnings()` / `last_warnings()` report the
    unbound `?me`. Move the FILTER to the group where the variable is bound
    (`… } UNION { … } FILTER(?t != ?me)`), or bind it inside each branch.
    Reported by a downstream consumer whose rule had been including the
    player-to-move since 0.3.2.
  - FILTER, HAVING and an OPTIONAL's filter drop a row whose condition is
    false **or an error**. BIND and projected expressions leave the variable
    unbound (`BIND(!CONTAINS(?iri, "x") AS ?b)` used to bind `true`), and
    ORDER BY sorts an error as "no value".
  - The effective boolean value follows §17.2.2: an ill-typed
    `"abc"^^xsd:integer` is `false`, a derived numeric type such as
    `xsd:int` counts, and a value function used as a whole condition
    (`FILTER(STRLEN(?x))`) takes the EBV of its value instead of `false`.
  - `isIRI` / `isLiteral` / `isBlank` / `isNumeric` / `sameTerm` /
    `LANGMATCHES` and the GeoSPARQL relations raise an error on an unbound
    or erroring argument, like every other function, instead of returning
    `false`. An invalid `REGEX` pattern is an error.
  - `IF` accepts a boolean built-in as its condition: `IF(isNumeric(?x), …)`
    and `IF(CONTAINS(…), …)` used to be unbound on every row.
  - Aggregates (§18.5.1): an unbound variable or an erroring argument is an
    error element of the group, where rete used to skip the row. `SUM`,
    `MIN` and `GROUP_CONCAT` of a group holding one are now **unbound**, and so
    is `AVG` unless every element errors (then it stays `0`, since errors are
    not counted). `SUM` also errors on a bound value that is not a number, as
    `AVG` already did. Unchanged: `COUNT(expr)` counts the elements that are
    not errors, `MAX` returns the largest one (it orders like `ORDER BY DESC`,
    where "no value" comes last), and `SAMPLE` returns a value.

  W3C SPARQL 1.1 conformance goes from 237 to 238 passing (`agg-err-02`,
  "Protect from error in AVG"). On the SPARQL 1.0 suite, `datatype-2` and
  `lang-1` now pass. A type-error warning's message now reads "which makes a
  FILTER drop the row, even under !" instead of "which FILTER treats as
  false", and every error is still counted once, where it is raised. See
  [SPARQL: expression errors](docs/sparql.md#errors).

- **Claude Desktop extension: a second `build_rete` could not be queried by the
  name it returned.** The tool answers "queryable now — pass `dataset`", but the
  local-file listing it resolves names against was cached for 5 s, so a graph
  built within that window after the previous lookup was `unknown dataset`; a
  rebuilt file under an existing name could also keep serving the previously
  opened bytes. `build_rete` now invalidates the listing and evicts that path.
  And a failed tool call kept only the first line of the engine's error, which
  dropped the `hint:` line — the one saying RDF 1.2 Turtle needs
  `quoted_triple_syntax "rdf12"`; the hint is kept now.

  `build_rete` gains `format: "trig"` and
  `quoted_triple_syntax: "rdf-star" | "rdf12"` (default `rdf-star`, as
  `rete build`), through the JS client's `build()`; `dataset_card` carries
  `signals.quoted_triples` from it. Smoke tests cover RDF 1.2 Turtle and TriG
  builds, the refusal naming the flag, the card signal, and two builds' blank
  nodes staying distinct.

- **JavaScript: `nquads()` / `writeNQuads()` / `toNQuads()` wrote quoted
  triples in a spelling no current parser loads.** The engine cursor emitted
  the stored RDF-star token `<<s p o>>` verbatim — the output #262 fixed in
  `rete export` — so Oxigraph 0.5 refused the whole dump. The writers now take
  `{ quotedTripleSyntax: "rdf12" | "rdf-star" }` with the CLI's default,
  `rdf12`: `<<( s p o )>>`, nested terms too, and a subject-position quoted
  triple refused by name. The respelling runs in the engine
  (`QuadCursor.set_quoted_triple_syntax`, off by default, so the raw wasm
  surface is unchanged) and only when the header records quoted triples, so any
  other dump is byte-for-byte the same.

- **JavaScript on Node 18: any Turtle build with a blank node panicked.** The
  engine draws blank-node labels from `globalThis.crypto.getRandomValues`,
  which Node 18 — inside the package's `engines` range — only exposes behind a
  flag, so `build(ttl)` died with "could not initialize thread_rng" under both
  quoted-triple readers. `init()` now installs Node's own `webcrypto` where the
  global is missing; `js-test.yml` runs the RDF 1.2 suite on Node 18 as well.

  The same change exposes the input half and the card signal:
  `build(text, format, { quotedTripleSyntax })` (default `rdf-star`, as
  `rete build`; `"trig"` documented) through the existing
  `build_with_card_syntax`, and `card().signals.quoted_triples`, measured from
  the header by the new `quoted_triples_signal()` on the wasm `Graph` /
  `RemoteGraph`. Tests cover RDF 1.2 Turtle/TriG, the Turtle → N-Quads →
  `.rete` round trip, the dump loading in Oxigraph, remote graphs, and blank
  nodes of separate parses staying distinct when merged.

- **Desktop explorer: a CONSTRUCT shown as Turtle wrote quoted triples as
  reifiers.** `run_query` copied the stored RDF-star token `<< s p o >>` into
  its Turtle text, which an RDF 1.2 Turtle parser reads as a reifier — one
  statement pasted elsewhere became two, with a blank node where the triple
  term was (the Turtle half of what #262 fixed in `rete export`). It now writes
  `<<( s p o )>>` (nested terms too) and reports a subject-position quoted
  triple, which RDF 1.2 cannot spell, instead of writing it. The crate gains its
  first unit tests, including a round trip through rete's RDF 1.2 Turtle
  reader, and `clients/tauri/Dockerfile.check` + `scripts/check-linux.sh`
  compile, lint and test it on Linux — nothing built it outside the macOS
  release workflow. `Cargo.lock` was still resolving `rete-core` 0.3.0 and
  lacked `oxiri` / `oxttl` 0.2 / `oxrdf` 0.3; it is refreshed.

- **Python: `Graph.to_nquads()` wrote quoted triples in a spelling no current
  parser loads.** It concatenated the stored RDF-star token `<<s p o>>`, the
  exact output #262 fixed in `rete export`: pyoxigraph/Oxigraph 0.5 refuses the
  whole file. It now takes `quoted_triple_syntax="rdf12"|"rdf-star"` with the
  CLI's default, `rdf12`, writing `<<( s p o )>>` (nested terms too) and
  refusing a subject-position quoted triple by name. A graph with no quoted
  triples is written byte-for-byte as before. The test loads the dump in
  pyoxigraph 0.5.11, now installed by `python-test.yml`.

  The same release of the client exposes the input half: `rete.build()`,
  `Builder.add()` and `Builder.add_file()` take
  `quoted_triple_syntax="rdf-star"|"rdf12"` (default `rdf-star`, as
  `rete build`), `"trig"` is documented and `.trig` inferred, and
  `Graph.card()` carries `signals.quoted_triples`, measured from the header on
  read exactly as `rete card` does. New tests cover the RDF 1.2 Turtle → N-Quads
  → `.rete` round trip and that the blank nodes of separate parses stay
  distinct when merged. `clients/python/Cargo.lock` is refreshed for the
  `oxiri` / `oxttl` 0.2 / `oxrdf` 0.3 dependencies the engine gained.

- **Java: blank nodes built in two engine instances got the same labels.** The
  Chicory engine's randomness is a module-level xorshift, and every `Rete`
  instance (an RDF4J `Sail` opens one per connection) starts with fresh linear
  memory, so every instance drew the same sequence. An anonymous blank node in
  the first Turtle document built in one instance was labelled exactly like the
  one in another instance, and merging or federating those files conflated
  them. `Rete` now seeds each instance from `SecureRandom` through a new
  `rete_seed_entropy` export. Found by the RDF 1.2 blank-node test, which failed
  on exactly this before the seed was added. The RDF-star Turtle reader draws
  its labels from the same xorshift (through getrandom 0.2), so it was exposed
  the same way.

- **A dump with a quoted triple in it could not be loaded by anything current.**
  rete stores a quoted triple as the RDF-star token `<<s p o>>` and the text
  writers emitted it verbatim. Oxigraph 0.5.x — `oxrdf` 0.3 / `oxttl` 0.2, the
  RDF 1.2 generation, and the pinned referee the scholar export driver requires
  before it publishes anything — **rejects** that in N-Quads ("The object of a
  triple must be an IRI, a blank node or a literal"), and a load is atomic, so
  one such line costs the whole file. In Turtle and TriG it is worse and quieter:
  an RDF 1.2 parser reads `<< s p o >>` as a **reifier**, expanding one statement
  into two with a blank node where the triple term was, and the load succeeds.
  A rete dump containing quoted triples was therefore unpublishable, recorded as
  a latent limitation in #257 because none of the 11 swept datasets had one.

  `rete export --format nq|ttl|trig` now writes the ratified **RDF 1.2 triple
  term** `<<( s p o )>>`, nested terms included. This is a **writer** change:
  the stored token, the `.rete` format, and the dictionary are untouched, so no
  file needs rebuilding.

- **`--format hdt` and `--format jsonld` wrote a quoted triple as though it were
  an IRI.** HDT interned the whole `<<…>>` token into its dictionary with the
  outer brackets stripped by the same rule that strips a real IRI's, so a
  consumer read back an "IRI" containing spaces and angle brackets; JSON-LD
  wrote it as an `@id`. Both produced a file that loads cleanly and means
  something else. Neither format has a term kind for a triple term, so both now
  **refuse**, from the header's `FLAG_HAS_QUOTED_TRIPLES` and before any work,
  naming `--format trig`.

### Added

- **R: RDF 1.2 Turtle/TriG, and the card's quoted-triple signal.**
  `rete_build()` takes `quoted_triple_syntax = c("rdf-star", "rdf12")` — the
  values and default of `rete build --quoted-triple-syntax` — and documents
  `"trig"`; `rete_card()` carries `signals$quoted_triples`, measured from the
  header on read exactly as `rete card` does. New tests cover RDF 1.2 Turtle and
  TriG, the unchanged default, the card signal, and blank nodes of separate
  parses staying distinct when merged. The R client has no RDF text export, so
  there is no writer half. `clients/r/src/rust/Cargo.lock` is refreshed for the
  `oxiri` / `oxttl` 0.2 / `oxrdf` 0.3 dependencies the engine gained (every
  build was rewriting it).

- **A dataset whose statements quote other statements now ships starter queries
  for them.** Five `qt-*` queries, dimension `statements`, instantiated with the
  dataset's own annotation vocabulary: which statements it says something about
  (`qt-sample`), which predicates qualify a statement rather than an entity
  (`qt-about`), how many assertions each distinct qualifier value accounts for
  (`qt-qualifiers`), how much of the annotated relation actually carries an
  annotation (`qt-coverage`), and which statements are held as another
  statement's value (`qt-quoted-object`). A dataset with no quoted triples gains
  none of them, no empty section, and a byte-identical card.

  This needed a **second** signal, derived rather than measured, and the two do
  not substitute for each other. `signals.quoted_triples` is read off the header
  at display time, which is what makes it true for every already-published file —
  and it names no vocabulary, so nothing can be written into a query from it. The
  new `signals.annotation_predicates` / `signals.quoting_predicates` /
  `signals.annotated_statement` are derived from the statements at build time and
  stored, because only a pass over them knows which predicates annotate and which
  hold a statement as a value. The subject and object positions are counted apart
  on purpose: the header flag cannot tell them apart and a body written for the
  wrong one returns nothing.

  `annotated_statement` is the co-occurrence **witness** the conjoined body
  (`qt-coverage`) needs — a statement this graph was seen both to assert and to
  annotate — playing the role `class_links` plays for `LABELED_CLASS`, so the
  two predicates it pins are never two independent maxima. `rete card-audit`
  decides that conjunction from the witness and reports `suspect` when a
  published body pins a pair the card no longer witnesses. Bodies use the
  RDF-star query surface `<< s p o >>`; the ratified `<<( s p o )>>` is an export
  spelling and would not parse.

  Presence keeps answering for files built before any of this; the queries arrive
  with the next build.

- **The dataset card says whether a file holds quoted triples, and what an
  export of it will write.** `signals.quoted_triples` —
  `{present, export_surfaces, export_default}` — so a consumer can answer "will
  I meet triple terms in this dataset, and in which spelling?" *before*
  downloading it. The two surfaces are not interchangeable downstream, so that
  question decides whether a dump loads at all.

  **Measured from the header at read time, never stored**, like
  `signals.text_index` and `signals.permutations`, and here that is the whole
  design: `FLAG_HAS_QUOTED_TRIPLES` has been written by every build since quoted
  triples were supported, so **every file that already exists answers it** — the
  44 published scholar datasets included — with no re-card and no rebuild. A
  stored field would have read `null` on all of them, asserting "unknown" about
  a file whose own header knows.

  The human card prints a line only when there is something to say; the JSON and
  the JSON-LD (`rete:quotedTriples`, plus
  `rete:quotedTripleExportSurfaces` / `rete:quotedTripleExportDefault`) carry the
  explicit boolean either way, because a consumer branching on it needs the
  negative stated rather than inferred from a missing key. No count: the header
  carries presence, not cardinality, and counting means decoding the dictionary —
  outside the CARD tier, and available only to files built after this existed.

- **`rete export --quoted-triple-syntax rdf12|rdf-star`.** Two supported output
  surfaces for a quoted triple, not a format and a deprecation:

  - `rdf12` (**the default**) — `<<( s p o )>>`, the ratified RDF 1.2 triple
    term. Read by `oxttl` 0.2 and everything built on it, including the
    `oxigraph` CLI, plus Jena 5.x and GraphDB 11.
  - `rdf-star` — `<<s p o>>`, the RDF-star community-group surface, which is
    also rete's storage token. Read by the `oxrdf` 0.2 / `oxttl` 0.1 generation
    — the versions rete itself links — and by RDF-star mode in older stacks.

  RDF 1.2 is the default because the alternative is a dump no current tool
  accepts; nothing of value was being preserved by emitting it. rete's N-Quads
  reader takes both surfaces and canonicalises them to one stored token, so
  `rete → nq → rete` is the identity either way.

  **A file with no quoted triples is byte-for-byte unchanged.** The header
  records in one bit whether a file holds any, and when it does not the surface
  check is skipped entirely — verified by sha256 across `nq`, `ttl` and `trig`
  on real files of 2 MB, 134 MB and 801 MB, under both values of the flag.

  Two edges, both enforced rather than documented. RDF 1.2 places a triple term
  in **object position only** (`ttSubject ::= iri | BlankNode`), so a
  subject-position quoted triple — legal RDF-star, legal rete — is refused by
  name, pointing at `--quoted-triple-syntax rdf-star`, instead of being written
  as something no parser accepts. And rete's own Turtle/TriG *reader* takes the
  RDF-star surface by default, so a default TriG dump carrying triple terms
  needs `rete build --quoted-triple-syntax rdf12` to come back in; the export
  says so on stderr when it writes one.

- **`rete build --quoted-triple-syntax rdf12|rdf-star`** (and `rete validate`) —
  the input half of the same flag, so the two directions are one feature with
  one vocabulary.

  In **Turtle and TriG**, `<< s p o >>` means a *quoted triple* under RDF-star
  and a *reifier* under RDF 1.2 — the same bytes, two different graphs, and
  nothing in the file says which. It cannot be detected, so it is chosen:

  - `rdf-star` (**the default**) — `<< s p o >>` is a quoted triple, in subject
    or object position. Exactly what every rete release before this read, with
    no flag and no migration.
  - `rdf12` — `<<( s p o )>>` is a triple term and `<< s p o >>` is a reifier
    (`_:r rdf:reifies <<( s p o )>>` plus a statement about `_:r`). Turtle-1.2
    **annotation syntax** `{| … |}` and `"…"@lang--dir` directional literals are
    read too.

  This closes the round trip that #262 left open: `rete export --format trig`
  defaults to `rdf12`, and `rete build` could not read that back at all. It also
  makes rete a **translator** between the two worlds — build an RDF-star Turtle
  file, export it as RDF 1.2 TriG, and the migration is done (see
  [interop.md](docs/interop.md#rete-as-a-translator-between-the-two-worlds)).

  **Why the input default is `rdf-star` while the export default is `rdf12`.**
  The two directions answer different questions, and the mistakes are not
  symmetric. An RDF-star file read as `rdf12` *parses*, and silently yields a
  different graph — the write-side version of exactly that bug is what #262
  fixed. An RDF 1.2 file read as `rdf-star` is a hard parse error, because
  `<<(` belongs to RDF 1.2 alone; rete detects that case and names the flag in
  the error instead of complaining about a stray `(`. Only one of the two is
  recoverable, so the default is the one that makes the other loud.

  **No storage change, and no dataset needs rebuilding.** rete's term model was
  already a superset of both standards: a triple term is a term, and RDF 1.2
  reification is ordinary RDF — a blank node, an IRI, a term. Both surfaces land
  the same canonical token `<<s p o>>`. A file with no quoted triples builds
  byte-for-byte identically under either value; verified by sha256 across `nq`,
  `ttl` and `trig` on real files of 2 MB, 134 MB and 801 MB, and by rebuilding a
  42k-line TriG dump through both readers to byte-identical `.rete` output.

  N-Triples, N-Quads and RDF/XML ignore the flag: that reader is rete's own, it
  has taken both spellings since 0.3.2, and RDF 1.2 N-Triples has no reifier
  syntax for `<< … >>` to be.

  Implemented by depending on **both** `oxttl` 0.1 and 0.2 and dispatching on
  the flag — Cargo already carried `oxrdf` 0.2 and 0.3 side by side. The RDF 1.2
  reader is the `rdf12-turtle` feature, on by default for every native build.

- **The browser engine reads RDF 1.2 Turtle/TriG as well.** The playground's
  builder has a **Quoted triples** choice (RDF-star, the default, or RDF 1.2)
  and a TriG format, and JavaScript callers have
  `build_with_card_syntax(text, format, cardJson, quotedTripleSyntax)`, which
  under `"rdf-star"` is byte-identical to `build_with_card`. The reader first
  shipped native-only, on the belief that its `oxrdf` 0.3 → `rand` 0.9 →
  `getrandom` 0.3 chain could only get a `wasm32-unknown-unknown` backend by
  breaking non-browser hosts. That is true for the Chicory engine, a separate
  crate, but not for the browser module, which already imported
  `crypto.getRandomValues` for getrandom 0.2; getrandom 0.3.4 now takes the
  same source through rete-core's `wasm-js` feature. The engine grows 195,624
  bytes (+5.6%) and the Asyncify artifact 594,215 (+5.3%).
  `scripts/check_getrandom03.sh` (part of the quality gate) fails if any crate
  other than `oxrdf`'s blank-node labelling comes to depend on getrandom 0.3 in
  a wasm build.

- **So does the Java client.** `Rete.build(rdf, format, quotedTripleSyntax)`
  takes `"rdf12"` (and `format` takes `"trig"`), backed by the engine's new
  `rete_build_syntax` export. The Chicory engine has no JavaScript and no OS
  entropy, so getrandom 0.3 gets the `custom` backend there, fed by the same
  xorshift that already served getrandom 0.2, selected with a target-scoped
  `--cfg getrandom_backend="custom"`. `ffi/build.rs` refuses a wasm build that
  forgets the flag, and the guard above runs in its `ffi` mode before every
  Java build. `rete_ffi.wasm` grows 104,005 bytes (+6.2%).

- **`rete export --format hdt`.** HDT is a compact binary RDF serialization whose
  point is that it stays **queryable without being decompressed**: a reader
  memory-maps it and answers triple patterns against the mapped bytes. Opening
  the 1.39 GB reference file costs 50.7 MB of RSS and 0.31 s whatever its size,
  which is the thing a compressed text dump cannot do.

  **Validated against the reference implementation, not against itself.**
  `hdt-cpp` loads what rete writes, `hdt2rdf` recovers every triple exactly, and
  `hdtSearch` answers spot patterns with the same counts `rete export`'s own
  filters give. On the 2017 DBLP file rete's dictionary partition reproduces the
  published HDT's section counts exactly — shared 1,812,715 / subjects 3,313,221
  / predicates 27 / objects 34,601,065.

  **It cannot stream, and the ceiling is enforced rather than documented.** rete
  stores IRIs as `<http://…>` and HDT stores them bare; removing the brackets
  reorders the dictionary (blank nodes and IRIs swap blocks, and any IRI that is
  a prefix of another inverts against it), so the id remap is a non-monotonic
  permutation and rete's SPO scan is no longer ascending in HDT's id space. The
  triples therefore have to be re-sorted, in memory. `rete export` estimates the
  cost from the file header and **refuses before doing any work** when it exceeds
  `--memory-budget-mb`, naming both numbers — measured at ~512 bytes per distinct
  term plus 16 per triple.

  **A second cap, for a sharper reason: 2^32 object ids.** `hdt-cpp` truncates
  object dictionary ids to `unsigned int` while building its query index
  (`BitmapTriples.cpp:341`, still present at HEAD). A file above that bound would
  be written successfully and then answer queries *incorrectly* on whoever read
  it. That is not something to warn about in documentation, so rete refuses to
  produce such a file.

  Triples-only, so it takes one graph by the same ladder Turtle uses; HDTQ is not
  implemented. `--compress` is refused with it, because wrapping an
  in-place-queryable format in a codec removes the only advantage it has.

- **The independent parse check is now reachable from inside the container, and
  tested.** The scholar export driver refuses to record a dump `done` until
  something that did not produce it has parsed it — but that parser lived in
  `docker run oxigraph/oxigraph`, and a test running inside the dev container
  has no docker, so the step was verified once by hand and by nothing since.

  The dev image now carries the pinned `oxigraph` binary itself, lifted out of
  `oxigraph/oxigraph:0.5.11` with a `COPY --from` rather than rebuilt, so the
  parser inside the container and the parser the driver launches on a host are
  the same bytes and cannot reach different verdicts. The driver prefers a local
  `oxigraph` and falls back to the container, so one code path serves both
  (`RETE_OXIGRAPH_BIN` overrides the binary, `RETE_PARSE_IMAGE` the image).
  +24.6 MB on a 9.63 GB image, in the last layers, so the Rust tooling layers
  above are untouched. `pigz` and `time`, which the driver also shells out to,
  come with it.

  `tests/scholar/parse_check.sh` is the test that was missing: a dump that
  parses, a dump that does not (`<https://::1>` and a relative IRI), and — the
  case worth the file — five ways the check can fail to RUN AT ALL, each of
  which must refuse rather than pass. No binary and no docker, an image that
  cannot be produced, a container that dies without a word, a local binary that
  does the same, and a gzip stream that ends early. That property was already
  implemented; it is one `if` from inverting, so it is pinned now.

  `oxigraph/oxigraph:latest` is pinned to `:0.5.11` in `tests/interop/oxigraph.sh`
  too: that test asserts on the referee's exact error wording, where `:latest`
  moving is indistinguishable from rete having broken something.

- **The export driver's whole loop is now tested, without a bucket or a
  network.** Its pieces were each covered — the stderr parser by the report
  round-trip test, the independent parse by the file above — but the loop that
  strings them together wanted a manifest, HTTP-served files and an upload
  target, so nothing drove it. A gate can be correct in every function and still
  not fire.

  `tests/scholar/driver_e2e.sh` substitutes exactly three things: a four-row
  manifest, `python3 -m http.server` in a container serving the `.rete` files
  over real HTTP (so the driver's `HEAD` for the published Content-Length and
  `curl -C -` are the real ones), and `tests/scholar/hf_stub.sh` on `$PATH` as
  `hf`, backed by a directory. The driver, the exporter, the report parser, the
  gate, the parse check and `state.tsv` are all the real thing.

  It runs plan → export → gate → refuse-or-publish → verify-by-re-listing →
  `state.tsv` → resume, and asserts what each step decided. Three cases carry
  the weight: a dataset containing `<https://::1>` ends `failed-invalid` with
  `unrepairable=1`, `unclassified=1` and `schemeless=0` — the combination the
  old gate read as publishable — and never reaches the bucket; a dataset whose
  defects are all repairable is sanitized, accepted by the referee and
  published, so the gate is not merely refusing everything; and an upload that
  exits 0 having stored nothing is caught by the re-listing and recorded
  `failed`, which is the failure that taught the driver not to trust an exit
  code.

  It found a real portability bug on its first CI run. The dev image runs as uid
  1000; on Windows and macOS the bind mount ignores ownership, but on **Linux**
  the checkout belongs to whoever invoked the driver, and when that is not uid
  1000 the export container cannot write the dump into the work directory. It
  surfaces as `rete=1 pigz=1` — the redirection into `<name>.iri.txt` fails
  before rete is reached — with the real reason nowhere in the message.
  `RETE_DOCKER_RUN_ARGS` now passes extra flags to the export container, so
  `RETE_DOCKER_RUN_ARGS="--user $(id -u):$(id -g)"` makes the driver work on a
  Linux host; the harness sets it automatically.

- **Shell scripts are linted now.** The Rust is checked by clippy, the browser
  code by the gate, and 84 tracked shell scripts — including the 700+ lines that
  decide what gets published from the scholar constellation — by nothing at all.
  `bash tests/shellcheck/run.sh` runs a pinned `koalaman/shellcheck:v0.10.0` over
  every tracked `*.sh` except the paths in `tests/shellcheck/not-yet-clean.txt`,
  and CI runs it in a `shellcheck` job on any change to any `*.sh`.

  A deny-list, not an allow-list, so a new script is covered the moment it is
  added — an allow-list would have reproduced exactly the gap being closed. The
  list only shrinks: the runner fails on an entry that no longer exists, and on
  an entry that has become clean, because otherwise "fixed it but forgot the
  list" leaves a line that quietly excuses the next regression.

  61 of the 84 were made clean, among them `export_scholar_nquads.sh`,
  `smoke.sh` (which CI's `quality` job runs), `scholar_bucket_readme.sh`,
  `package_release.sh`, `publish_pyodide_wheel.sh`, `r_cran_prep.sh`,
  `docker_gc.sh` and the client build scripts. Two were real defects rather than
  style: the driver's `sized=($(… sort))` word-split and GLOB-expanded rows that
  carry URLs (now `mapfile`), and `scholar_bucket_readme.sh` shadowed its object
  COUNT with a loop variable of the same name inside a `$(…)` subshell, where
  neither end could see the other.

  The 23 left out are dataset harvest and one-off build pipelines that run
  against corpora this repository does not contain, so a change to them can be
  read but not tested; each is named, with that reason, in the list.

### Fixed

- **The scholar export driver gated on one defect class, and trusted the
  exporter's opinion of its own output.** `scripts/export_scholar_nquads.sh`
  refused a dump only when `schemeless > 0`. `<https://::1>` is not schemeless,
  so the gate opened on a dump Oxigraph will not load.

  Two changes, because there were two mistakes. The gate now keys on the
  **total** the exporter could not repair — `unrepairable > 0`, which includes
  the bucket for defects it has no class for — so adding a class upstream never
  needs a change here again. And no dump is recorded `done` until it has been
  **parsed by something that did not produce it**: `oxigraph convert`, output
  discarded, run over the finished `.nq.gz`. A parse check that cannot run is a
  failure, never a pass. The second is the durable fix; the first only widens a
  question the exporter was always the wrong party to answer.

  The report format and the driver's `state.tsv` column parser are one interface
  in two files, and a reworded line reads as a **zero** rather than an error —
  which is the answer that opens a gate. `crates/rete-cli/tests/export_report_roundtrip.rs`
  now runs the real exporter over real fixtures and feeds its real stderr to the
  real parser (via a new `--parse-report` entry point), so a drift fails CI
  instead of a sweep. `state.tsv` gains `unrepairable`, `unclassified` and
  `parse_check` columns; columns are only ever appended, so existing rows still
  resume correctly, and the old `failed-schemeless` status is still read.

- **A dump could be reported as valid and still refuse to load: IRI validity is
  now decided by an RFC 3987 parser, not by a list of known-bad shapes.**
  `<https://::1>` is an IPv6 literal in the authority without the brackets RFC
  3987 requires. It has a scheme, contains no excluded character, no bracket (the
  defect is their *absence*), one `#` and no `%` — so it matched none of the five
  defect classes, `--sanitize-iris` reported zero, and the dump was published.
  Oxigraph rejected it: `Parser error … Invalid character ':'`. Of eleven dumps
  in the September audit sweep, an independent parser refused one.

  The bug was structural, not a missing case: the export gate asked the
  exporter's own classifier whether the exporter's output was valid, and a
  classifier enumerates shapes it has already seen. So the two questions are now
  separate. **Validity** is `oxiri` — the crate Oxigraph's own N-Triples reader
  validates with, and already in rete's dependency tree via `oxrdf`/`oxttl`, so
  this costs no new dependency and no new wasm surface. The **classes** are kept
  only to answer "can we repair this, and how".

  A defect the parser rejects that no class recognises lands in a new
  `IriDefect::Unclassified` bucket: **counted, unrepairable, and blocking**. A gap
  in the taxonomy is now benign — we failed to repair something we might have —
  instead of harmful, which is a published dump that does not load. A repairable
  class is likewise only *claimed* when escaping verifiably lands an IRI the
  parser accepts, so `<https://::1/a[b]>` is not reported as a fixable bracket.

  `--sanitize-iris` gained a machine-readable line, `totals invalid=… repairable=…
  unrepairable=… unclassified=…`; a publication gate should key on
  `unrepairable > 0` rather than on any single class.

  Verified three ways: a differential test against `oxttl`'s parser over an
  exhaustive ASCII-position sweep and 12k generated strings (exact agreement in
  both directions); the eleven audited dumps re-measured, 283,200,750 IRI
  occurrences, flagging **exactly** the one Oxigraph rejects and none of the other
  ten; and a new `iri` fuzz target.

- **`--sanitize-iris` could claim to have repaired an RDF-star quoted triple it
  had only partly repaired.** `<<<relative/x> <p> <http://ex/o[1]>>>` had its
  object escaped and its subject left alone, and the rebuilt term — still invalid
  — was counted as repaired. Worse, only the *first* defect in a term was ever
  recorded, so the relative IRI never reached the unrepairable count and never
  blocked. A quoted triple is now all-or-nothing, and the report counts every IRI
  a term carries rather than the first. Found by the new `iri` fuzz target.

- **Literals were stored with their escapes unresolved when written as HDT.**
  rete keeps a term in N-Triples lexical form, so a literal containing a newline
  is the two characters `\` and `n`; HDT stores the resolved character and
  re-escapes on output. Copying rete's form through produced a file that loaded
  and queried, and handed back a literal containing TWO characters, `\\` then
  `slash`, where the graph said one backslash followed by `slash`.
  Found by the round-trip conformance check against `hdt-cpp` rather than by any
  in-repo test, which is the argument for having it.

- **`rete export --compress zstd|gzip` — streaming compression.** The motivating
  case is a large text dump: a full N-Quads export of a big graph runs to tens or
  hundreds of gibibytes, and it is written once and read many times, which is
  exactly the shape compression pays for.

  **Streaming, so the memory bound survives.** The codec sits *in* the writer
  chain — `statements -> BufWriter -> codec -> stdout` — so `--memory-budget-mb`
  still bounds peak RSS and a dump far larger than RAM still works. Nothing is
  buffered to be compressed afterwards, and the compressed bytes are identical at
  every budget just as the uncompressed ones are.

  **zstd by default, on measured grounds.** On a 609,574,054-byte N-Quads dump,
  zstd at level 6 produces 27,926,890 bytes in 3.27s and decompresses in 3.26s;
  gzip at level 6 produces 35,249,561 bytes in 7.92s and decompresses in 4.86s.
  That is 21% smaller, 2.4x faster to compress and 1.5x faster to decompress.
  `gzip` is offered anyway for consumers that only accept it, and cost nothing to
  add — `flate2` was already a dependency for transparent `.gz` build inputs.

  **`--compress-level` defaults to 6, not the zstd library's 3.** The 3 -> 6 step
  is the largest remaining gain on the ratio curve (-8.2%); after it the returns
  fall away (-4.4% to level 9, -0.9% to level 12) until level 19, which costs
  **60x the compression time for 10% more**. Negative zstd levels are accepted
  and trade ratio for speed. An out-of-range level, or a level with no codec,
  fails before the export starts rather than after it.

  **The frame is always finished.** Dropping a codec instead of finishing it
  emits a *truncated frame* — bytes that look like a file and fail only at
  decompression, possibly elsewhere, later. Ending a stream goes through one
  function that calls the codec's `finish` and returns its error, every caller
  propagates it, and there is a test asserting that an abandoned encoder produces
  something that does **not** decode, so the distinction cannot quietly stop
  being true. Relatedly, N-Quads no longer discards per-statement write errors:
  uncompressed a short dump is visibly short, but compressed, writes that go
  nowhere followed by a cleanly closed frame produce a valid archive with data
  missing.

  **stdout becomes binary** with a codec selected. Every note and report this
  command prints already went to stderr; there is now a test pinning that,
  including for the multi-line `--sanitize-iris` report.

  Applies to the text formats (nq, ttl, trig, jsonld). Uncompressed output is
  byte-for-byte unchanged.

- **`rete export --format trig`, and a Turtle exporter that streams and
  compresses.** Turtle used to collect every triple into a `Vec`, build a
  `BTreeMap` over all of it and render one `String` — peak memory O(graph), and
  no `@prefix` declarations at all, so its output was *larger* than the
  N-Triples it was meant to abbreviate. Both halves are replaced.

  **Streaming.** `ttl` now goes through the same `dump_filtered_each` scan as
  `nq`, into a `BufWriter`, holding one statement of state. `--memory-budget-mb`
  and `--in-memory` behave exactly as they do for N-Quads, and the output is
  byte-identical at every budget. Subject grouping — writing a subject once and
  hanging its predicate/object list off it — works because the scan already
  arrives grouped; that is read off the engine's own routing plan rather than
  assumed, and where the routed permutation does not provide it (a bound
  predicate routes to POS, which is ordered by object) the writer degrades to one
  statement per line instead of buffering the graph.

  **Prefix compression.** IRIs are abbreviated to QNames. Well-known
  vocabularies keep their conventional names; on top of those, a bounded sample
  of the data — a hundred thousand statements, whatever the file's size — names
  the namespaces that are frequent in *this* file, which on real data is where
  the bytes are: a dataset's own entity namespace typically outnumbers every
  standard vocabulary in it by an order of magnitude. A QName is only emitted
  when the local part is a legal Turtle `PN_LOCAL` needing no backslash escaping;
  anything else is written in full, because a smaller file that does not parse is
  not a smaller file. `--no-prefixes` turns it off.

  **TriG (`--format trig`)** is that writer inside `GRAPH <g> { … }` blocks: the
  lossless counterpart to N-Quads, keeping every named graph, in substantially
  fewer bytes. `rete export --format trig | rete build - --format trig`
  round-trips quad-for-quad, and the output loads into Oxigraph and comes back
  out identical.

  **Graph selection for the single-graph formats is now explicit.** Turtle and
  JSON-LD carry no graph term, so they write one graph, chosen by a stated
  ladder — `--graph` if given, otherwise the default graph; if the default graph
  is empty and exactly one named graph exists, that one; if several do, an error
  listing them and pointing at `--graph` and `--format trig`. The choice is
  always reported on stderr. Previously a quads file with an empty default graph
  exported as Turtle produced an empty document and said nothing.

  `rete validate --format` also learned `trig`, which `rete build --format`
  already accepted and `input_format()` already detected by extension.

- **`rete build` counts the invalid IRIs it ingests; `rete export
  --sanitize-iris` can repair them on the way out (#233).** rete's
  N-Triples/N-Quads reader stores whatever sits between `<` and the next `>`,
  and `rete export --format nq` re-emitted it verbatim — so a file we called
  N-Quads could be one no strict parser accepts. Loading the published
  `scholar/` dumps into Oxigraph is where that bill arrived: 17,384 offending
  lines in `epfl-infoscience`, 3,977 in `gotriple`, 466 in `open-pulse`, and —
  because a bulk loader rejects the **chunk**, not the line —
  `openaire-2021-datasource` lost an entire ~102,000-line chunk to one IRI with
  no scheme.

  **Invalid** now has one definition (`rete_core::iri`): the N-Triples `IRIREF`
  production plus RFC 3987, which that grammar requires the content to satisfy
  as an *absolute* IRI. Five classes — no scheme; a character `IRIREF` excludes
  (`#x00`–`#x20`, `#x7F`, ``<>"{}|^`\``); `[`/`]` outside an IP-literal host;
  more than one `#`; a `%` not followed by two hex digits. Non-ASCII is **not**
  judged: RFC 3987 `ucschar` is legal, and `\uXXXX` escapes are legal, so both
  pass through untouched — flagging a valid IRI is the one failure mode a
  sanitizer must not have.

  **The build warns; it does not refuse.** Datasets that build today, published
  ones included, must keep building, so the default records a per-class count
  with an example and carries on — the file is byte-identical to what it was
  before. `rete build --strict` (and `rete validate --strict`) refuse instead,
  naming the IRI and the rule. Every build path audits: the streaming one (on
  its first pass only, so nothing is double-counted), the in-memory one, and the
  memory-bounded external one.

  **`rete export --sanitize-iris` percent-encodes the repairable classes**, and
  is off by default because it changes the data: `<http://ex/a[b]>` becomes
  `<http://ex/a%5Bb%5D>`, which is a different IRI. The dump stops joining
  against the graph it came from, rete → store → rete stops being the identity,
  and two IRIs that differed only by escaping collapse into one. That trade is
  the exporter's to make, so it is a flag, and stderr says per class what was
  rewritten. An IRI with **no scheme is never rewritten** — escaping cannot
  repair it — so it is counted, named, and written verbatim, and the summary
  says the dump is still not valid N-Quads rather than implying a fix it did not
  make.

  Proven against a real Oxigraph 0.5.9 in Docker (`tests/interop/oxigraph.sh`,
  CI job `interop`), negative case included: the unsanitized dump of a 9-quad
  graph is rejected and leaves **0** quads in the store — all nine, including
  the four good ones — the sanitized dump loads all 9, and a dump whose only
  defect is a relative IRI is still rejected after sanitizing. `oxigraph load`
  **exits 0 even when it rejects the file**, so the harness asserts on the quad
  count, not on `$?`. `docs/interop.md`'s rete → Oxigraph → rete claim was
  re-run: quad-for-quad identical on clean data (which is what it was written
  from), and it now records what happens when the data is not clean.

- **The memory-bounded builder builds named graphs (#139)** — `rete build
  --memory-budget-mb` and `rete merge` no longer refuse a `.nq`/TriG input, or a
  shard that carries named graphs. `--collapse-graphs` becomes a modelling
  choice rather than a precondition.

  The graph goes in the **sort key**, not in a filename. Each chunk spills its
  own sorted graph-name file next to its term files; the same k-way merge that
  builds the dictionary assigns a global **graph ordinal**, and that ordinal
  leads a 16-byte `(g, s, p, o)` spill. After the external sort every graph is
  one contiguous run, so its index is built from that run and the next graph
  begins — one dictionary, one extra spill file, no per-graph files. (The
  rejected alternative was one file per graph: `switzerland-fedlex` would have
  made 497,905 of them, each with its own dictionary, and the shared dictionary
  is where the compression comes from.)

  The **default graph is untouched**: it keeps its own 12-byte spill, its own
  run length and its own sort, and the named-quad spill is not even created for
  an input without named graphs. A default-graph build therefore costs exactly
  what it cost before — no wider key, no extra comparison, no extra byte
  written.

  Most named graphs are small (fedlex averages ~113 quads each), so a graph's
  index is built by the very `GraphIndexBuilder` the in-RAM path uses; a graph
  too big for the budget spills and takes the same external per-permutation
  path the default graph always takes. Both are covered by the byte-identity
  tests.

  The guarantee is unchanged and now extends to quads: **byte-identical output**
  to the standard `--no-pyramid` build. Verified on 2,000,009 real
  `switzerland-fedlex` quads across 43,812 named graphs — same SHA-256 from both
  builders — including a triple asserted in two graphs, a triple present in both
  a named graph and the default graph, a single-statement graph, and duplicates.

  And the budget holds. 4,000,000 fedlex quads (1.09 GB of N-Quads, 82,240
  named graphs, 3,846,476 unique quads written), peak RSS read from
  `/proc/<pid>/status` `VmHWM`:

  | build | peak RSS | wall |
  |---|--:|--:|
  | `--memory-budget-mb 256` | **224 MiB** | 192 s |
  | `--memory-budget-mb 512` | **380 MiB** | 222 s |
  | `--memory-budget-mb 1024` | **739 MiB** | 281 s |
  | in-RAM `--no-pyramid` | 809 MiB | 252 s |

  All four files are byte-identical (one SHA-256). The peak tracks the budget
  and stays under it; the 256 MiB build also ran inside a **hard 384 MiB cgroup
  limit**, which the in-RAM build cannot fit in at all.

  `--text-index` remains refused on this path, deliberately: the inverted index
  is `token -> sorted subjects` over the literals — a separate external sort on
  a string key, fed from the chunk-local terms and emitted as its own section.
  It shares no code with the graph column, so it is its own change, and the
  error now says so.

- **Filtered dumps prune the file, not the rows (#117)** — `rete export
  --graph/--subject/--predicate/--object`, `dump({predicate})` in the JS client,
  `iter_quads(predicate=…)` in Python. A dump
  scoped to one graph, one predicate, one subject or one object now goes through
  the same routed access path a query does: `GraphIndex::scan_iter` picks the
  permutation with the longest bound prefix, binary-searches its tile directory
  down to the tiles that can match, and drops the rest by their recorded
  synopsis **without fetching them**. Previously the only way to get a slice out
  of a dump was to dump the graph and throw away what did not match, in the
  consumer.

  Measured on the published `cordis.rete` (801 MB, a 417 MB dictionary, 26.4M
  quads, six named graphs), opened lazily through a counting range reader, peak
  RSS from `/proc/<pid>/status` `VmHWM`:

  | dump | before | after |
  |---|--:|--:|
  | one predicate (337,811 of 9.97M rows) | 375.8 MB · 1797 req · 2105.8 MB · 12.8 s | **16.0 MB · 17 req · 182.5 MB · 0.42 s** |
  | a rarer predicate (40,761 rows) | 375.8 MB · 1797 req · 2105.7 MB · 12.8 s | **15.5 MB · 16 req · 155.3 MB · 0.22 s** |
  | one subject (15 rows) | 375.8 MB · 1797 req · 2105.8 MB · 12.8 s | **3.0 MB · 21 req · 114.3 MB · 0.02 s** |
  | one object (2 rows) | 375.8 MB · 1797 req · 2105.8 MB · 12.8 s | **2.4 MB · 15 req · 114.9 MB · 0.01 s** |

  **Where it does not help, stated plainly.** The index is pruned; the
  dictionary is not. A predicate whose objects are long abstracts went
  260.7 MB → 213.4 MB — 1.2x, not 23x — because resolving the rows it keeps
  still faults the chunks their literals live in. An **unfiltered** dump is
  unchanged by construction (452.5 MB, 2423 MB peak, both before and after):
  that is the floor, and the resident dictionary sets it, since a faulted
  chunk is a `OnceCell` nothing evicts. Two ceilings sit above all of it —
  that one, and the chunk-directory read a lazy open pays before any dump work
  (up to 32.7% of a literal-heavy file, #198).

  Every one of the eight bound/unbound shapes routes inside `PermSet::CORE`
  (`{SPO, POS, OSP}`), so a file built with `--permutations 3` prunes
  identically — same tiles, same rows, no fallback path. A filtered dump streams
  in the *routed* permutation's order, so it is the same set as the unfiltered
  dump filtered but not the same order.

- **`rete cost --dump` previews what a dump will fetch, before it starts
  (#117).** The dump twin of the query cost preview, in the same report shape.
  The index figure is **computed from the tile directories**, not sampled — it
  names the permutation, how many of the section's tiles the filter admits and
  their exact encoded bytes, without fetching a tile — and the dictionary
  section length is reported as an honest ceiling rather than guessed at. New
  `GraphIndex::scan_plan` / `Rete::dump_plan` expose the same plan to any
  consumer.

- **The three merge-join permutations are optional — `rete build
  --permutations 3`, and the file says which it has.** SOP, PSO and OPS exist
  only to hand a sort-merge join a co-sorted stream; SPO, POS and OSP are what
  decide *routing*, and they tie the longest bound prefix on **all eight**
  triple-pattern shapes (enumerated by `perm_routing_never_leaves_core`). So a
  three-permutation file answers every query with the same rows, from the same
  tiles — measured across two datasets' own catalog example queries, 16 query
  pairs, zero row-count disagreements — while dropping **36.8%** of
  `davidrumsey` (58.7 MB → 37.1 MB) and **50.5%** of `tree-city-inventory`
  (19.4 MB → 9.6 MB).

  **The default is still six.** This ships the mechanism and the measurement,
  not a change of policy.

  What it costs is the merge join, on exactly three of the twelve (bound-set,
  join-column) shapes: subject-bound sorted on object, predicate-bound sorted on
  subject, object-bound sorted on predicate. Over HTTP, cold, that is worth
  **+75.0%** on `tree-city-inventory`'s "commonest trees in Geneva", **+31.5%**
  on its species-diversity query and **+11.7%** on its tallest-trees query —
  while *fetching fewer bytes*, so the loss is join CPU, not I/O. The other
  thirteen query pairs are within ±10%, and `davidrumsey` — whose stars are wide
  rather than deep — shows no loss at all. Build time barely moves on the in-RAM
  path (the permutations are built in parallel), but the memory-bounded external
  builder sorts them one at a time and gets **13.5%** / **11.9%** faster; peak
  RSS falls 7.2% / 14.7%.

  `GraphIndex::best_permutation_in` and `permutation_sorted_on_in` consult the
  file's set instead of assuming six, and the latter now refuses a co-sorted
  stream that would cost *routing* — a no-op with six permutations (the co-sorted
  order always ties the best prefix there) and what stops a lean file from buying
  sort order with a whole-section scan.

  **A three-permutation file is not readable by an older Rete**, and that is the
  point: `decode_index_container` and the ranged
  `locate_container_section_ranged` both check the index container's section
  count, so an older reader fails with `malformed container: expected 6
  permutation sections` / `unexpected container section count` and exit 1 on
  every command that touches the index — never a short answer. (Issue #206
  predicted the opposite, "an old reader would return zero rows"; the receipt is
  in `docs/compatibility.md`.) `rete info`, `rete verify` and `rete card-url`
  still work, because they read only the header and the metadata section.

  The set is recorded in the header's previously-reserved byte 50 as a 6-bit
  mask, where **`0` means all six** — so a default build is byte-identical to
  every file written before the byte was defined, and no format-version bump is
  involved. It flows through the in-RAM builder, the two-pass streaming builder
  and the memory-bounded external builder (byte-identical outputs); `repyramid`
  preserves its input's set and `merge` writes the union of its inputs'.

  Surfaced as `signals.permutations` — `{count, names, merge_join}` — on the
  Dataset Card, plus `rete info` and `rete stats`. Following
  `signals.text_index`, it is **derived at read time and never stored**: which
  permutations a file carries is a fact about its own bytes, so a stored copy
  would be an authored claim about the file's own layout. It costs no range read
  at all — the mask is in the 1 KiB header every card read already fetches.

- **An unbounded scan streams instead of materializing — `SELECT ?s ?p ?o
  LIMIT 1` works on 9.8 billion quads.** The Java client's scans returned a
  `List`, so the engine built the *whole* result inside wasm32 linear memory
  before the first row crossed the boundary. That is not an edge case: RDF4J
  issues exactly `getStatements(null, null, null)` for `SELECT ?s ?p ?o … LIMIT
  1`, because the `LIMIT` is a `Slice` above the triple source and the Sail
  never sees it — verified against RDF4J 5.3.2, which takes one row and closes
  the iteration. So the most trivial exploratory query a user can type read the
  whole graph.

  `Rete.scanCursor(s, p, o)` / `scanCursorInGraph(g, s, p, o)` return a
  `QuadCursor` that pulls bounded batches, and the RDF4J Sail's
  `getStatements` is driven by one over any `Path`/`URI` source. Measured
  (`--memory=12g`, `-Xmx8g`, compiled engine, peak RSS from the kernel's
  `VmHWM`, one fresh JVM per figure) through a real `SailRepository`:

  | file | `SELECT ?s ?p ?o … LIMIT 1` — before | after |
  | --- | --- | --- |
  | `mirbase.rete` 39.2 MiB / 2.70 M quads | 14.9 s · 4151 MB | **2.0 s · 670 MB** |
  | `cordis.rete` 763.9 MiB / 26.4 M quads | wasm trap after 72 s · 2794 MB | **6.3 s · 825 MB** |
  | **`datacite.rete` 48.6 GiB / 9,834,714,813 quads, over HTTP** | impossible | **27.4 s · 1504 MB** |

  A full drain is unchanged in what it returns — all 2,701,457 quads of
  `mirbase.rete`, in 14.2 s inside a **1 GiB** heap. It does not make an
  *unqualified* drain of a multi-GB quads file possible: the engine's
  lazily-faulted dictionary chunks and index tiles stay resident for the life of
  the handle, so `cordis.rete` now reaches 17.0 M of its 26.4 M quads before
  wasm32's 4 GiB address space runs out (against **zero** rows before). That
  ceiling is the handle's, not the cursor's — it lands within 0.2% of the same
  row at batch 32, 2048 and 16384.
  - The engine side is `Rete::query_batch` in `rete-core`, backed by a new
    `GraphIndex::scan_batch` and `TripleBlock::scan_resume`. The state that
    survives between calls is one opaque `u64` — `(tile index, next a-group)` —
    not a suspended iterator, so nothing borrows the `Rete` across the
    boundary. Batches end on a group boundary and nothing is ever rescanned, so
    a drain stays O(n). `Rete::query_iter` is the in-process pull twin, and
    `dump_iter` is now a special case of it.
  - The batch ramps from 32 rows, doubling to `-Drete.scan.batch` (default
    2048). Small first because `LIMIT 1` pays for one batch (on `cordis.rete`:
    2.2 s at 32 rows, 6.4 s at 2048, 11.0 s at 8192); growing because full
    drain throughput is flat at and above 2048 and 6–15% worse below it.
  - A cursor is released by `close()`, by exhaustion, by an exception, by
    `Rete.close()` (which drops every cursor on the file), and — if it is
    abandoned mid-scan and collected — by a `Cleaner` that queues its id for
    the owning thread to reap. `Rete.openCursorCount()` is the leak check.
  - `sizeInternal(context)` counts through the cursor rather than
    materializing the graph.
  - New wasm exports: `rete_handle_scan_open` / `_next` / `_close` and
    `rete_open_cursors`. Purely additive; every existing entry point is
    unchanged, and the in-memory `byte[]` path still buffers (the image is
    already resident there, so a cursor would bound nothing).

- **The Java client opens a `.rete` from disk lazily — the size ceiling is
  gone.** `Rete.openFile(Path)`, `ReteEngine.openFile(Path)` and
  `new ReteSail(Path)` read a local file by *range*, exactly as the existing
  HTTP path does. The `byte[]` entry points copy the whole image into wasm32
  linear memory on every call, so they died at roughly 700 MB with
  `decompression failed: out of memory` — inside wasm, with the JVM heap
  untouched, which is why no amount of `-Xmx` ever helped. Measured
  (`--memory=12g`, `-Xmx8g`, compiled engine, peak RSS from the kernel's
  `VmHWM`, one fresh JVM per figure):

  | file | `byte[]` | `openFile` |
  | --- | --- | --- |
  | `mirbase.rete` 39.2 MiB, `info()` | 14.3 s · 738 MB · 100% read | **1.3 s · 557 MB · 6.4%** |
  | `davidrumsey.rete` 71.3 MiB, `info()` | 30.4 s · 1004 MB · 100% | **1.4 s · 556 MB · 3.9%** |
  | `cordis.rete` 763.9 MiB, `info()` | **OOM** after 79.6 s · 4212 MB | **1.7 s · 582 MB · 6.0%** |
  | `hugging-face-full.rete` 2.52 GiB, `info()` | **OOM** in 4.7 ms (`byte[]` limit) | **2.7 s · 1058 MB · 4.5%** |

  Through the RDF4J Sail, `datacite.rete` — **48.6 GiB, 9.83 billion quads**,
  over HTTP — answers a bounded query from a JVM in 24 s reading 154 MB
  (0.3‰ of the file). No new reader was written for any of this: the wasm
  module's one host import, `rete_host_read_range`, was always
  source-agnostic, so the local path is the remote path with a `FileChannel`
  under it instead of a socket. (Mirrors PR #200, which gave the browser the
  same thing with a `Blob` under it.)
  - Handle operations lost their HTTP-specific names: `info()`,
    `query(String)`, `graphs()`, `scanInGraph(g,s,p,o)`, `scanQuads(s,p,o)`,
    `bytesRead()`. The `…Remote` spellings and `bytesFetched()` remain as
    aliases, and every `byte[]` entry point is untouched — the change is
    purely additive.
  - `rete_remote_open` in the wasm ABI is now `rete_ranged_open`, with the old
    name kept as an alias.
- **`rete build` reads gzipped inputs, and the memory-bounded external build
  accepts Turtle and TriG.** The dumps that actually need
  `--memory-budget-mb` do not ship as plain N-Triples — they ship as
  `dump.ttl.gz` / `dump.trig.gz`. Converting one first is not a formality: at
  the 146.8 N-Quads bytes per triple measured on SemOpenAlex, its 8.5 GiB
  author dump expands to roughly 400 GB of scratch — an order of magnitude
  more disk than the source, spent to avoid spending RAM. Now every accepted
  syntax streams from the reader (`ingest::stream_reader` grew Turtle, TriG and
  RDF/XML arms over `oxttl`/`oxrdfxml`'s reader parsers), and compression is
  detected from the bytes — `1f 8b` — rather than the file name, so a renamed
  `.gz` and a piped stream behave the same. `MultiGzDecoder` reads concatenated
  members through to the end instead of stopping silently after the first.
  RDF/XML remains excluded from the external build.
  - **`--collapse-graphs`** folds every named graph into the default graph.
    Dumps that put all their data inside named graphs — TriG exports like
    SemOpenAlex, most Wikibase and GraphDB dumps — otherwise answer
    `?s ?p ?o` with nothing and build an empty pyramid, because in SPARQL the
    default graph is not the union of the named ones. It is also what makes
    such an input eligible for the default-graph-only external build.
  - `rete estimate` takes the same inputs (previously N-Triples/N-Quads only),
    so "will this fit?" can be asked about the file as downloaded. Its
    `--sample-mb` is now enforced by a counting reader **under** the gzip
    decoder, which both makes sampling work for syntaxes whose statements span
    lines and keeps the extrapolation in the same units as the file's size on
    disk.
  - Verified on the real thing: SemOpenAlex `sources`, read straight from its
    57.5 MB `.trig.gz` under a 256 MiB budget (27 chunks, 14,820,651 triples),
    is **byte-identical** to the in-RAM `--no-pyramid` build of the same graph
    — and finished in 36 s against 56 s.

### Removed

- **The `explore-100mb.html` lazy explorer is gone.** The standalone
  "Explore 100 MB of Wikidata in the browser" page — its template, its generator
  branch in `scripts/build_playground.py`, its social card, and the CI
  byte-parity guard on its output — has been deleted. Everything it
  demonstrated (lazy HTTP-range querying of a remote `.rete`, and the same graph
  through the DuckDB/SQLite companions) is in the playground: connect any URL
  under **Advanced → Remote `.rete` by URL**, and switch backends with **SQL
  Explore**. `docs/explore-100mb.html` remains as a one-line redirect to the
  playground, because the page was linked from the front page, the gateway
  landing page and the frozen ISWC-2026 demo site.

### Changed

- **Dataset Card derivation moved into `rete-core`, so every client can derive
  one (#152).** The card type, the profile derived from a graph's own
  statements, and the tiered starter-query library lived in `crates/rete-cli` —
  a **binary-only crate**: no `[lib]`, no `lib.rs`, so nothing could link it
  even if it wanted to, and the entry points were `pub(crate)` besides. A
  `.rete` built from Python, R, JavaScript, Java or the in-browser builder
  could write the *curated* half of a card and never the derived half, no
  matter how the CLI was fixed. They are now `rete_core::card_derive` and
  `rete_core::card_queries`, re-exported from `rete_core::card` beside the
  curated-half rules that were already shared.

  The move is behaviour-preserving for the CLI: across ten build paths
  (in-memory, streaming, external/memory-bounded, `--reason`, `merge`,
  `repyramid --card`, named-graph-only, bare `--card`), the **metadata section
  bytes and the header content hash are byte-identical** before and after. The
  only differences anywhere are the build-info section's wall-clock timestamp
  and its measured per-query millisecond figures.

  Derivation is **opt-in everywhere**, because it walks the graph twice more:

  | surface | how |
  |---|---|
  | `rete build` / `merge` / `repyramid` | `--card` (unchanged) |
  | `rete-wasm` | new export `build_with_derived_card(text, format, card_json)` |
  | Python (`rete-graph`) | `Builder.derive_card()` — **default off** |
  | R (`rete`) | `rete_build(..., derive_card = TRUE)` — **default off** |
  | JavaScript | `wasm.build_with_derived_card` via the raw-engine escape hatch |

  Existing callers get byte-identical output: `build_with_card` still writes the
  curated half only, and both bindings default to their old pass-through path.
  Asking for derivation also *tightens* validation — the curated half then goes
  through `rete build --card-file`'s own gates (reserved top level, `theme` must
  be a controlled-vocabulary IRI, the bounded `extra` bag), which Python and R
  had never applied.

  Cost of the capability, measured: `web/pkg/rete_wasm_bg.wasm` 3,261,860 →
  3,416,435 B (+4.7%); the Asyncify build 10,461,792 → 11,047,111 B (+5.6%).

  Still CLI-only, and for reasons that are not reach: the **build-info record**
  (its cost figures come from *running* the starter queries — a benchmark, not a
  build) and the JSON-LD / Croissant projections. The playground's Build mode
  keeps writing curated-only cards by choice, not by limitation; the export it
  would need now exists.

- **The dictionary's chunk directory stores a shortest separator, not the
  chunk's first term (#198).** Writer-side only, on by default, no flag, no
  generation bump. Each directory entry keeps its framing — `Δfirst_run`,
  `key_len`, `key`, `clen` — but `key` is now the shortest byte string `s` with
  `last_term(chunk i-1) < s <= first_term(chunk i)`, i.e. the chunk's first term
  truncated one byte past where it diverges from its predecessor's last term.
  Chunk 0's key is empty. That was already the whole contract:
  `ChunkedSection::id` routes with `partition_point(|c| c.key <= term)` and
  reads the key nowhere else, so **an unmodified older reader routes a
  separator-keyed file correctly** — the verbatim first term is the degenerate
  separator.

  Measured by rebuilding real datasets with **both** writers and parsing the
  directories back out of the two files:

  | dataset | chunks | chunk directory | after | | longest key |
  |---|--:|--:|--:|--:|--:|
  | `proteinbase` (10.8 MB) | 238 | 244,979 B | **26,432 B** | 9.3× | 6,793 → 942 B |
  | `tree-city-inventory` (19.4 MB) | 330 | 26,826 B | **10,426 B** | 2.6× | 80 → 67 B |
  | `dance` (325 KB) | 7 | 345 B | **51 B** | 6.8× | 52 → 7 B |

  Across 147 local generation-`0x05` files ≤400 MB — directories parsed and every
  chunk decompressed to find its real boundary terms — 28,393,024 B of directory
  becomes 4,436,838 B (6.40×). Read the **distribution**, not the aggregate:
  median 6.38×, p10 1.93×, min 1.30× (`tracking`), max 1,175× (`ramon_llull`),
  and two files are 53.5% of all the directory bytes. The saving is proportional
  to how much of a boundary term is *not* shared with its predecessor, so
  free-text and blob literals gain 15–1,000× (`geoadmin` 102.7×, `postscriptum`
  75.3×, `swissubase-demo` 38.4×, `davidrumsey` 261,271 → 48,009 B) while one IRI
  namespace gains almost nothing (`openalex-entities` 1.6×, `bph` 1.4×) and
  kilobyte-prefixed WKT is the weak case (`ohm-full` 4.0×, and still the corpus's
  largest directory afterwards at 3,053,714 B). Build cost is noise. The chunk
  bodies, the ids, the term order and every query answer are unchanged; the
  content hash is not, so a rebuilt file will not match a previously published
  hash.

  Existing published files keep their large directories until they are rebuilt —
  this buys nothing without a rebuild, and it does not oblige one.

  The one way this bites is a future reader treating the key as a term.
  `SectionChunk::first_term` is renamed to `key` and documents the invariant, and
  a test asserts the key is *not* the first term, because that failure is silent:
  `id → term`, `dump` and `export` route by `Δfirst_run` and stay byte-perfect
  while only `term → id` lies. Verified against binaries built from unmodified
  `origin/main`: 78 checks over two graphs × six build variants
  (in-RAM, `--text-index`, `--permutations 3`, `--memory-budget-mb`) × two reader
  paths × 2,854 boundary probes, 0 failures — and a negative control writing
  #198's rejected truncated key gives 398 wrong `term → id` answers at 8 bytes
  with a byte-identical `export`.

- **No backwards-compatibility promise before 1.0.0 — the one made earlier in
  this cycle is withdrawn.** Earlier in this same unreleased cycle the project
  promised that "generation-1 files stay readable, and no flag-day rebuild is
  reserved before 1.0.0" (#217, closing #214). **That promise is withdrawn.**
  rete is pre-1.0 and commits to no `.rete` backwards compatibility yet: the
  format may change, including in ways that require rebuilding a file you have
  already published. `README.md`, `docs/SPEC.md`, `docs/compatibility.md`,
  `docs/release.md`, `docs/index.md` and the `MIN_STABLE_READ_VERSION` doc
  comment now say that and nothing stronger. The durable compatibility promise
  starts at 1.0.0.

  What is *not* withdrawn is the fact underneath it, because it was never the
  promise: stable format generation 1 (`0x05`) froze on 2026-07-14, first shipped
  in **0.3.0** — there is no Rete 1.0.0 — and has not moved since. That is a
  track record, not a guarantee. Nor does it pin reader capability: #68 changed
  writer semantics *inside* `0x05` nine days after the freeze, which is why a
  stale reader can return silently incomplete rows (#124). Read published files
  with a current reader, and keep the RDF source you built from. (#214)

### Fixed

- **`CITATION.cff` recorded a version DOI under a comment promising a concept
  DOI.** The comment said the value "resolves to the latest archived release
  rather than pinning one"; the value, `10.5281/zenodo.21546288`, is v0.3.0's
  own DOI, so every citation copied out of this repository would have pinned
  v0.3.0 forever. Zenodo's API for that record reports `conceptrecid: 21546287`
  and `conceptdoi: 10.5281/zenodo.21546287`, and the concept DOI currently
  resolves to the 0.3.2 archive. Corrected in `CITATION.cff`, `codemeta.json`
  (which mirrors it) and the README's DOI badge. (#213)

- **Format generation 1 was never "introduced by Rete 1.0.0" — there is no
  1.0.0.** `SPEC.md` §4.1, its compatibility statement, `compatibility.md`,
  `README.md` and the `CURRENT_FORMAT_VERSION` doc comment all attributed
  `0x05` to a release that does not exist, and told readers that files
  "produced before Rete 1.0.0" (i.e. every published file) are experimental
  artifacts. `0x05` was frozen on 2026-07-14 and first released in **0.3.0**;
  the experimental generations `0x01`–`0x04` are what predate the freeze. The
  generation number counts *format* generations and is independent of the
  release version — it is the Rust/CLI/WASM APIs that are waiting on 1.0.0.
  `compatibility.md` now also states the corollary that cost #124 a silent
  wrong answer: `0x05` does not pin reader capability, because #68 changed
  writer semantics inside the generation nine days after it froze. (#206)

- **The six permutations are no longer described as fixed.** After
  `--permutations 3`, `architecture.md`, `getting-started.md`, `SPEC.md` §2/§9,
  the skills and the file-explorer pages said the format stores six, and
  `BENCHMARK.md` credited the extra three with something they never did: SPO,
  POS and OSP already resolve *any* triple pattern to a contiguous scan at the
  same longest bound prefix — SOP/PSO/OPS only supply a co-sorted stream for a
  sort-merge join, and routing has never selected one. `cli.md` gains the
  `repyramid` (preserves) and `merge` (union) rules, and a `rete merge` section
  it never had. `SPEC.md` and `dataset-cards.md` also carried a superseded
  `davidrumsey` measurement (36.2%, 4.57 M triples) against the repro'd
  benchmark table (36.8%, 5,001,983 triples).

- **Generated heading anchors keep their underscores, like GitHub's.** `docgen`
  slugs a heading into the id github.com would mint for it — that is the entire
  point of the convention, since an author writes and tests in-page links on
  GitHub. Its slugger dropped `_`, which GitHub keeps (`_` sits in the gap its
  punctuation class jumps over), so `6.3 Full-text index (TEXT_INDEX section,
  optional)` became `…-textindex-…` in the built page against `…-text_index-…`
  on GitHub. A spec full of `TEXT_INDEX`-shaped identifiers made that a live
  trap: the one link already written to the GitHub-correct anchor failed the
  docs link check and was *changed to match the slugger* instead. One anchor and
  one link change; `docs/dataset-cards.md → SPEC §6.3` now resolves in both
  places.

- **The embedded Dataset Card reports the size of the file, not the size of the
  input.** The card was derived from the statements *ingested*, while the header
  records what the index kept after deduplication — and every permutation index
  sorts and dedups. For duplicate-free input the two numbers are equal, which is
  why the gap went unnoticed; for anything paged with overlapping windows (most
  SPARQL harvests) the published card over-stated the graph. `switzerland-fedlex`
  advertised 66,392,663 quads for a 56,321,446-quad file. `rete card` and
  `rete info` now cannot disagree, and neither can the `wrote …` build summary.
  A card that carries counts is now derived in two stages — everything that
  needs the source quads while they are resident, then the counts stamped once
  the indexes exist (`rete_core::ingest::DeferredMetadata` / `FinalCounts`), so
  no build path pays extra memory for the correction. Fixes #128.
  - The distributions (predicate/class histograms, hub degrees) are still
    tallied over the ingested multiset — they describe shape, not size.

- **A build no longer ships a starter query it just measured at zero rows.**
  A carded build already runs every generated starter query against the
  finished file to record its cost — so for those files emptiness is
  *measured*, not inferred, and the measurement is ground truth. The build now
  acts on it: a query that comes back with no rows (or a false `ASK`, or
  nothing constructed) is **removed from the card before the file is written**,
  with the id and the reason printed and kept in the build record's new
  `dropped_queries`. It also catches the shape no row count can — an
  un-grouped aggregate returning its guaranteed one row while binding *no
  variable at all*, which is what `sp-bbox` does on a file where `wgs:lat` and
  `wgs:long` never sit on the same subject, and which that template's own note
  said the card could not do better than ship.
  - **Dropped, not fatal.** Refusing to build is right for *authored* content
    (an oversized `extra` bag is the publisher's text); a generated starter
    query has no author, and failing would make a file unbuildable for a reason
    its publisher cannot fix, at the end of a build that may have taken hours,
    over a metadata nicety. The generator already drops rather than fails when
    its static hook fires; measurement is a better oracle for the same question.
  - **The static machinery from the previous entry stays and now gets
    cross-checked.** It still acts at generation time and still carries every
    card built without a build record. Where the two disagree — a template
    declaring its query cannot be empty, and then it is — the build names it a
    generator defect and flags `contradicts_claim` in the record, because a
    static rule that says "fine" about a query measured at zero is a bug in the
    rule. Templates that admitted they could not decide
    (`top-dangling`, `sp-within`) set no flag.
  - **Free, and no churn.** The run already happened; a healthy build writes
    byte-identical bytes to one that never measured. Dropping does change the
    content hash (the card is inside it, correctly) — so `--no-card-costs`,
    which skips the run and therefore the check, is no longer hash-neutral on a
    dataset that *has* a useless starter query. The build says so on stderr.
  - A vacuous `COUNT` (`cmp-coverage`'s `total = 76990, have = 0`) binds, so no
    rows-based gate can see it; that class is closed by derivation instead —
    see the `{{LABELED_CLASS}}` change below.

- **A generated starter query can no longer be guaranteed-empty by
  construction.** The library instantiated each `{{PLACEHOLDER}}` from its own
  ranking and then conjoined the results, so two substitutions that were each
  certainly *present* could describe parts of the graph that never meet. Three
  templates shipped queries that could not match a statement on **published,
  plain default-graph** files:
  - `lb-labels` joined the most populous class to the most-used label
    predicate. `mtg`'s top class is `mtg:Ruling`, which carries no
    `schema:name`; `hugging-face`'s is `hf:Model`, while `rdfs:label` sits only
    on the embedded ontology terms. Both returned **0 rows**. The class is now
    `LABELED_CLASS` — the most populous class a `class_links` row *proves*
    carries the predicate — with a class-free fallback when the card can prove
    none. Where the top class is labelled (the common case) the emitted SPARQL
    is byte-identical to before.
  - `top-reach` walked the most frequent predicate from the busiest subject,
    two things nothing ties together: **0 rows** on `hugging-face`. It now
    seeds the path from a subject *of* the relation, and picks a relation whose
    objects are proven not to be literals (a `+` over a labelling predicate
    could never walk past one hop anyway).
  - `sp-within` hard-coded `geo:hasGeometry/geo:asWKT` while its gate accepted
    any one of three geometry signals. `geoadmin` hangs `geo:asWKT` straight
    off each District and has no `geo:hasGeometry` at all: **0 rows** on 52,959
    geometries. The path is now read from the data's actual shape.
  - Also: `cmp-coverage` measured labelling completeness of the wrong class
    (`76990 / 0` on mtg, now `34633 / 34633`); `lk-sameas` listed three of the
    four alignment predicates its gate accepts; `lk-external` and `top-in-hubs`
    are now gated on a witness that the filter/grouping keeps something.
  - The rule is enforced rather than remembered: capabilities that meet in a
    body must be **jointly derived**, every template declares *why* it cannot
    return zero rows, and the three that genuinely cannot know say so with a
    reason. Re-carding `lombardi`, `mtg` and `geoadmin` with the fixed
    generator gives 23/23, 23/23 and 22/22 starter queries returning rows.

### Added

- **`rete card-audit --measure` runs the starter queries instead of reasoning
  about them, and can write what they cost back into the file.**
  - The static audit has a ceiling it cannot raise: nothing in a card ties a
    subject to a predicate, and nothing records which objects are also
    subjects, so `top-reach` and `top-dangling` are undecidable **by
    construction** — 79 of 96 audited files were left undecided on `top-reach`
    alone. `--measure` opens the file cold, runs each shipped query, and
    reports rows, bytes and range requests beside the card's verdict. The two
    are never merged: one is what a card can prove, the other is what the file
    did.
  - It is the **same measurement a build records** (`measure_query`, shared
    with `rete build`), not a second copy of it. That is what makes the figures
    comparable: where a file already carries a build record, the command checks
    itself against it and prints `= build record` / `!= build record`. On
    `switzerland-fedlex.rete`, the one published file that has a record, all
    ten queries reproduce it byte-for-byte and request-for-request.
  - **Local or remote, and the output says which.** `bytes`/`requests` are the
    same quantity through a file handle and through HTTP — no block cache is in
    the stack, so the range sequence follows layout and query, not transport —
    but only the remote run pays for them. The transport is printed above the
    table and stored in `measurement.transport`.
  - It is a download, so it has a leash: `--only <ids>` measures a subset and
    `--max-mb N` abandons a query that asks for more, reporting the
    abandonment with the bytes it spent.
  - **`--write-costs`** records the run in the build-info section, so the next
    reader gets the figures from the CARD tier (two range requests) instead of
    re-measuring. The section is outside the content hash, so the file keeps
    its identity — same checksum, `rete verify` still passes, N-Quads
    byte-identical — but it sits right after the card, so the file is rewritten
    end to end to make room. Proved on published files: `tree-city-inventory`
    (25 MB) in 11 s including the measurement, +2,007 bytes, same `079f5d5f…`
    checksum, 569,694,820 bytes of sorted N-Quads identical; `switzerland-fedlex`
    (1.04 GB) in 381 s, +32 bytes, same `b2ddf84b…` checksum. The rewrite is a
    bounded-buffer copy — the RAM goes into *running* the queries (eager
    evaluation: `ng-list`'s 497,905 rows alone peak at 3.2 GiB, the whole fedlex
    run at 14.2 GiB), which is still under a `repyramid` re-card's ≈36 GiB
    prediction for that file and needs no staged N-Quads at all. It refuses when
    a query measured zero rows (that file needs a re-card, which rewrites it
    anyway and fixes the queries too), when a run did not finish, and when
    `--only` measured a subset.
  - `rete_core::plan_build_info` exposes the splice arithmetic the in-memory
    `attach_build_info` already used, so the streaming rewriter derives its
    header from the same rule rather than a second copy of it.
- **A card's `description` is Markdown, and can be as long as a README section.**
  - The 🏷 Card viewer renders **headings, bulleted and numbered lists (nested by
    indentation), block quotes, horizontal rules, fenced code and links** — the
    same small renderer that already draws `text/markdown` result cells, so
    there is one grammar and one escaping path, not two. Headings are shifted
    **under** the modal's own heading, so a published file can never inject an
    `<h1>` into someone else's page outline.
  - **Raw HTML is not a description format, deliberately.** A card is
    third-party data — it arrives inside a file someone else published — so a
    `<script>` (or an `onerror=` on an `<img>`) in a description would be
    remote code execution in every reader's browser, on every open. HTML is
    escaped and shown as text; `javascript:` links degrade to text. Markdown
    buys the formatting with none of that.
  - Every surface that has room for **one line** — the dataset sidebar, the
    picker blurb, the header tagline, the plaza tile and hero, the social/OG
    text — shows the same description with its block markers removed rather
    than leaking `## ` into a paragraph. Only the card viewer renders blocks.
  - **Writing one**: `--card-file` now accepts `"description"` as an **array of
    lines**, joined with newlines, so a Markdown description does not have to be
    hand-escaped into a JSON string. It is input sugar only — the card stores
    one string either way, so `rete card --json` still feeds straight back into
    `--card-file`. `--description "$(cat description.md)"` and the Build panel's
    textarea work too.
  - `description` is now **bounded at 8 KiB**, the same budget as the `extra`
    bag and for the same reason: both ride in the metadata section every
    CARD-tier reader fetches on every open. Over the cap the build fails loudly
    rather than truncating. Readers never validate, so existing files are
    unaffected. `rete card` indents a multi-line description to its value column.
- **The Dataset Card is now interoperable and auditable.** (#153)
  - A new **build-info section** (kind `7`, laid out right after the card so
    both arrive in the CARD tier's one header + one range read) records what no
    card carried before: the build timestamp (`SOURCE_DATE_EPOCH` honored), the
    `rete` that wrote the file, the flags in force (`--no-pyramid`, codec,
    `--memory-budget-mb`, `--materialize`/`--reason`, the card's top-N cap), and
    **measured starter-query costs** — bytes + range requests (portable
    properties of layout + query) paired with a wall-clock `debug_ms` stored
    with its context (engine, transport, one machine) as a reference, not a
    guarantee. The section is **deliberately outside the content hash**: two
    builds of identical data still hash identically, and stripping the section
    yields byte-identical images. Cardless builds are unchanged, byte-for-byte.
    `--no-card-costs` skips the measurements.
  - **Curated identity and provenance fields** on the card (via `--card-file`):
    `version`, `creators` (ORCID IRIs), `publisher` (ROR IRI), `canonical_url`,
    `sparql_endpoint`, `source_date`, `derived_from`, `doi`, `cite_as` — all
    deterministic, all inside the hash, all joinable against the published
    ORCID/ROR graphs.
  - **`rete card --format jsonld`** (and `card-url`) projects the card to
    JSON-LD — VoID for the graph (`void:triples`, partitions, `void:vocabulary`,
    `void:sparqlEndpoint`, `void:dataDump`), schema.org for the descriptive
    header, PROV-O for origin (`prov:wasDerivedFrom`, `prov:wasGeneratedBy` with
    the build activity), and a small `rete:` namespace for what no standard
    covers. The card stays plain JSON at rest; the projection is derived on
    demand, so nothing can drift. **`--format croissant`** emits the
    honestly-mappable Croissant subset — descriptive header, licence, creators,
    the `.rete` as a `cr:FileObject` distribution — with **no `recordSet`**
    (Croissant models tables; an RDF graph has no records) and no fabricated
    `sha256`.
  - A **one-row starter query** (`ov-one-row`) in every generated library: the
    unambiguous "did this file open and answer?" smoke test, graph-scope aware,
    where a `COUNT` honestly answers `0` on a named-graph-only file and reads
    as failure.
  - The card records `top_n`, the cap its profile lists were derived under —
    the number `truncated: true` was hinting at without stating.

### Fixed

- **16 playground dataset descriptions showed their own markup as text.** They
  were written as raw HTML back when the description renderer honoured it;
  since the renderer became escaping-only, `hugging-face` opened with a literal
  `<a href="https://huggingface.co" target="_blank"…` in the picker, the sidebar
  and the header tagline. All sixteen are now Markdown — `<b>`→`**`, `<i>`→`*`,
  `<code>`→backticks, `<a href>`→`[text](url)`, `&amp;`/`&lt;`/`&nbsp;`→the
  characters themselves — so the 137 bold spans, 17 italics, 159 code spans and
  13 links are real elements again. Wording is untouched and the conversion is
  inline-only: every one still renders as exactly one paragraph, so no picker
  row or sidebar `<p>` changes shape.
- **The social-preview reducer no longer eats angle-bracket prose.** `plain()`
  still stripped HTML from a description, a leftover from when the catalog held
  it, and its tag pattern also matched every angle-bracket phrase the authors
  actually write: `<< ?a rdf:predicate ?b >>` (RDF-star), `rete <command>
  --help`, `gbif.org/occurrence/<id>`, `deps.dev/<system>/<name>/<version>`,
  `?node <- edge -> ?node`. Nineteen `og:description` / JSON-LD abstracts were
  silently truncated to nonsense by it. A description is Markdown now, so the
  HTML branch is gone and the brackets survive.

## [0.3.2] - 2026-08-01

No engine change from 0.3.1 — the same code, released again because the 0.3.1
release run could not finish. Two workflow bugs stopped it after the packages
were already on PyPI and npm, so those registries carry 0.3.1 while GitHub
Releases has nothing.

### Fixed

- **The Blender add-on packed and then could not be moved.** The extension built
  correctly — 13,956,498 bytes with all four wheels bundled — and the job died on
  the next line, because `clients/blender/dist` is created by a container running
  as root and the runner user cannot unlink from it. (#129)
- **The browser WASM bundle copied paths that had moved.** It still named
  `docs/rete_wasm.js` and `docs/rete_wasm_bg.wasm` at the top level; the ESM pair
  lives in `docs/engine/`. Those are the same two paths #100 corrected in
  `ci.yml`'s parity list — `release.yml` kept the old spelling, and since it only
  runs on a `v*` tag, nothing exercised it in between. (#130)

Both are tag-only code paths, which is what let them rot unnoticed. `release.yml`
now has every path it copies audited.

## [0.3.1] - 2026-07-31

A correctness release. The headline is a SPARQL bug that returned **wrong
answers rather than an error**, so upgrading is not optional for anyone running
sub-queries. It also carries the browser fix for graphs large enough to push the
wasm heap past 2 GiB, and two additions that were already on main.

### Fixed

- **A sub-SELECT's `LIMIT` / `OFFSET` / `DISTINCT` no longer leaks to the outer
  query.** The planner peeled solution modifiers while walking down to the
  projection and did not stop at the sub-query boundary, so
  `SELECT … WHERE { { SELECT … LIMIT 10 } … }` applied that `LIMIT 10` to the
  **outer** result set. The query still succeeded — it just answered a different
  question than the one asked, which is the worst failure mode a query engine
  has. The peel now stops at a `Slice` whenever it is inside a `WHERE` or the
  projection is already bound, and lowers it as a nested plan instead. (#120)
- **A wasm pointer above 2 GiB no longer bricks the async reader.** wasm32
  pointers cross into JS through `i32` imports, so anything allocated past 2 GiB
  arrives sign-extended — a negative number — and `mem.set(bytes, negative)`
  throws `RangeError: offset is out of bounds`. Because wasm memory never
  shrinks, every later read in that worker failed identically: one query ended
  the page session. A remote scan of wikidata-1GB reached a 2050 MB heap and
  produced `dstPtr = -2145787624`. Every pointer the glue dereferences now goes
  through a `>>> 0` normalizer, and a G0 gate check asserts that in both the
  generator and the generated file so regenerating cannot silently drop it.
  (#121)
- **The Claude Code plugin exposed no skills.** Its marketplace source resolved
  only for one of the ways a plugin can be added, so `skills/` was never
  discovered from the plugin root; the manifest is versioned now too. (#119)

### Added

- **`rete estimate`** — project a build's output size, wall time and temporary
  spill *before* committing to it. Cardinality comes from a HyperLogLog sketch
  (2^14 registers, 16 KiB) over a line-aligned sample, so the estimate costs a
  read of the head of the input rather than a full pass. Reported as bands, not
  false precision. (#114)
- **The Python client streams every quad out in bounded memory.**
  `dump_iter()` / `dump_each()` walk a graph without materializing it, so a
  multi-gigabyte `.rete` can be piped into another store — Oxigraph, a triple
  store load, an N-Quads file — from a small resident footprint, and with no
  `unsafe` in the binding. (#118)

### Fixed (build & tooling)

- **The CI wasm-parity gate guards real files again.** Its diff listed
  gitignored directories and two paths that never existed (silent no-ops, which
  is how five different engine builds came to coexist across the shipped
  pages); `docs/engine/` gained a producer (`build_wasm.sh`) and the parity
  list now names exactly the tracked artifacts it regenerates. Workspace and
  python-client fmt/clippy debt cleared; the python lint job's toolchain is
  pinned to the repo's. (#100)

### Changed

- **Every client pin sits on the 0.3.0 engine line and is enforced.**
  `sync_versions.py --check` now also guards the Blender wheel pin and
  test-image floor and the HF Space wheel floor (eight lockstep targets);
  the docs' jsDelivr snippets load `rete-graph@0.3.0`. (#99)
- **Every browser surface rebuilt on the 0.3.0 engine** — playground,
  explore-100mb, the Asyncify pair, explorer, yasgui, lombardi, atlas, the
  plaza engine pair and `docs/engine` — from CI's canonical wasm bytes; the
  deployed playground stamps the exact commit it was built from. (#100)

### Added

- **Shared links now preview.** The playground keeps its state in the URL
  fragment, which no unfurler or search crawler can see, so every deep link used
  to preview as the same anonymous card. Each catalog example now has a page of
  its own at `q/<dataset>-<n>.html` (each dataset at `d/<dataset>.html`) carrying
  Open Graph / Twitter tags and a pre-rendered 1200×630 card — the question, the
  dataset, and **the answer that query really returns** — which then forwards to
  the playground deep link it describes. 🔗 and **Share** hand out those URLs;
  ad-hoc queries still share the deep link. Browse them at `shared.html`.
  The card numbers are measured, not written: `scripts/preview/capture.mjs` runs
  all 637 examples over the 91 published graphs in a real browser and records
  each result, its timing and its range-read cost.
- **Every documentation and application page carries social tags.** `docgen`
  derives each page's description from its own opening paragraph and emits the
  tags plus a rendered card; `scripts/preview/inject_og.mjs` does the same for
  the pre-built apps (playground, yasgui, atlas, the 3D viewers …) and patches
  their `web/*.template.html`, so a rebuild keeps them. Dataset pages also carry
  schema.org `Dataset` JSON-LD. A new G0 gate check fails if any share page,
  card image or tag goes missing.

## [0.3.0] - 2026-07-22

The 0.3.0 engine line: `rete-core`, `rete-cli`, and `rete-wasm` staged for
crates.io (the registry bootstrap is still pending — nothing is on crates.io
yet; `rete-graph` 0.3.0 *is* published to PyPI and npm). It carries the same
code the 1.0 line will ship, but goes out as a 0.x on purpose: it proves the
packaging, the docs builds, and the release automation end to end before any
version has to honour a compatibility promise. The on-disk format is already
stable generation 1; the Rust, CLI, and WASM APIs carry no semver guarantee
until 1.0.0.

### Added

- **Client versions now track the engine.** `rete-graph` on PyPI and npm and the
  R package all carry the engine's `MAJOR.MINOR` (0.3.x), so "same minor" means
  "same engine"; each client keeps its patch component for binding-only fixes.
  `scripts/sync_versions.py` propagates the workspace version and gates drift in
  CI. Every client also exposes the engine build it embeds — `rete_graph
  .__engine_version__` in Python, backed by the new `rete_core::VERSION`.
- **Claude Desktop extension** (`clients/mcpb`): the engine packaged as an
  [MCP Bundle](https://github.com/modelcontextprotocol/mcpb) — nine tools over
  local and published `.rete` graphs, plus offline `build_rete`. Ships as a
  plain `node` bundle (one JS file + the wasm engine), so a single artifact
  covers macOS, Windows and Linux.
- **Lazy `file://` opens in the JavaScript client**: a local `.rete` is read by
  byte range like a remote one, so a multi-gigabyte file is queryable without
  loading it into memory.
- WASM `card` / `card_url` (the index-free Dataset Card tier, two small range
  reads at any file size) and `RemoteGraph::{card, schema, info, graph_names,
  shacl}` — the resident remote handle now covers the full read surface.
- `header_ranges` additionally reports the metadata section's byte range.
- JavaScript client `card()`, `examples()`, `shacl()`, and a `wasm` escape
  hatch to the raw engine exports (client 0.3.0).

- Stable format version 1 with compatibility fixtures and defensive ranged-file readers.
- Publishable `rete-core`, `rete-cli`, and `rete-wasm` crates with Rust 1.87 MSRV.
- Native CLI builds for Linux, macOS, and Windows on x86-64 and ARM64.
- Browser WASM APIs for eager bytes, synchronous range reads, and asynchronous range reads.
- RDF/XML ingestion, named-graph N-Quads, SPARQL, SHACL, reasoning, federation, GeoSPARQL, and Dataset Cards.
- Reproducible playground generation, R2 catalog validation, coverage floors, fuzz targets, and release-gate browser tests.

### Fixed

- **Aggregation streams.** `GROUP BY` / `COUNT` / `SUM` / … fold solutions
  through per-group accumulators instead of buffering every row, so resident
  memory is **O(groups), not O(rows)** — a bare `COUNT(*)` is a single counter,
  and a `GROUP BY` over the 1.38 B-row type slice of the 9.83 B-triple DataCite
  graph completes inside a 4 GiB container (measurements on the benchmark
  page). (#96)
- **`rete info` / `rete card` no longer read the whole file.** Both use the
  CARD tier — the same two small range reads `card-url` performs over HTTP —
  so a 52 GB graph answers in ~1 s under a 1 GiB cap. A single-graph
  `FROM <g>` now borrows that graph's index instead of copying every triple
  into a fresh one. (#97)
- **The PyPI publish job could ship the R2-only Pyodide-legacy wheel**, whose
  platform tag PyPI rejects — the artifact now lives outside the publish job's
  `wheel-*` download glob. (#98)

### Compatibility

- Pre-1.0 `.rete` files are not guaranteed to open. Rebuild source RDF with the matching CLI.
- Files produced by 0.x may still require rebuilding before final 1.0.0. The compatibility promise begins with that release.

### Known limitations

- Browser bindings are single-threaded by default; threaded WASM remains opt-in and requires cross-origin isolation.
- SPARQL results are evaluated eagerly after lazy range reads.
- File federation unions per-file results; it does not perform arbitrary cross-file joins.
- The upstream RDF/XML dependency still resolves `quick-xml 0.37.5`, because every published `oxrdfxml` requires `quick-xml ^0.37`. RUSTSEC-2026-0194 and RUSTSEC-2026-0195 (both availability-only DoS on untrusted RDF/XML input) are therefore carried as documented exceptions in `deny.toml` and the publish preflight, and will be dropped as soon as Oxigraph ships a `quick-xml >= 0.41` bump.

[0.3.0]: https://github.com/caviri/rete/releases/tag/v0.3.0

## Pre-1.0 development history

The crate version and the experimental on-disk format version evolved
independently before 1.0. Each format step was a clean break, so those files
must be rebuilt with the 1.0 toolchain.

### Format & storage

- **Format `v0.4`: six permutation indexes** (SPO/POS/OSP + SOP/PSO/OPS, #57) —
  every triple-pattern shape gets a prefix-routed, co-sorted permutation, the
  precondition for sort-merge joins. Roughly doubles the index payload vs the
  three-permutation `v0.3`; a clean break (rebuild older files).
- Format `v0.3`: the 128-byte header became a **1 KB typed section directory**
  (up to 40 sections; new sections are just new directory entries).
- Opt-in **full-text index** (`TEXT_INDEX` section, kind 6, #55): word → sorted
  subject ids, range-readable per word; `rete build --text-index` +
  `rete search --contains <word…>` (~39× a `FILTER(CONTAINS)` literal scan).
- `rete repyramid` — rebuild a file's pyramid / schema pyramid / card / text
  index in place, straight from the existing `.rete` (no export/build round-trip).

### Query & serve

- **SPARQL 1.1 `SERVICE` federation**: a `SERVICE <endpoint> { … }` block is
  shipped to the remote endpoint and joined on shared variables (SILENT
  honored; transport injected by the host — ureq in the CLI, sync XHR in wasm).
- **`rete serve`** — a live SPARQL 1.1 Protocol endpoint (query **and Update**)
  over one `.rete`: the base file is never mutated, updates append to an
  N-Quads journal, `GET /snapshot.rete` publishes the merged state.
- Nested `SELECT` subqueries; correlated property-path evaluation from a bound
  endpoint; SPARQL 1.1 conformance at 232/309 (75.1%) of the W3C
  query-evaluation suite.
- **GeoSPARQL** filter functions (contains/within/intersects/disjoint/equals +
  distance/envelope) over `geo:wktLiteral` geometry.
- `rete shacl-url` — lazy remote SHACL: validation routed as range reads, only
  each shape's targets fetched (#58).
- Engine rework: lazy pull pipeline over integer slot rows, adaptive
  index-nested-loop joins, top-k ORDER BY — wins or ties Oxigraph on 20/24
  benchmark operators.

### Ecosystem

- Datasets are served **directly from Cloudflare R2 / any range+CORS host**
  (Zenodo DOIs included — the length probe tries `HEAD` first); the docs grew
  a [hosting guide](docs/hosting.md).
- The playground grew to **40+ real datasets** with cross-source joins,
  sharded-dataset fan-out, SQL companions (DuckDB/SQLite/Parquet), semantic
  (RAG) search, a local SPARQL-drafting AI, media-aware result cells, and a
  live-endpoint editing mode over `rete serve` — see the
  [playground guide](docs/playground-guide.md).

## 0.1.0

First tagged minor release. Highlights of the capabilities and the most recent
work; PR numbers reference [github.com/caviri/rete](https://github.com/caviri/rete).

### Format & storage

- Single-file, immutable `.rete` image — dictionary, SPO/POS/OSP permutation
  indexes, and a pyramidal community summary — queryable in place over HTTP
  `Range` requests, no server.
- Tiled permutation sections (format `v0.2`): independently-compressed ~64 KiB
  tiles with a byte-range directory and per-tile zone maps, plus **tile
  synopses** — per-tile min/max of the non-leading columns in a backward-
  compatible trailer (header flag `FLAG_TILE_SYNOPSIS`) so a range reader prunes a
  routed tile by a bound secondary component before fetching it (#51).
- Chunked, front-coded dictionary sections for ranged `term ↔ id` resolution.
- Append-only pyramid-meta blocks: the schema pyramid (semantic zoom), planner
  `query_stats`, characteristic sets / entity shapes, and a bounded label index.

### Query

- SPARQL SELECT / ASK / CONSTRUCT / DESCRIBE with BGPs, OPTIONAL, UNION, MINUS,
  FILTER, BIND, property paths, aggregation, and solution modifiers.
- Cost-based BGP join ordering from the pyramid summary and measured
  per-predicate selectivity (`query_stats`); hash + index-nested-loop joins.
- `rete search` — case-insensitive label **prefix search** from a bounded label
  index, ~22× a `FILTER(STRSTARTS(LCASE(…)))` literal scan (#48).
- Progressive / summary-only answers and a range-read cost preview.

### Reasoning, validation, federation

- Prototype OWL RL / RDFS reasoner (coherence checking + optional materialization).
- SHACL Core validation.
- Federated SPARQL across several `.rete` sources (union + dedup, predicate routing).

### Performance

- Build peak RAM cut ~39% on a 3 M-triple build (stream-parse + drop the raw
  string statements before the pyramid) (#49).
- Louvain community-pyramid build ~2.7× faster (dense-scratch local moving,
  byte-identical output) (#50).
- WASM query-result serialization ~13× less peak heap and ~10× faster
  (direct-to-string envelope instead of a `serde_json::Value` tree) (#52).
- Parallel index/dictionary builds and batch reachability (rayon).

### Tooling

- `rete` CLI (build, inspect, query, reason, shacl, federate, search, …).
- WASM browser client + the static playground.
- Playground **Find a term** picker: browse a graph's classes/predicates (from
  the resident schema card) and search entities by label (lazy over HTTP range on
  remote graphs), with a **values ›** faceted drill that lists a predicate's
  distinct objects — IRIs resolved to labels, cached after the first read.
- Playground **Settings** now shows a **per-file breakdown** of the opt-in
  persistent (IndexedDB) range cache — each cached `.rete` with the share of the
  file held and a fill bar, plus per-file Clear; "Clear all" now also wipes ranges.
- Profilers: `rete-bench --build-mem` (build memory) and `--query-mem`
  (query/serialization memory).
