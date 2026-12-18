//! Native command-line interface.
use crate::commands;
use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use rete_core::cypher;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

pub(crate) const JSON_SCHEMA_VERSION: u8 = 1;

/// `--help` text for the INPUT half of `--quoted-triple-syntax`, shared by
/// `build` and `validate`. The long version is in docs/compatibility.md.
const INPUT_QUOTED_TRIPLE_SYNTAX_HELP: &str = "What `<< s p o >>` means in a Turtle or TriG input: `rdf12` (default) or `rdf-star`, the two values `rete export --quoted-triple-syntax` writes.

  rdf12      RDF 1.2. `<<( s p o )>>` is a triple term; `<< s p o >>` is a reifier
             (`_:r rdf:reifies <<( s p o )>>`). `{| … |}` annotations are read too.
  rdf-star   `<< s p o >>` is a quoted triple, one term. `<<( s p o )>>` is an error.

The same file is a different graph under each. If an input uses `<< s p o >>` and has no `VERSION \"1.2\"`, rete warns when you did not pass this flag. Before 0.8 the default was `rdf-star`. N-Triples, N-Quads and RDF/XML ignore the flag.

See docs/compatibility.md.";

#[derive(Parser)]
#[command(name = "rete", version, about = "Cloud-native RDF graph files")]
struct Cli {
    #[command(flatten)]
    age: commands::age::AgeArgs,
    #[command(subcommand)]
    command: Command,
}

// Parsed once, at startup: a variant's size costs nothing worth boxing for.
#[allow(clippy::large_enum_variant)]
#[derive(Subcommand)]
enum Command {
    /// Generate shell completions and a man page for release archives.
    #[command(hide = true)]
    Generate {
        /// Directory that receives rete.bash, _rete, rete.fish, rete.ps1, and rete.1.
        #[arg(long, value_name = "DIR")]
        output: PathBuf,
    },
    /// Build a `.rete` file from one or more RDF inputs (merged into one file).
    ///
    /// Format is by extension: `.nt`/`.nq`/`.ttl`/`.trig`/`.jelly`/`.jsonld`/`.yamlld`, plus
    /// `.rdf`/`.owl`/`.rdfxml` (RDF/XML — how most OWL ontologies ship). Any input
    /// may be **gzipped** (`.ttl.gz`, `.trig.gz`, …) — compression is detected from
    /// the bytes and decompressed while streaming, so a dump never has to be
    /// expanded to disk first. Use `-` to read stdin (defaults to N-Triples).
    /// `--format` overrides detection for all inputs.
    /// Example: `cat *.nt | rete build - -o out.rete`.
    ///
    /// An input that is a **directory** is read recursively (files in path order,
    /// hidden names and files with no RDF extension skipped) and each file becomes
    /// a named graph named after it: `<urn:rete:file:sub/name>`. Quads that name a
    /// graph keep it. `--merge-files` puts them all in the default graph instead.
    /// Example: `rete build data/ -o out.rete`.
    Build {
        /// Input files, directories, or `-` for stdin; multiple are merged.
        #[arg(required = true, num_args = 1..)]
        inputs: Vec<String>,
        /// Output `.rete` file.
        #[arg(short, long)]
        output: String,
        /// Force input format for all inputs: nt | nq | ttl | trig | rdfxml | jelly |
        /// jsonld | yamlld. `.json`, `.yaml` and `.yml` are not detected by extension.
        #[arg(long, value_parser = ["nt", "nq", "ttl", "trig", "rdfxml", "jelly", "jsonld", "yamlld"])]
        format: Option<String>,
        /// Answer a remote JSON-LD / YAML-LD `@context` from a local file:
        /// `--context https://schema.org/=schema.jsonld`. Repeatable. A build
        /// fetches nothing unless `--fetch-contexts` is also given.
        #[arg(long = "context", value_name = "IRI=FILE")]
        contexts: Vec<String>,
        /// Fetch remote JSON-LD / YAML-LD contexts over HTTP(S) when no
        /// `--context` covers them. Off by default, so a build stays offline and
        /// repeatable.
        #[arg(long = "fetch-contexts")]
        fetch_contexts: bool,
        /// Fold every named graph into the **default graph**, dropping the graph
        /// term. Dumps that put all their data inside named graphs — TriG
        /// exports like SemOpenAlex, most Wikibase and GraphDB dumps — otherwise
        /// answer `?s ?p ?o` with nothing and build an empty pyramid, because in
        /// SPARQL the default graph is not the union of the named ones. It is
        /// also a way to read a directory as one graph (it implies
        /// `--merge-files`).
        #[arg(long = "collapse-graphs")]
        collapse_graphs: bool,
        /// Read a directory's files as if they had been listed one by one: no
        /// graph per file, triples go to the default graph.
        #[arg(long = "merge-files", conflicts_with = "graph_per_file")]
        merge_files: bool,
        /// Put the triples of each input file in a named graph named after the
        /// file (the path as given, extension removed, percent-encoded). This is
        /// what a directory input does by default. Not with `-` (stdin).
        #[arg(long = "graph-per-file", conflicts_with = "collapse_graphs")]
        graph_per_file: bool,
        /// Start of the graph IRI of each file (default `urn:rete:file:`).
        #[arg(long = "graph-base", value_name = "IRI")]
        graph_base: Option<String>,
        /// Treat the blank node labels of all inputs as one namespace: `_:b0`
        /// in two files is one node. For a document cut into several files
        /// (a chunked N-Triples dump). Without it each file's labels are its
        /// own, as RDF says, and `_:b0` of two files are two nodes.
        #[arg(long = "shared-blank-nodes")]
        shared_blank_nodes: bool,
        /// Materialize RDFS/OWL-RL entailments at build time: run the reasoner
        /// over the default graph (subClassOf/subPropertyOf/domain/range,
        /// inverseOf, symmetric/transitive, sameAs) and store the inferred
        /// triples alongside the asserted ones, so they need no query-time
        /// reasoning. Aborts if the graph is logically incoherent.
        #[arg(long)]
        materialize: bool,
        /// Run the OWL RL / RDFS reasoner at build time and stamp the coherence
        /// verdict into the Dataset Card (implies `--card`), so a remote reader
        /// learns the graph's coherence from the index-free card with no compute.
        /// Unlike `--materialize`, this does NOT abort an incoherent graph — it
        /// records `coherent: false` honestly. Combine with `--materialize` to also
        /// bake the inferred triples in. Verify later with `rete reason --verify-card`.
        #[arg(long)]
        reason: bool,
        /// Skip the community pyramid — no pyramid section is written. SPARQL /
        /// SHACL / triple / reachability queries don't use it, so the file stays
        /// fully queryable and is markedly smaller (the pyramid is the largest
        /// section on dense graphs). Only community / summary / progressive
        /// queries need the pyramid.
        #[arg(long = "no-pyramid")]
        no_pyramid: bool,
        /// Community algorithm for the pyramid: `louvain` (default — topological
        /// modularity, single-threaded, byte-identical) or `types` (partition by
        /// `rdf:type` — deterministic, parallelizable, self-naming communities;
        /// falls back to louvain when the graph is untyped). `types` makes a
        /// pyramid feasible on graphs too large for the single-threaded Louvain
        /// build. Neither decides the labels or the schema: those have sections
        /// of their own (`--label-index`, `--no-schema`).
        #[arg(long = "pyramid-algo", value_parser = ["louvain", "types"], default_value = "louvain")]
        pyramid_algo: String,
        /// Build a **full-text index** over the literals: every string-literal
        /// word maps to the literals that carry it, grouped by property, with
        /// term frequency and length (so `text:query` ranks by BM25 and checks a
        /// property from the index), so `rete search <word>` finds entities by
        /// content with no scan. Adds a postings text-index section (section
        /// kind 12; off by default, and it can be large on text-heavy graphs). A
        /// reader older than 0.8 does not open it and scans. Works with
        /// `--memory-budget-mb` too: the section is the same bytes.
        #[arg(long = "text-index")]
        text_index: bool,
        /// Which graphs' literals the full-text index covers: `default` — the
        /// default graph only, the one scope before 0.4.0 — or `all`, the
        /// default graph and every named graph (provenance kept in named
        /// graphs becomes searchable, and `FILTER(CONTAINS(…))` inside
        /// `GRAPH` can use the index). Requires `--text-index`.
        #[arg(
            long = "text-index-graphs",
            value_name = "SCOPE",
            value_parser = ["default", "all"],
            default_value = "default",
            requires = "text_index"
        )]
        text_index_graphs: String,
        /// Index only the literals of this predicate — a full IRI, bare or in
        /// `<…>`. Repeat for several. Requires `--text-index`; not with
        /// `--text-index-exclude`.
        #[arg(
            long = "text-index-include",
            value_name = "IRI",
            requires = "text_index",
            conflicts_with = "text_index_exclude"
        )]
        text_index_include: Vec<String>,
        /// Leave this predicate's literals out of the full-text index — a full
        /// IRI, bare or in `<…>`. Repeat for several (e.g. provenance prose
        /// and stored SPARQL text). The SPARQL `CONTAINS` pushdown and
        /// `text:query` use the index only for predicates it covers.
        /// Requires `--text-index`.
        #[arg(
            long = "text-index-exclude",
            value_name = "IRI",
            requires = "text_index"
        )]
        text_index_exclude: Vec<String>,
        /// Also store word positions in the full-text index, so a phrase
        /// query (`"data science"` in `text:query`) is answered from the
        /// index without reading the literals. Costs index size. Requires
        /// `--text-index`.
        #[arg(long = "text-index-positions", requires = "text_index")]
        text_index_positions: bool,
        /// Fold accents in the full-text index: `Andalucía` is indexed and
        /// searched as `andalucia`. The index records the choice and queries
        /// fold the same way. No stemming. Requires `--text-index`.
        #[arg(long = "text-index-fold-accents", requires = "text_index")]
        text_index_fold_accents: bool,
        /// Write the word index of 0.4.0 to 0.7 (section kind 6, or 11 for some
        /// predicates: word → subject ids) instead of the postings index, for
        /// readers older than 0.8 to use. It has no property, term frequency,
        /// length or position, so `text:query` verifies by reading literals and
        /// scores without length normalisation. Requires `--text-index`.
        #[arg(
            long = "text-index-legacy",
            hide = true,
            requires = "text_index",
            conflicts_with_all = ["text_index_positions", "text_index_fold_accents"]
        )]
        text_index_legacy: bool,
        /// Build a **label index** (a LABEL_INDEX section, kind 8): the display
        /// label of every labelled subject — `rdfs:label`, `skos:prefLabel`/
        /// `altLabel`, `foaf:name`, `dc`/`dcterms:title`, `schema:name`, and
        /// for people with only given/family names `"family, given"` — sorted
        /// for `rete search <prefix>`. No cap; a remote prefix search reads a
        /// few small ranges. Works with `--no-pyramid` and `--memory-budget-mb`.
        /// Off by default: without it the file has no label index at all.
        #[arg(long = "label-index")]
        label_index: bool,
        /// Leave out the **SCHEMA section** (kind 9) — the class hierarchy,
        /// level rollups, coherence axioms, the planner's `query_stats` and the
        /// characteristic sets, written by every build by default (a few
        /// kilobytes, computed without the pyramid).
        #[arg(long = "no-schema")]
        no_schema: bool,
        /// Override the predicate that types subjects with classes for the
        /// schema (default: `rdf:type`; the pyramid's descriptors also fall back
        /// to auto-detection). Use it where `rdf:type` is structural noise —
        /// e.g. Wikidata's `wdt:P31`:
        /// `--type-predicate http://www.wikidata.org/prop/direct/P31`.
        #[arg(long = "type-predicate")]
        type_predicate: Option<String>,
        /// Embed a **Dataset Card** (data-catalog metadata) in the file. Auto
        /// fields — triple/term counts, top predicates and classes, vocabularies
        /// — are derived from the data; the curated fields below are optional.
        /// Any card flag opts in; without one the build is cardless. View it with
        /// `rete card` / `rete info`. See `docs/dataset-cards.md`.
        #[arg(long)]
        card: bool,
        /// JSON file of curated card fields (title/description/license/source/
        /// created/example_queries); implies `--card`. Explicit flags override it.
        #[arg(long = "card-file")]
        card_file: Option<String>,
        /// Card title (implies `--card`).
        #[arg(long)]
        title: Option<String>,
        /// Card license, e.g. `CC0-1.0` (implies `--card`).
        #[arg(long)]
        license: Option<String>,
        /// Card source URL (implies `--card`).
        #[arg(long)]
        source: Option<String>,
        /// Card description (implies `--card`).
        #[arg(long)]
        description: Option<String>,
        /// Card creation date, e.g. `2026-06-08` (implies `--card`).
        #[arg(long)]
        created: Option<String>,
        /// Skip measuring the starter queries' cost figures (bytes / range
        /// requests / reference timing) into the build-info section. Card
        /// builds measure them by default, the memory-bounded build too; each
        /// starter query is run once, cold, against the finished file.
        #[arg(long = "no-card-costs")]
        no_card_costs: bool,
        /// **Memory-bounded external build**: assemble the file within roughly
        /// this many MiB of RAM by cutting the input into disk-spilled chunks
        /// and merging them (the budget decides the number of chunks and the
        /// external-sort run sizes). For graphs too large for the in-RAM build
        /// (`rete build` also switches to it automatically when the estimated
        /// in-RAM working set exceeds half of available memory, unless
        /// `--in-memory` is given).
        /// Its sections are byte-identical to a standard `--no-pyramid`
        /// build's, the SCHEMA section and `--label-index` included. A card is
        /// the full one: derived from the finished sections by streaming them
        /// (what `rete recard` runs, inside this budget) and written, with the
        /// build record, into the card region of the one `0x06` file.
        /// Named graphs are carried through the same spill (the graph leads the
        /// sort key), so a `.nq`/TriG input needs no `--collapse-graphs`.
        /// `--text-index` (any scope) is a second external sort over the
        /// literal words inside the same budget, spilling to the same
        /// `--tmp-dir`. With `--pyramid-algo types` it writes the `rdf:type`
        /// pyramid, read back from the finished index when the default graph's
        /// id-triples fit half the budget (it says when they do not); with
        /// Louvain, the default, it writes no pyramid. Limits:
        /// N-Triples/N-Quads/Turtle/TriG/Jelly only (gzipped or not — RDF/XML,
        /// JSON-LD and YAML-LD must be converted first), and excludes
        /// `--materialize`/`--reason`.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
        /// Force the unbounded in-RAM build even when the estimated working set
        /// exceeds half of available memory (disables the automatic fallback to
        /// `--memory-budget-mb`).
        #[arg(long = "in-memory", conflicts_with = "memory_budget_mb")]
        in_memory: bool,
        /// Directory for the external build's spill files (default: alongside
        /// the output file). Needs free space on the order of the input size.
        #[arg(long = "tmp-dir")]
        tmp_dir: Option<String>,
        /// With `--memory-budget-mb`: continue the build of this output that
        /// stopped (a signal, a full disk, a killed container) from its last
        /// checkpoint, in the same `--tmp-dir`. The input, the output and every
        /// option that changes the file's bytes must be the ones of the
        /// stopped build; `--memory-budget-mb` may change. A build stopped by
        /// SIGINT/SIGTERM exits with code 75 and prints this command.
        #[arg(
            long = "resume",
            requires = "memory_budget_mb",
            conflicts_with_all = ["discard_spill", "no_checkpoint"]
        )]
        resume: bool,
        /// With `--memory-budget-mb`: delete the spill a stopped build of this
        /// output left (the hours of work in it), then build from the start. A
        /// plain build refuses to run beside one.
        #[arg(
            long = "discard-spill",
            requires = "memory_budget_mb",
            conflicts_with = "no_checkpoint"
        )]
        discard_spill: bool,
        /// With `--memory-budget-mb`: no checkpoints. The spill files are
        /// deleted as they are consumed, as before they existed, so the disk
        /// holds less, and a stopped build starts over.
        #[arg(long = "no-checkpoint", requires = "memory_budget_mb")]
        no_checkpoint: bool,
        /// Cluster the subjects of the default graph by class: the subject-leading
        /// permutations (SPO, SOP) are written in `(class, subject, predicate,
        /// object)` order, so the subjects of one class are a few contiguous
        /// tiles rather than one tile in every few thousand. A scan of a class
        /// and the join of its subjects read those tiles (on OpenAIRE: about 7 MB
        /// for the Software records instead of 463 MB); a lookup of one subject
        /// reads a tile in each of up to 33 runs instead of one. Up to 32
        /// classes (those with the most subjects, at least 1,000 each) get a
        /// run; a subject with several classes goes to the rarest one. Answers
        /// are the same either way; `rete convert` without the flag undoes it.
        /// Needs one byte of RAM per subject.
        #[arg(long = "cluster-subjects-by-class")]
        cluster_subjects_by_class: bool,
        /// Emit the `0x08` typed physical literal pages and per-predicate value
        /// zone maps (`P_VALUES`, sections `values-leaves` + `values`): stores
        /// native binary numbers, 38-digit decimals, timestamps, dates and
        /// booleans alongside value-ordered range blocks so numeric/temporal
        /// `FILTER` ranges, aggregates, `ORDER BY`, and DuckDB table scans skip
        /// 64 KiB string dictionary chunks. Older `0x08` readers safely ignore
        /// the optional sections. Off by default.
        #[arg(long = "typed-values")]
        typed_values: bool,
        /// Keep every IRI as text. By default the builder looks for IRIs the
        /// file itself spells out (a subject IRI that is its own objects'
        /// texts put together, byte for byte) and, when that removes at least
        /// 5 % of the file, stores them as a template and rebuilds them from
        /// the index. Ids, order and answers are the same; `rete export` is
        /// slower and a lookup of one such IRI costs two more requests. `rete
        /// info` and the build record say what was found and why.
        #[arg(long = "no-derive-iris")]
        no_derive_iris: bool,
        /// Store files in a **blob section** (format `0x08`, data kind 24):
        /// every `xsd:base64Binary` object of at least MIN_BYTES decoded bytes
        /// (16384 with `--blobs` alone) is kept raw, once per content, instead
        /// of as a dictionary literal. Query answers are unchanged.
        /// `fn:blobRef` gives a stored file's byte range, so a client can read
        /// or stream it with one HTTP range request. Readers older than 0.8.1
        /// refuse a file with the section. Off by default. The value needs
        /// `=`: `--blobs=65536`.
        #[arg(
            long = "blobs",
            value_name = "MIN_BYTES",
            num_args = 0..=1,
            require_equals = true,
            default_missing_value = "16384",
            value_parser = clap::value_parser!(u64).range(1..)
        )]
        blobs: Option<u64>,
        /// **Seal** values under the key in FILE (32 raw bytes, or 64 hex
        /// characters: `rete keygen --seal`). A bare `FILE` is slot 0 and seals
        /// every `xsd:base64Binary` literal, whatever its size: each is encrypted
        /// with AES-256-GCM into the blob section, and the graph keeps a
        /// `rete:sealed` reference. Everything else stays in clear. Repeat as
        /// `SLOT=FILE` (slot 0 to 255) for several keys, each opening its own
        /// part of the file; pair them with `--seal-predicate` and
        /// `--seal-base64`. Implies the blob section (`--blobs=MIN` then applies
        /// only to the values sealing leaves alone). A base64 value that is not
        /// canonical (line breaks, missing padding), or sits inside a quoted triple,
        /// fails the build with the count and the first subject. Readers older
        /// than 0.8.2 refuse a sealed file by name. Read it back with `--key FILE`.
        #[arg(long = "seal-key", value_name = "[SLOT=]FILE")]
        seal_key: Vec<String>,
        /// Seal every literal object of the predicate IRI under the key of SLOT
        /// (`--seal-predicate http://schema.org/email=1`), whatever its datatype
        /// or language: the value becomes a `rete:sealed` term, readable with that
        /// slot's key, and equal values stay one term. A base64Binary value stays a
        /// sealed file. A predicate with an IRI or blank node as an object is
        /// refused by name. Repeatable. Files with sealed literals need a reader that
        /// knows `seal-literals-v1`; older ones refuse them by name.
        #[arg(long = "seal-predicate", value_name = "IRI=SLOT")]
        seal_predicate: Vec<String>,
        /// The slot that seals the `xsd:base64Binary` values no `--seal-predicate`
        /// covers, or `none` to leave them in clear. Without it, a bare
        /// `--seal-key FILE` seals them in slot 0 and `SLOT=FILE` keys leave them in clear.
        #[arg(long = "seal-base64", value_name = "SLOT|none")]
        seal_base64: Option<String>,
        #[command(flatten)]
        encrypt: commands::age::EncryptArgs,
        /// Build a **spatial index** (format `0x08`, `P_SPATIAL`): compact
        /// little-endian ISO WKB geometries clustered along a 64-bit Hilbert
        /// curve behind a 2-level packed static R-tree (`spatial-leaves` +
        /// `spatial`). Accelerates GeoSPARQL `FILTER`s (`geof:sfIntersects`,
        /// `geof:sfWithin`, `geof:sfContains`, `geof:distance`) and
        /// `fn:spatialIntersects` / `fn:spatialWithin` / `fn:spatialNear`.
        #[arg(long = "spatial-index")]
        spatial_index: bool,
        /// Build a **quantized IVF vector ANN index** (format `0x08`,
        /// `P_VECTORS`) over `<https://w3id.org/rete/ns#vector>` literals (and
        /// any predicates named by `--vector-predicate`), enabling SPARQL
        /// `(?s ?score) <https://w3id.org/rete/fn#nearest> ("[...]" k)` over
        /// native and browser HTTP Range readers.
        #[arg(long = "vector-index")]
        vector_index: bool,
        /// Index JSON float-array literals `"[...]"` on this predicate IRI
        /// (bare or `<...>`) in the vector ANN section. Repeatable; requires
        /// `--vector-index`.
        #[arg(
            long = "vector-predicate",
            value_name = "IRI",
            requires = "vector_index"
        )]
        vector_predicate: Vec<String>,
        /// Storage quantization for `--vector-index`: `sq8` (8-bit scalar
        /// quantization, 4× smaller, default) or `f32` (full 32-bit floats).
        #[arg(
            long = "vector-quant",
            value_name = "QUANT",
            value_parser = ["sq8", "f32"],
            default_value = "sq8",
            requires = "vector_index"
        )]
        vector_quant: String,
        /// Distance / similarity metric for `--vector-index`: `cosine`
        /// (L2-normalized cosine similarity, default), `l2` (squared Euclidean
        /// distance), or `dot` (inner product).
        #[arg(
            long = "vector-metric",
            value_name = "METRIC",
            value_parser = ["cosine", "l2", "dot"],
            default_value = "cosine",
            requires = "vector_index"
        )]
        vector_metric: String,
        /// Attach external binary files referenced by
        /// `"relative/path.bin"^^<https://w3id.org/rete/ns#file>` inside `<DIR>`
        /// directly into the `0x08` blob section (`BLOB_DATA`, deduplicated by
        /// BLAKE3-128), rewriting each object to the standard `ns#blob`
        /// reference without base64-encoding assets in `.nt`/`.ttl`. Paths
        /// leaving `<DIR>` (`..`, absolute paths, symlink escapes) are refused.
        #[arg(long = "blobs-dir", value_name = "DIR")]
        blobs_dir: Option<PathBuf>,
        /// Build an on-disk **paged CSR adjacency section** (`0x08` presence
        /// bit `P_CSR`, front kind 12 `csr-leaves`, data kind 28 `csr`):
        /// pre-partitioned ~64 KiB vertex pages over the default graph's
        /// node-to-node edges, streamed directly from sorted `SPO` (and `OSP`
        /// for reverse) tiles with zero intermediate edge vector. Optional
        /// mode via `=`: `--csr=both` (default when `--csr` is passed: forward
        /// `out` + reverse `in`) or `--csr=out` (forward only).
        #[arg(
            long = "csr",
            value_name = "DIRS",
            num_args = 0..=1,
            require_equals = true,
            default_missing_value = "both",
            value_parser = ["out", "both"]
        )]
        csr: Option<String>,
        /// How default-graph subject lookups are stored: `spo` (default — format
        /// `0x08` tiled triple permutations) or `shape` (format `0x09`
        /// shape-columnar subject section, `P_SHAPES`). With `shape`,
        /// `--permutations` defaults to `3` (`SPO/POS/OSP`, dropping the three
        /// merge-join orders `SOP/PSO/OPS`) and also accepts `2` (`POS/OSP`,
        /// omitting `SPO` altogether).
        #[arg(
            long = "subject-layout",
            value_parser = ["spo", "shape"],
            default_value = "spo",
            conflicts_with = "cluster_subjects_by_class"
        )]
        subject_layout: String,
        /// How many index permutations to store: `6` (default for `--subject-layout spo`),
        /// `3` (default for `--subject-layout shape`), or `2` (`POS + OSP`, valid only
        /// with `--subject-layout shape`).
        #[arg(long = "permutations", value_parser = ["2", "3", "6"])]
        permutations: Option<String>,
        /// How to store the **named graphs**. Format `0x07` has one layout,
        /// `quad` (the default): the **quad index** (SPEC.md §6.5), every
        /// named-graph quad stored four times, as GSPO (graph first, behind a
        /// sorted graph directory) and as SPOG, POSG and OSPG (graph last),
        /// with graph names as dictionary terms. `--permutations` is the
        /// default graph's alone: the quad orders are the same four whatever
        /// it says.
        ///
        /// `per-graph` (the `0x05` NAMED_GRAPHS section) is no longer
        /// written and is refused; `rete convert` turns a per-graph `0x05`
        /// file into a quad-index `0x06` one. No effect without named graphs.
        #[arg(
            long = "named-graphs",
            value_parser = ["per-graph", "quad"],
            default_value = "quad"
        )]
        named_graphs: String,
        /// Refuse input containing an IRI the N-Triples/N-Quads `IRIREF` grammar
        /// and RFC 3987 disallow — a raw `[`/`]` outside an IP-literal host, a
        /// second `#`, a space or one of ``<>"{}|^` \``, a `%` not followed by
        /// two hex digits, or no scheme at all.
        ///
        /// **Off by default, and that is deliberate**: rete's reader is
        /// tolerant, published datasets were built through it, and turning the
        /// tolerance into a hard error would stop them building. Without this
        /// flag such IRIs are stored verbatim and the build *reports how many*
        /// it ingested — enough to know the file will not export as valid
        /// N-Quads (see `rete export --sanitize-iris`). With it, the first
        /// offending statement fails the build, naming the IRI and the rule.
        #[arg(long)]
        strict: bool,
        /// What a **Turtle/TriG** `<< … >>` in the INPUT means: `rdf12`
        /// (default) or `rdf-star`. The mirror of
        /// `rete export --quoted-triple-syntax`, same two values.
        #[arg(
            long = "quoted-triple-syntax",
            value_parser = ["rdf12", "rdf-star"],
            long_help = INPUT_QUOTED_TRIPLE_SYNTAX_HELP
        )]
        quoted_triple_syntax: Option<String>,
        #[command(flatten)]
        write: commands::write_args::WriteArgs,
        #[command(flatten)]
        progress: commands::progress::ProgressArgs,
    },
    /// Make a key. `rete keygen --seal` prints 32 random bytes from the OS as 64 hex
    /// characters: save them to a file, keep that file, and give it to
    /// `rete build --seal-key` and, to read the values back, to `--key`. A lost key
    /// cannot be recovered. `rete keygen --age` prints an age identity
    /// (`AGE-SECRET-KEY-1...`) and its recipient (`age1...`) in the format of
    /// `age-keygen`: keep the identity file, give the recipient to
    /// `rete build --encrypt-to` or `rete encrypt -r`, and the identity to `--identity`.
    Keygen {
        /// The key seals base64 values (`rete build --seal-key`).
        #[arg(long, conflicts_with = "age")]
        seal: bool,
        /// An age identity and recipient, for whole-file encryption.
        #[arg(long)]
        age: bool,
    },
    /// Encrypt a file (a `.rete`, or any file) to age recipients or a
    /// passphrase, as a standard age v1 file that `age -d` also reads. A
    /// `.rete.age` opens in every command with `--identity FILE` (or
    /// `--passphrase-env VAR`), local or by URL, with ranged reads: a query
    /// fetches only the 64 KiB chunks it needs. For a passphrase, name the
    /// variable with `--passphrase-env VAR` (the work factor is age's, 2^18).
    Encrypt {
        /// The file to encrypt.
        input: String,
        /// Recipient (`age1...`, from `rete keygen --age`); repeat for several.
        #[arg(short = 'r', long = "recipient", value_name = "RECIPIENT")]
        recipient: Vec<String>,
        /// Output `.rete.age` file.
        #[arg(short, long)]
        output: String,
    },
    /// Decrypt an age file (a path or a URL) to a plain file, with `--identity
    /// FILE` or `--passphrase-env VAR`. The result is byte for byte what
    /// `age -d` gives.
    Decrypt {
        /// The `.rete.age` file or URL.
        input: String,
        /// Output file.
        #[arg(short, long)]
        output: String,
    },
    /// Validate that RDF input(s) parse as well-formed N-Triples/N-Quads/Turtle/
    /// RDF-XML, without building. Reports counts, or fails with a parse error.
    /// Also reports invalid IRIs — parsing and being valid RDF are not the same
    /// claim, and this is where the difference should be visible.
    Validate {
        /// Input files (or `-` for stdin).
        #[arg(required = true, num_args = 1..)]
        inputs: Vec<String>,
        /// Force input format for all inputs: nt | nq | ttl | trig | rdfxml | jelly |
        /// jsonld | yamlld. `.json`, `.yaml` and `.yml` are not detected by extension.
        #[arg(long, value_parser = ["nt", "nq", "ttl", "trig", "rdfxml", "jelly", "jsonld", "yamlld"])]
        format: Option<String>,
        /// Answer a remote JSON-LD / YAML-LD `@context` from a local file:
        /// `--context https://schema.org/=schema.jsonld`. Repeatable. A build
        /// fetches nothing unless `--fetch-contexts` is also given.
        #[arg(long = "context", value_name = "IRI=FILE")]
        contexts: Vec<String>,
        /// Fetch remote JSON-LD / YAML-LD contexts over HTTP(S) when no
        /// `--context` covers them. Off by default, so a build stays offline and
        /// repeatable.
        #[arg(long = "fetch-contexts")]
        fetch_contexts: bool,
        /// Fail on the first invalid IRI instead of counting them (same rule as
        /// `rete build --strict`).
        #[arg(long)]
        strict: bool,
        /// What a **Turtle/TriG** `<< … >>` in the INPUT means: `rdf12`
        /// (default) or `rdf-star`. Same flag, same values, same meaning as on
        /// `rete build`.
        #[arg(
            long = "quoted-triple-syntax",
            value_parser = ["rdf12", "rdf-star"],
            long_help = INPUT_QUOTED_TRIPLE_SYNTAX_HELP
        )]
        quoted_triple_syntax: Option<String>,
        /// Memory budget in MiB (default 512). Validate streams the input, so
        /// what it holds does not grow with the input; the one thing that can is
        /// the set of distinct named graph names, which it counts exactly and
        /// spills to disk past this budget. A JSON-LD / YAML-LD document is
        /// expanded whole and ignores it.
        #[arg(long = "memory-budget-mb", value_name = "MB")]
        memory_budget_mb: Option<u64>,
        /// Directory for that spill (default: the system temporary directory).
        /// Only used when there are more distinct named graphs than the budget
        /// holds.
        #[arg(long = "tmp-dir")]
        tmp_dir: Option<String>,
        #[command(flatten)]
        progress: commands::progress::ProgressArgs,
    },
    /// Estimate a build's output size, wall time and spill **before** running it.
    ///
    /// Streams the input exactly as `rete build` would — parsing every statement,
    /// counting distinct terms with HyperLogLog — but writes nothing. Use
    /// `--sample-mb` to read only a leading slice and extrapolate, which turns a
    /// multi-hour question ("will this 110 GB conversion fit?") into a minute.
    Estimate {
        /// Input files (N-Triples / N-Quads / Turtle / TriG, gzipped or not).
        #[arg(required = true, num_args = 1..)]
        inputs: Vec<String>,
        /// Force input format for all inputs: nt | nq | ttl | trig | jelly.
        #[arg(long, value_parser = ["nt", "nq", "ttl", "trig", "jelly"])]
        format: Option<String>,
        /// Read only this many MiB and extrapolate (default: read everything).
        #[arg(long)]
        sample_mb: Option<u64>,
        /// The `--memory-budget-mb` the real build would use (default 4096).
        #[arg(long)]
        memory_budget_mb: Option<u64>,
        /// Project the size of a `--no-pyramid` build (what the huge graphs use).
        /// A `--memory-budget-mb` build writes no pyramid unless it is given
        /// `--pyramid-algo types`, and that pyramid is a few KB, so with a
        /// budget this changes nothing.
        #[arg(long)]
        no_pyramid: bool,
        /// The build will write a label index (`--label-index`).
        #[arg(long)]
        label_index: bool,
        /// The build will write a text index (`--text-index`, default scope).
        #[arg(long)]
        text_index: bool,
        /// The build will write a Dataset Card (`--card`, `--card-file`): adds the
        /// card region and, unless `--no-card-costs`, the starter-query measurement.
        #[arg(long)]
        card: bool,
        /// The build will pass `--no-card-costs`.
        #[arg(long, requires = "card")]
        no_card_costs: bool,
        /// Statements the estimate builds in memory to measure the file's
        /// sections (about 0.1 GB of memory and 2 to 5 s per million).
        #[arg(long, default_value_t = commands::estimate::DEFAULT_SAMPLE_STATEMENTS)]
        sample_statements: usize,
        /// Print the projection as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Fold several `.rete` files into one, without going back through text.
    ///
    /// Consolidating a sharded dataset used to mean rebuilding from the original
    /// source — re-running the converter and re-parsing every line. This reads
    /// the SHARDS instead: dictionary-encoded and compressed, roughly a quarter
    /// of the bytes, and no RDF parsing at all.
    ///
    /// It does NOT skip the sorting. The dictionary is HDT-style (`shared` /
    /// subject-only / object-only), so a term that is subject-only in one shard
    /// and object-only in another becomes shared in the merge and changes ID
    /// section — the shards' orderings do not survive the remap, and every
    /// permutation is rebuilt. Memory stays bounded: inputs are opened lazily and
    /// the builder spills under `--memory-budget-mb`.
    ///
    /// A card (`--card`, `--card-file`, a curated flag) is the full one, as
    /// `rete build --memory-budget-mb` writes it: derived from the merged
    /// sections by streaming them (what `rete recard` runs, inside this
    /// budget), its starter queries run against them, and written into the
    /// card region with the build record, which names each input by file name, size and
    /// BLAKE3. The inputs' own cards are not carried: the curated fields come
    /// from `--card-file` and the curated flags only.
    Merge {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Input `.rete` files.
        #[arg(required = true, num_args = 1..)]
        inputs: Vec<String>,
        /// Output `.rete` file.
        #[arg(short, long)]
        output: String,
        /// Resident memory budget in MiB (default 4096), the reads of the
        /// inputs included (a quarter of it); the builder spills past it.
        #[arg(long, default_value_t = 4096)]
        memory_budget_mb: u64,
        /// Directory for spill files (default: next to the output).
        #[arg(long)]
        tmp_dir: Option<String>,
        /// Embed a Dataset Card in the merged file.
        #[arg(long)]
        card: bool,
        /// Read the card's curated fields from a JSON file.
        #[arg(long)]
        card_file: Option<String>,
        /// Card title.
        #[arg(long)]
        title: Option<String>,
        /// Card licence.
        #[arg(long)]
        license: Option<String>,
        /// Card source URL.
        #[arg(long)]
        source: Option<String>,
        /// Card description.
        #[arg(long)]
        description: Option<String>,
        /// Card creation date (ISO-8601).
        #[arg(long)]
        created: Option<String>,
        /// Do not run the card's starter queries against the merged file (they
        /// are kept unchecked, and the build record carries no costs).
        #[arg(long = "no-card-costs")]
        no_card_costs: bool,
        #[command(flatten)]
        progress: commands::progress::ProgressArgs,
    },
    /// Print what a `.rete` file's header says: format, counts, codecs, flags and
    /// where each section is, plus the Dataset Card when it has one.
    Info {
        /// Path to the `.rete` file.
        file: String,
        /// Also print the header's fields as Rust Debug output (for a bug report).
        #[arg(long)]
        raw: bool,
        /// Print the layout facts as one JSON object instead: format, size,
        /// content hash, required features and, for a sealed file, its key slots
        /// (key ids, never keys), the predicates each slot seals and the base64 slot.
        #[arg(long)]
        json: bool,
    },
    /// Human-friendly overview: size, counts, graphs, pyramid, top predicates.
    Stats {
        /// Path to the `.rete` file.
        file: String,
    },
    /// Verify a file's content hash (detects corruption/truncation). On a
    /// format 0x06 file every section digest is checked too, and a failure
    /// names the section.
    Verify {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Path to the `.rete` file.
        file: String,
        /// Check only this section of a 0x06..=0x09 file (`dict`, `index`, `quad`,
        /// `labels`, `text`, `pyramid`, `schema`, `shape`, or a `*-leaves` directory).
        #[arg(long)]
        section: Option<String>,
    },
    /// Convert a format 0x05, 0x06 or 0x07 file to format 0x08. The 0x08
    /// dictionary is in the SPARQL order, so every term gets a new id and every
    /// index is written again: the statements are walked through the source and
    /// re-encoded by the memory-bounded builder (label and text index, schema
    /// and the card, with its annex and build record, are kept), inside
    /// `--memory-budget-mb`. A source's community pyramid is written as it is,
    /// not computed again. A format 0x08 input is written again with its
    /// directory leaves cut anew (payload copied).
    Convert {
        /// The 0x05, 0x06, 0x07 or 0x08 input (a path or an http(s) URL).
        input: String,
        /// The 0x08 output path.
        #[arg(short, long)]
        output: String,
        /// Accepted for scripts that set it for a `0x06` output; ignored (`0x07`
        /// and `0x08` are order-major).
        #[arg(long = "quad-clustering", value_name = "MODE")]
        quad_clustering: Option<String>,
        /// Directory for the spill of the sorts (default: alongside the
        /// output). Needs free space of a few bytes per statement and index
        /// order.
        #[arg(long = "tmp-dir")]
        tmp_dir: Option<String>,
        /// Cluster the default graph's subjects by class (`rete build
        /// --cluster-subjects-by-class`). Without it, a clustered input is
        /// written in subject order again.
        #[arg(long = "cluster-subjects-by-class")]
        cluster_subjects_by_class: bool,
        /// Default-graph subject layout of the converted file (`spo` or `shape`).
        /// `--subject-layout shape` writes format `0x09` (`P_SHAPES`) and defaults
        /// `--permutations` to `3` (`SPO/POS/OSP`).
        #[arg(
            long = "subject-layout",
            value_parser = ["spo", "shape"],
            conflicts_with = "cluster_subjects_by_class"
        )]
        subject_layout: Option<String>,
        /// Index permutations to store in the converted file (`2`, `3`, or `6`;
        /// `2` requires `--subject-layout shape`).
        #[arg(long = "permutations", value_parser = ["2", "3", "6"])]
        permutations: Option<String>,
        /// Emit the `0x08` typed physical literal pages and value zone maps
        /// (`rete build --typed-values`).
        #[arg(long = "typed-values")]
        typed_values: bool,
        /// Keep every IRI as text (`rete build --no-derive-iris`), also in a
        /// file the builder would find derivable IRIs in. A derived input
        /// stays derived.
        #[arg(long = "no-derive-iris")]
        no_derive_iris: bool,
        /// Do not build the label index for a file that has only the
        /// pyramid's legacy label block.
        #[arg(long = "no-label-index")]
        no_label_index: bool,
        /// Do not measure the card's starter queries on the converted file.
        /// By default they are measured again (the costs of the old layout no
        /// longer apply) and recorded in the conversion's entry in the build
        /// record.
        #[arg(long = "no-card-costs")]
        no_card_costs: bool,
        /// Memory budget of the re-encode (default 2048) and ceiling for the
        /// cost measurement (a query that passes it stays in the card, flagged
        /// `over_budget`), as for `build`.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
    },
    /// Search a `.rete` for entities. Two modes:
    ///
    /// • **Label prefix** (default): the subjects whose label starts with
    ///   `prefix` (case-insensitive), from the LABEL_INDEX section
    ///   (`build --label-index`) — no literal scan, the fast path for
    ///   autocomplete. A file built without it has no label index.
    ///
    /// • **Full-text** (`--contains <word>…`): subjects whose literals contain
    ///   **every** given word (whole-word, case-insensitive — AND), from the
    ///   TEXT_INDEX section (`build --text-index`). `--contains-prefix einst`
    ///   additionally requires a word starting with `einst`. On a remote file
    ///   only the queried posting lists are fetched, not the whole index.
    Search {
        /// Path to the `.rete` file.
        file: String,
        /// Case-insensitive label prefix (empty matches the first `--limit`).
        #[arg(default_value = "")]
        prefix: String,
        /// Full-text: require each WORD to appear in the subject's literals (AND).
        #[arg(long = "contains", num_args = 1.., value_name = "WORD")]
        contains: Vec<String>,
        /// Full-text: also require a literal word starting with this prefix.
        #[arg(long = "contains-prefix", value_name = "PREFIX")]
        contains_prefix: Option<String>,
        /// Maximum number of matches to print.
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// Emit `{schemaVersion:1,matches:[…]}` JSON. Prefix matches contain
        /// `label` + `subject`; full-text matches contain `subject`.
        #[arg(long)]
        json: bool,
    },
    /// Search a **remote** `.rete` over HTTP range reads — the counterpart of
    /// `rete search`, with the same two modes and the same output.
    ///
    /// Opens for **search only**: the header and the subject halves of the
    /// dictionary, then the TEXT_INDEX token table on the first `--contains`
    /// and one range request per posting list and per dictionary chunk holding
    /// a hit. The index tile directories a SPARQL open must fetch to route, and
    /// the object-only dictionary directory that dominates a normal open on a
    /// literal-heavy graph, are both skipped — so this is by far the cheapest
    /// way to find an entity by its text in a file you have not downloaded.
    /// Bare (label-prefix) mode faults the pyramid instead.
    SearchUrl {
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        /// Case-insensitive label prefix (empty matches the first `--limit`).
        #[arg(default_value = "")]
        prefix: String,
        /// Full-text: require each WORD to appear in the subject's literals (AND).
        #[arg(long = "contains", num_args = 1.., value_name = "WORD")]
        contains: Vec<String>,
        /// Full-text: also require a literal word starting with this prefix.
        #[arg(long = "contains-prefix", value_name = "PREFIX")]
        contains_prefix: Option<String>,
        /// Maximum number of matches to print.
        #[arg(long, default_value_t = 20)]
        limit: usize,
        /// Emit `{schemaVersion:1,matches:[…]}` JSON, as `search` does.
        #[arg(long)]
        json: bool,
    },
    /// Print the embedded Dataset Card (data-catalog metadata), if the file has
    /// one — title/license/source, counts, top predicates and classes,
    /// vocabularies, the content-hash checksum, and (when present) the build
    /// record: when it was built, by which `rete`, with which flags, and what
    /// the starter queries cost. `--json` emits the raw card; `--format jsonld`
    /// projects it to JSON-LD (VoID + schema.org + PROV-O — already RDF);
    /// `--format croissant` emits the honestly-mappable Croissant subset.
    Card {
        /// Path to the `.rete` file.
        file: String,
        /// Emit the card as JSON instead of the human catalog view.
        #[arg(long)]
        json: bool,
        /// Also read the card annex (format 0x07): the fields too big for the
        /// hot card (`extra`, `description` over 8 KiB), one more cold read.
        #[arg(long)]
        full: bool,
        /// Output format: json | jsonld | croissant (default: human text).
        #[arg(long, value_parser = ["json", "jsonld", "croissant"])]
        format: Option<String>,
        /// The file's sha256 (hex), for `--format croissant`: Croissant requires
        /// an md5/sha256 on every FileObject and a file cannot carry its own —
        /// supply it from outside (`sha256sum file.rete`) for a fully
        /// validator-clean document.
        #[arg(long)]
        sha256: Option<String>,
    },
    /// Fetch just the embedded Dataset Card over HTTP — reads only the header and
    /// the metadata + build-info range (the index-free CARD tier), never the
    /// dictionary or index. The cold-start self-description, fetched in two
    /// small range requests.
    CardUrl {
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        /// Emit the card as JSON instead of the human catalog view.
        #[arg(long)]
        json: bool,
        /// Also read the card annex (see `rete card --full`): one more range.
        #[arg(long)]
        full: bool,
        /// Output format: json | jsonld | croissant (default: human text).
        #[arg(long, value_parser = ["json", "jsonld", "croissant"])]
        format: Option<String>,
        /// The file's sha256 (hex), for `--format croissant` (see `rete card`).
        #[arg(long)]
        sha256: Option<String>,
    },
    /// Audit the starter queries a Dataset Card **already ships**: which of them
    /// still answer on the file that carries them, which provably return
    /// nothing, and which no card can decide. Reads the CARD tier only (two
    /// range requests), so a published multi-GB file costs tens of KB to check
    /// — the point being that you do not have to re-card a catalog to find out
    /// which of its files greet a newcomer with zero rows.
    ///
    /// `--measure` runs the queries instead of reasoning about them, reporting
    /// rows, bytes and range requests per query — the figures a build records
    /// in its `query_costs`, measured the same way, so the two are comparable.
    /// That costs real reads (`--only`/`--max-mb` bound them), and it settles
    /// the templates a card cannot decide at all.
    CardAudit {
        /// A `.rete` file (local path or `http(s)://` URL), or a card JSON
        /// document from `rete card --json` / `rete card-url --json` (`-` for
        /// stdin). `--measure` needs the file itself.
        path: String,
        /// Emit one JSON object with every finding instead of the text table.
        #[arg(long)]
        json: bool,
        /// Run each starter query cold and report what it cost. Local path =
        /// free but only as honest as your copy; `http(s)://` = what a reader
        /// really pays. The output names which it was, either way.
        #[arg(long)]
        measure: bool,
        /// Measure only these query ids (repeatable, or comma-separated).
        #[arg(long, value_delimiter = ',')]
        only: Vec<String>,
        /// Abandon a query once it has asked for this many MB (0 = no cap;
        /// fractions allowed). A remote measurement is a download; this is the
        /// leash — and "costs more than N MB" is itself an answer.
        #[arg(long, default_value_t = 0.0)]
        max_mb: f64,
        /// Record the measurement in the file's build-info section. Implies
        /// `--measure`; local files only. Build info sits **outside** the
        /// content hash, so the file keeps its identity — but the section sits
        /// beside the card, so the file is rewritten end to end to make room.
        #[arg(long)]
        write_costs: bool,
        /// Let `--write-costs` proceed even though a starter query measured
        /// zero rows.
        #[arg(long, requires = "write_costs")]
        allow_empty: bool,
    },
    /// Give a finished `.rete` a new Dataset Card **without rebuilding it**.
    ///
    /// Derives the profile and the starter queries by streaming the file's own
    /// sorted sections (memory: the reader's caches plus one byte per subject,
    /// not the statements), runs each starter query against the file inside
    /// the starter byte budget, then rewrites the file with only the card and
    /// the build record replaced — every other section copied byte for byte,
    /// the header's offsets fixed, the content hash recomputed (the card is
    /// inside it). The curated fields come from `--card-file` and the curated
    /// flags, as `rete build --card-file` takes them, or from the input card
    /// verbatim with `--keep-curated`; an input card with curated fields and
    /// neither option is refused, never silently stripped.
    ///
    /// `--in-place` skips the copy. On a format 0x06 file the new card and
    /// build record go into the free part of the card region, beside the old
    /// pair, and then the 128-byte header is rewritten to point at them: no
    /// data byte is read or moved. If the pair does not fit, the file is
    /// copied once with a fresh card region and renamed over the input. On a
    /// 0x05 file the pair is appended after the last section and the 1 KiB
    /// header is rewritten; the old card stays behind as dead bytes.
    Recard {
        /// The `.rete` to re-card (read only, unless `--in-place`).
        file: String,
        /// Output path. Must not exist. Not with `--in-place`.
        #[arg(
            short,
            long,
            required_unless_present = "in_place",
            conflicts_with = "in_place"
        )]
        output: Option<String>,
        /// Re-card the file itself instead of writing a new one: write the
        /// new card and build record beside the old ones, sync, then rewrite
        /// the header (128 bytes on 0x06, 1 KiB on 0x05) and sync. A crash
        /// before the header write leaves the old file, readable as it was;
        /// after it, the new one.
        #[arg(long = "in-place")]
        in_place: bool,
        /// JSON file of curated card fields (same document as `build --card-file`).
        #[arg(long = "card-file", conflicts_with = "keep_curated")]
        card_file: Option<String>,
        /// Carry the input card's curated fields — title, licence, description,
        /// creators, example queries, the `extra` bag, … — verbatim.
        #[arg(long = "keep-curated")]
        keep_curated: bool,
        /// Card title (overrides `--card-file`).
        #[arg(long, conflicts_with = "keep_curated")]
        title: Option<String>,
        /// Card license (overrides `--card-file`).
        #[arg(long, conflicts_with = "keep_curated")]
        license: Option<String>,
        /// Card source URL (overrides `--card-file`).
        #[arg(long, conflicts_with = "keep_curated")]
        source: Option<String>,
        /// Card description (overrides `--card-file`).
        #[arg(long, conflicts_with = "keep_curated")]
        description: Option<String>,
        /// Card creation date (overrides `--card-file`).
        #[arg(long, conflicts_with = "keep_curated")]
        created: Option<String>,
        /// Do not run the starter queries (nothing then checks that they
        /// answer on this file, and the build record carries no costs).
        #[arg(long = "no-card-costs")]
        no_card_costs: bool,
        /// Cache budget for reading the file while deriving the card, in MiB.
        /// The derivation's own memory is one byte per subject on top of it
        /// (two past 255 classes).
        #[arg(long = "memory-budget-mb", default_value_t = 1024)]
        memory_budget_mb: u64,
        /// Re-read the written file and check its content hash before moving
        /// it into place (one more read of the file).
        #[arg(long)]
        verify: bool,
        #[command(flatten)]
        progress: commands::progress::ProgressArgs,
    },
    /// List the named graphs in a dataset.
    Graphs {
        /// Path to the `.rete` file.
        file: String,
    },
    /// Export the dataset as RDF text.
    ///
    /// Two of the four formats keep every graph:
    ///
    /// * `nq` (default) — N-Quads, one statement per line, lossless.
    /// * `trig` — TriG: Turtle syntax plus `GRAPH <g> { … }` blocks. Lossless
    ///   like N-Quads, and substantially smaller, because a subject and its
    ///   namespaces are written once instead of once per statement.
    ///
    /// The other two carry no graph term, so they serialize ONE graph, chosen by
    /// `--graph` if given and otherwise the default graph (the exact rule, and
    /// which graph was picked, is reported on stderr):
    ///
    /// * `ttl` — Turtle.
    /// * `jsonld` — expanded JSON-LD.
    ///
    /// `nq`, `ttl` and `trig` stream: peak memory follows `--memory-budget-mb`,
    /// not the size of the graph. `jsonld` builds the whole document in memory.
    Export {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Write sealed values as `rete:sealed` literals when no `--key` opens
        /// them. Without it, an export of a sealed file that is not opened by a key
        /// fails by name: the dump would look complete and hold no values.
        #[arg(long = "allow-sealed")]
        allow_sealed: bool,
        /// Path to the `.rete` file.
        file: String,
        /// Output format: nq | ttl | trig | jsonld | hdt.
        #[arg(long, value_parser = ["nq", "ttl", "trig", "jsonld", "hdt"], default_value = "nq")]
        format: String,
        /// Export ONE graph: a named-graph IRI, or the empty string for the
        /// default graph. Omit for the default graph plus every named graph.
        #[arg(long)]
        graph: Option<String>,
        /// Export only triples with this subject (bare IRI or N-Triples token).
        #[arg(long)]
        subject: Option<String>,
        /// Export only triples with this predicate (bare IRI or N-Triples token).
        #[arg(long)]
        predicate: Option<String>,
        /// Export only triples with this object (bare IRI or N-Triples token,
        /// e.g. `'"text"@en'`).
        #[arg(long)]
        object: Option<String>,
        /// Percent-encode IRIs the N-Triples/N-Quads grammar and RFC 3987
        /// disallow, so the dump loads into a strict store (Oxigraph, Jena,
        /// GraphDB) instead of being rejected — and a bulk loader rejects the
        /// whole *chunk*, not the line.
        ///
        /// **Off by default because it changes the data.**
        /// `<http://ex/a[b]>` is written as `<http://ex/a%5Bb%5D>`, which is a
        /// different IRI: the dump no longer joins against the graph it came
        /// from, and rete → store → rete stops being the identity. That is a
        /// call for whoever exports, which is why it is a flag. What it did is
        /// reported on stderr, per class.
        ///
        /// An IRI with **no scheme** cannot be repaired by escaping (resolving
        /// it needs a base IRI the file never recorded). Those are counted,
        /// reported, and written verbatim — the dump is then still not valid
        /// N-Quads, and the summary says so.
        #[arg(long = "sanitize-iris")]
        sanitize_iris: bool,
        /// Write every IRI in full, with no `@prefix` declarations (Turtle and
        /// TriG only).
        ///
        /// By default those two formats abbreviate IRIs to QNames — `rdfs:label`
        /// rather than `<http://www.w3.org/2000/01/rdf-schema#label>` — using
        /// well-known prefixes plus the namespaces that a bounded sample of the
        /// data shows are actually frequent in it. That is where most of the size
        /// win over N-Quads comes from, since the namespace is the repeated part
        /// of an IRI.
        ///
        /// Turn it off for a consumer that cannot resolve QNames, or to diff two
        /// dumps term by term. The graph is identical either way; only the
        /// spelling changes.
        #[arg(long = "no-prefixes")]
        no_prefixes: bool,
        /// Compress the dump as it is written: none (default) | zstd | gzip.
        ///
        /// The compression is STREAMING — the codec sits in the writer chain, so
        /// `--memory-budget-mb` still bounds peak memory and a dump far larger
        /// than RAM still works. Nothing is buffered to be compressed afterwards.
        ///
        /// Prefer `zstd`: on rete's own export output it compresses better than
        /// gzip while being several times faster at both ends, which is the trade
        /// that matters for a dump written once and read many times. `gzip` is
        /// here for consumers that only accept it.
        ///
        /// **stdout becomes binary.** Every note and report this command prints
        /// already goes to stderr, so `rete export … --compress zstd > dump.nq.zst`
        /// is safe — but do not pipe it into something expecting text.
        ///
        /// Applies to the text formats (nq, ttl, trig, jsonld).
        #[arg(long, value_parser = ["none", "zstd", "gzip"], default_value = "none")]
        compress: String,
        /// Compression level for `--compress` (zstd -7..=22, gzip 0..=9).
        ///
        /// Defaults to 6 for both. For zstd that is deliberately not the
        /// library's own default of 3: measured on rete export output, 3 -> 6
        /// takes a further ~7% off the file for ~35% more time, while 6 -> 12
        /// buys ~2% for over four times the time. 6 is the knee of that curve.
        ///
        /// Negative zstd levels trade ratio for speed and are accepted — they are
        /// a reasonable choice for a dump that will be read once.
        #[arg(long = "compress-level", allow_negative_numbers = true)]
        compress_level: Option<i32>,
        /// Load the whole file into memory instead of streaming it from disk
        /// (faster for small files, needs RAM ~= file size; the default streams
        /// through the lazy ranged reader and is bounded).
        ///
        /// Export opens the `.rete` through the lazy ranged reader by default, so
        /// peak RSS does not scale with the whole file — the eager load held the
        /// entire image resident (~3 GB per GB of file), which OOMs on the large
        /// scholar dumps. The dump is byte-identical either way; this flag only
        /// trades RAM for speed on files small enough to fit.
        #[arg(long = "in-memory")]
        in_memory: bool,
        /// Bound peak memory to about N MiB (default 4096). The ranged reader's
        /// decompressed-dictionary chunk cache and index tile cache are capped
        /// to a share of N and evict least-recently-used bodies, so a full dump
        /// no longer keeps the whole decompressed dictionary resident — the old
        /// floor that scaled RSS with file size and OOM'd 50-GB-class files.
        /// The open's fixed chunk and tile directories are charged against N
        /// too, so peak RSS stays close to N MiB — unless N is below those
        /// directories plus ~300 MiB (the dictionary cache keeps a 64 MiB
        /// floor). See "What --memory-budget-mb bounds" in docs/cli.md;
        /// `RETE_MEM_TRACE=<seconds>` prints RSS against the caches on stderr.
        ///
        /// A smaller budget costs extra decompression passes but the same
        /// output; `0` means unlimited (no eviction). Ignored with `--in-memory`
        /// (which reads the whole file and is unbounded by definition). The dump
        /// is byte-identical at every budget — this only trades memory for time.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
        /// Which surface a **quoted triple** is written in (nq, ttl, trig):
        /// `rdf12` (default) or `rdf-star`. Both are supported output surfaces
        /// and rete re-ingests either losslessly; they differ in who else can
        /// read the dump.
        ///
        /// * `rdf12` — `<<( s p o )>>`, the ratified RDF 1.2 **triple term**.
        ///   This is what current parsers read: oxttl 0.2 and everything built
        ///   on it, including the `oxigraph` CLI the scholar export driver uses
        ///   as its independent referee. The default, because the alternative
        ///   is a dump no current tool accepts.
        /// * `rdf-star` — `<<s p o>>`, the RDF-star community-group surface,
        ///   which is also the token rete stores. Read by the oxrdf 0.2 /
        ///   oxttl 0.1 generation — the one before RDF 1.2 — and by
        ///   Jena and GraphDB's RDF-star modes. Choose it for a consumer on
        ///   that stack, or to diff a dump against the dictionary term for
        ///   term.
        ///
        /// Beware what the *other* surface does in each format: an RDF 1.2
        /// parser **rejects** `<<s p o>>` in N-Quads, but in Turtle/TriG reads
        /// it as a *reifier* — one statement silently becomes two, with a blank
        /// node where the triple term was. An RDF-star parser rejects
        /// `<<( s p o )>>` everywhere. Pick the one your consumer speaks.
        ///
        /// Files with no quoted triples are unaffected: the header says so in
        /// one bit and the dump is byte-identical either way.
        ///
        /// RDF 1.2 places a triple term in **object position only**. A graph
        /// with a quoted triple in subject position has no RDF 1.2 spelling, so
        /// `rdf12` refuses it by name rather than writing a dump no parser
        /// accepts; `rdf-star` writes it. `--format hdt` and `--format jsonld`
        /// have no term kind for a quoted triple at all and refuse outright.
        #[arg(
            long = "quoted-triple-syntax",
            value_parser = ["rdf12", "rdf-star"],
            default_value = "rdf12"
        )]
        quoted_triple_syntax: String,
    },
    /// Rebuild a `.rete`'s pyramid in place, reading triples straight from the
    /// file (no `export | build` N-Quads round-trip). Use to add a schema
    /// pyramid to a file built before it existed.
    Repyramid {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Path to the input `.rete` file.
        file: String,
        /// Output path for the rebuilt `.rete`.
        #[arg(short, long)]
        output: String,
        /// Override the type predicate for the schema pyramid (e.g. Wikidata's
        /// `wdt:P31`); same semantics as `build --type-predicate`.
        #[arg(long = "type-predicate")]
        type_predicate: Option<String>,
        /// Community algorithm for the rebuilt pyramid: `louvain` or `types`
        /// (same semantics as `build --pyramid-algo`).
        #[arg(long = "pyramid-algo", value_parser = ["louvain", "types"], default_value = "louvain")]
        pyramid_algo: String,
        /// Build a full-text (word/CONTAINS) index over the literals as a
        /// postings text-index section; same semantics as `build --text-index`.
        #[arg(long = "text-index")]
        text_index: bool,
        /// Which graphs' literals the full-text index covers: `default` — the
        /// default graph only, the one scope before 0.4.0 — or `all`, the
        /// default graph and every named graph (provenance kept in named
        /// graphs becomes searchable, and `FILTER(CONTAINS(…))` inside
        /// `GRAPH` can use the index). Requires `--text-index`.
        #[arg(
            long = "text-index-graphs",
            value_name = "SCOPE",
            value_parser = ["default", "all"],
            default_value = "default",
            requires = "text_index"
        )]
        text_index_graphs: String,
        /// Index only the literals of this predicate — a full IRI, bare or in
        /// `<…>`. Repeat for several. Requires `--text-index`; not with
        /// `--text-index-exclude`.
        #[arg(
            long = "text-index-include",
            value_name = "IRI",
            requires = "text_index",
            conflicts_with = "text_index_exclude"
        )]
        text_index_include: Vec<String>,
        /// Leave this predicate's literals out of the full-text index — a full
        /// IRI, bare or in `<…>`. Repeat for several (e.g. provenance prose
        /// and stored SPARQL text). The SPARQL `CONTAINS` pushdown and
        /// `text:query` use the index only for predicates it covers.
        /// Requires `--text-index`.
        #[arg(
            long = "text-index-exclude",
            value_name = "IRI",
            requires = "text_index"
        )]
        text_index_exclude: Vec<String>,
        /// Also store word positions in the full-text index, so a phrase
        /// query (`"data science"` in `text:query`) is answered from the
        /// index without reading the literals. Costs index size. Requires
        /// `--text-index`.
        #[arg(long = "text-index-positions", requires = "text_index")]
        text_index_positions: bool,
        /// Fold accents in the full-text index: `Andalucía` is indexed and
        /// searched as `andalucia`. The index records the choice and queries
        /// fold the same way. No stemming. Requires `--text-index`.
        #[arg(long = "text-index-fold-accents", requires = "text_index")]
        text_index_fold_accents: bool,
        /// Write the word index of 0.4.0 to 0.7 (section kind 6, or 11 for some
        /// predicates: word → subject ids) instead of the postings index, for
        /// readers older than 0.8 to use. It has no property, term frequency,
        /// length or position, so `text:query` verifies by reading literals and
        /// scores without length normalisation. Requires `--text-index`.
        #[arg(
            long = "text-index-legacy",
            hide = true,
            requires = "text_index",
            conflicts_with_all = ["text_index_positions", "text_index_fold_accents"]
        )]
        text_index_legacy: bool,
        /// Add a LABEL_INDEX section (same semantics as `build --label-index`).
        /// An input that already has one keeps it either way. The rebuilt file
        /// always carries a SCHEMA section.
        #[arg(long = "label-index")]
        label_index: bool,
        /// Embed a **Dataset Card** in the rebuilt file (same flags as `build`).
        #[arg(long)]
        card: bool,
        /// JSON file of curated card fields; implies `--card`.
        #[arg(long = "card-file")]
        card_file: Option<String>,
        /// Card title (implies `--card`).
        #[arg(long)]
        title: Option<String>,
        /// Card license (implies `--card`).
        #[arg(long)]
        license: Option<String>,
        /// Card source URL (implies `--card`).
        #[arg(long)]
        source: Option<String>,
        /// Card description (implies `--card`).
        #[arg(long)]
        description: Option<String>,
        /// Card creation date (implies `--card`).
        #[arg(long)]
        created: Option<String>,
    },
    /// Query a triple pattern. Unspecified positions are variables.
    ///
    /// Terms are matched as canonical N-Triples tokens, e.g.
    /// `--subject '<http://ex/Alice>'` or `--object '"30"'`.
    Query {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Path to the `.rete` file.
        file: String,
        #[arg(short, long)]
        subject: Option<String>,
        #[arg(short, long)]
        predicate: Option<String>,
        #[arg(short, long)]
        object: Option<String>,
    },
    /// Explain a triple-pattern result: terms, IDs, graph scope, index choice,
    /// and the file byte ranges that were used.
    Why {
        /// Path to the `.rete` file.
        file: String,
        #[arg(short, long)]
        subject: Option<String>,
        #[arg(short, long)]
        predicate: Option<String>,
        #[arg(short, long)]
        object: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Print the pyramid summary: the community super-edge graph plus the schema
    /// pyramid (a leveled `rdf:type` histogram — abstract classes at coarse
    /// levels, leaves as you zoom in), read index-free from the pyramid-meta.
    Summary {
        /// Path to the `.rete` file.
        file: String,
        /// Print only the schema-pyramid type histogram at this semantic level
        /// (0 = coarsest/most abstract).
        #[arg(long)]
        level: Option<usize>,
    },
    /// Recompute the Louvain communities and expose, per community, its member
    /// subjects and the literal text of its triples — the per-community text
    /// corpus for downstream topic modeling (see `docs/topic-modeling.md`).
    ///
    /// `--json` emits `{schemaVersion:1,communities:[{community, size,
    /// members:[<iri>…], text:[lexical…]}]}`, the corpus consumed by
    /// `scripts/lda_topics.py`.
    Communities {
        /// Path to the `.rete` file.
        file: String,
        /// Emit JSON (membership + per-community literal text) instead of text.
        #[arg(long)]
        json: bool,
        /// Dendrogram round to cut at (default: chosen for the tile budget).
        #[arg(long)]
        round: Option<usize>,
        /// Skip communities with fewer than this many members (default 1).
        #[arg(long)]
        min_size: Option<usize>,
        /// Show each community's structural "topic" profile: top rdf:type
        /// classes, top predicates, and top literal words (no ML).
        #[arg(long)]
        profile: bool,
        /// Detect communities using ONLY edges with this predicate IRI (e.g.
        /// `<http://ex/cites>`), giving a criterion-specific partition. Omit to
        /// use all edges. See `docs/multi-criteria.md`.
        #[arg(long)]
        predicate: Option<String>,
    },
    /// Exact per-predicate triple counts, computed from the summary alone
    /// (the triple index is never read).
    Predicates {
        /// Path to the `.rete` file.
        file: String,
    },
    /// Ontology-aware coarse graph: relations between `rdf:type` classes with
    /// instance counts (the dataset's effective schema).
    Schema {
        /// Path to the `.rete` file.
        file: String,
    },
    /// Write a graph as integers for numeric code: the edges (source, target,
    /// optionally predicate) as node ids read from the index, no term decoded.
    /// `--ids dense` numbers the nodes `0..n` (map them back with `--nodes`),
    /// `--query` takes the columns of a SELECT instead. Works on a URL (range
    /// requests). See docs/graph-algorithms.md.
    Edges(commands::edges::EdgesArgs),
    /// List stored blobs or stream raw binary slices out of a local or remote
    /// `http(s)://` `.rete` file (`BLOB_DATA`, format `0x08` data kind 24).
    Blob(commands::blob::BlobArgs),
    /// Multi-source transitive reachability over one relation — for each seed,
    /// every node it (transitively) reaches. `--reverse` answers "who reaches the
    /// seed?" (impact analysis). `--parallel` uses the rayon evaluator (one task
    /// per seed; see `docs/BENCHMARK.md` §Parallelism).
    Reach {
        /// Path to the `.rete` file.
        file: String,
        /// Predicate (relation) IRI to traverse, e.g. `<http://ex/dependsOn>`.
        #[arg(long)]
        predicate: String,
        /// Seed node IRI to start from (repeatable).
        #[arg(long = "seed")]
        seeds: Vec<String>,
        /// File with one seed IRI per line (combined with any `--seed`).
        #[arg(long)]
        seeds_file: Option<String>,
        /// Traverse edges in reverse: "who reaches the seed?" (impact analysis).
        #[arg(long)]
        reverse: bool,
        /// Use the parallel (rayon) evaluator — one task per seed.
        #[arg(long)]
        parallel: bool,
        /// Print only the reach-set size per seed, not the members.
        #[arg(long)]
        count: bool,
    },
    /// Evaluate a Basic Graph Pattern. Patterns are separated by ` . ` and terms
    /// by spaces; `?name` is a variable. Terms must not contain spaces.
    ///
    /// Example: `rete bgp g.rete "?x <http://ex/knows> ?y . ?y <http://ex/knows> ?z"`
    Bgp {
        /// Path to the `.rete` file.
        file: String,
        /// The BGP, e.g. `?x <p> ?y . ?y <p> ?z`.
        query: String,
    },
    /// Run a prototype OWL RL / RDFS reasoner: materialize entailments and flag
    /// logical inconsistencies ("incoherent points"). Exits non-zero if any
    /// inconsistency is found, so it doubles as a CI coherence check.
    ///
    /// Covers a documented subset (subClassOf/subPropertyOf, domain/range,
    /// inverseOf, symmetric/transitive properties; disjointWith, sameAs vs
    /// differentFrom, functional-property and owl:Nothing clashes) — NOT full
    /// OWL DL. See `docs/reasoning.md`.
    Reason {
        /// Path to a local `.rete` file (omit when using `--url`).
        file: Option<String>,
        /// Read a remote `.rete` over HTTP range requests instead of a local file.
        #[arg(long, conflicts_with = "file")]
        url: Option<String>,
        /// Also print the base + inferred graph in the given format.
        #[arg(long)]
        materialize: bool,
        /// Output format for `--materialize`: nq | ttl.
        #[arg(long, value_parser = ["nq", "ttl"], default_value = "nq")]
        format: String,
        /// Coherence-gate mode: print one verdict line, exit non-zero on any
        /// incoherent point (suppresses `--materialize` output). For CI.
        #[arg(long)]
        check: bool,
        /// Verify the file's baked coherence card (from `rete build --reason`)
        /// against a fresh reasoning run — guards against drift and a stale ruleset.
        #[arg(long = "verify-card")]
        verify_card: bool,
    },
    /// Validate a `.rete` graph against SHACL Core shapes (2017 Recommendation).
    ///
    /// Shapes are read from Turtle. The default graph is validated unless
    /// `--graph` names one dataset graph. Exits non-zero when the report is
    /// non-conformant, so it can be used as a CI gate.
    Shacl {
        /// Path to the `.rete` file.
        file: String,
        /// Turtle file containing SHACL shapes.
        #[arg(long)]
        shapes: String,
        /// Validate this named graph instead of the default graph.
        #[arg(long)]
        graph: Option<String>,
        /// Output format: text | json | ttl.
        #[arg(long, value_parser = ["text", "json", "ttl"], default_value = "text")]
        format: String,
    },
    /// Validate a **remote** `.rete` over HTTP against SHACL shapes, range-reading
    /// only what the shapes target. The file is opened lazily and each focus
    /// node's values are fetched as routed range reads, so a targeted shape never
    /// downloads the whole graph. Validates the default graph.
    ShaclUrl {
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        /// Turtle file containing SHACL shapes.
        #[arg(long)]
        shapes: String,
        /// Output format: text | json | ttl.
        #[arg(long, value_parser = ["text", "json", "ttl"], default_value = "text")]
        format: String,
    },
    /// Preview the range-read byte cost of running a SPARQL query.
    ///
    /// Reports the cheap summary/overview path, the routed single-pattern path
    /// when applicable, and the current full SPARQL query-open path without
    /// materializing query results.
    Cost {
        /// Local `.rete` file path or http(s) URL.
        source: String,
        /// The SPARQL query to parse and inspect. Omit with `--dump`, or pass
        /// it with `--query-file`.
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line.
        #[arg(long = "query-file", value_name = "PATH", conflicts_with_all = ["query", "dump"])]
        query_file: Option<String>,
        /// Preview a **dump** instead of a query: what `rete export` (and the
        /// clients' streaming dump) will fetch for the filter below.
        #[arg(long)]
        dump: bool,
        /// `--dump` only: one graph — a named-graph IRI, or the empty string for
        /// the default graph. Omit for the default graph plus every named graph.
        #[arg(long)]
        graph: Option<String>,
        /// `--dump` only: restrict to this subject.
        #[arg(long)]
        subject: Option<String>,
        /// `--dump` only: restrict to this predicate.
        #[arg(long)]
        predicate: Option<String>,
        /// `--dump` only: restrict to this object.
        #[arg(long)]
        object: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
        /// Include planner explanation for the selected access path.
        #[arg(long)]
        explain: bool,
    },
    /// Answer exact summary-safe SPARQL queries without opening the triple index.
    ///
    /// This is the first progressive-query surface: it supports exact
    /// per-predicate `COUNT(*)` and `ASK` shapes from the pyramid summary.
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete progressive [OPTIONS] <SOURCE> <QUERY>\n       \
                          rete progressive [OPTIONS] --query-file <PATH> <SOURCE>"
    )]
    Progressive {
        /// Local `.rete` file path or http(s) URL.
        source: String,
        /// The SPARQL query to answer from the summary (or `--query-file`).
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line.
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Emit SPARQL Results JSON plus progressive metadata.
        #[arg(long)]
        json: bool,
    },
    /// Run a SPARQL query (SELECT / ASK / CONSTRUCT).
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete sparql [OPTIONS] <FILE> <QUERY>\n       \
                          rete sparql [OPTIONS] --query-file <PATH> <FILE>"
    )]
    Sparql {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Path to the `.rete` file.
        file: String,
        /// The SPARQL query (or `--query-file`).
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line, which the OS caps (128 KiB
        /// per argument on Linux, 32,767 characters in all on Windows).
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Emit standard SPARQL Results JSON (SELECT/ASK).
        #[arg(long)]
        json: bool,
        /// OWL 2 QL entailment: rewrite the query against the ontology so the
        /// answer includes `rdfs:subClassOf`-entailed solutions, computed over
        /// the raw data with no materialization (opt-in; off = exact-match).
        #[arg(long)]
        entail: bool,
        /// Evaluate against the union default graph: a pattern outside `GRAPH`
        /// matches the file's default graph and every named graph, a triple
        /// stored in several graphs counts once, and an explicit `FROM` still
        /// wins (opt-in; off = the standard default graph). On a file with a
        /// quad index (`--named-graphs quad`) the union is read in place. See
        /// "Union default graph" in docs/sparql.md.
        #[arg(long = "union-default-graph")]
        union_default_graph: bool,
        /// Memory budget in MiB for reading the file (0 = unlimited; default:
        /// half the memory available, 256–4096, or RETE_QUERY_BUDGET_MB):
        /// bounds the dictionary chunk cache, the index tile cache
        /// and the raw block cache of a lazily-opened file, which a file goes
        /// to once it is larger than a quarter of the budget. Query operators
        /// (hash tables, groups, DISTINCT sets) are not part of it. See
        /// "Memory budget" in docs/sparql.md.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
        #[command(flatten)]
        limits: commands::query::LimitArgs,
        #[command(flatten)]
        syntax: commands::query::QuerySyntaxArgs,
        #[command(flatten)]
        services: commands::service_http::ServiceArgs,
    },
    /// Serve a `.rete` as a live SPARQL 1.1 Protocol endpoint — queries AND
    /// SPARQL Update. The base file is never mutated: updates append to a
    /// journal (`<file>.changes`) and the merged state is queryable
    /// immediately; `GET /snapshot.rete` downloads it as a fresh `.rete`
    /// (publish = upload the snapshot, delete the journal). Other rete
    /// clients can federate against it with `SERVICE <http://host:port/sparql>`.
    Serve {
        /// Path to the `.rete` file — or a `.rete-manifest.json` (`.json`),
        /// serving that manifest's visible fold — to serve.
        file: String,
        /// Address to bind. Loopback by default — bind 0.0.0.0 deliberately,
        /// and set --token when you do.
        #[arg(long, default_value = "127.0.0.1:7878")]
        bind: String,
        /// Bearer token required for updates (queries stay open).
        #[arg(long)]
        token: Option<String>,
        /// Journal path override (default: `<file>.changes`).
        #[arg(long)]
        journal: Option<String>,
        /// Answer every query against the union default graph, as Oxigraph's
        /// server can: a pattern outside `GRAPH` matches the default graph and
        /// every named graph, a triple stored in several graphs counts once,
        /// and an explicit `FROM` still wins. Off = the standard default graph.
        #[arg(long = "union-default-graph")]
        union_default_graph: bool,
        #[command(flatten)]
        syntax: commands::query::QuerySyntaxArgs,
    },
    /// Run a GQL (ISO/IEC 39075) read query: `MATCH … RETURN …`, translated
    /// to SPARQL and evaluated by the same engine.
    ///
    /// Bare names resolve against the file: a label (`:Person`) to one of its
    /// classes, an edge label or a property (`:knows`, `.name`) to one of its
    /// predicates, by local name. Write an IRI in backticks to use it as is:
    /// `(n:`http://schema.org/Person`)`. `--to-sparql` prints the SPARQL and
    /// runs nothing. See docs/gql.md.
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete gql [OPTIONS] <SOURCE> <QUERY>\n       \
                          rete gql [OPTIONS] --query-file <PATH> <SOURCE>"
    )]
    Gql {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Local `.rete` file path or http(s) URL.
        source: String,
        /// The GQL query (or `--query-file`).
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input).
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Print the SPARQL the query translates to, and do not run it.
        #[arg(long = "to-sparql", visible_alias = "explain")]
        to_sparql: bool,
        /// Emit standard SPARQL Results JSON.
        #[arg(long)]
        json: bool,
        /// OWL 2 QL entailment, as `rete sparql --entail`.
        #[arg(long)]
        entail: bool,
        /// Evaluate against the union default graph, as `rete sparql
        /// --union-default-graph`.
        #[arg(long = "union-default-graph")]
        union_default_graph: bool,
        /// Memory budget in MiB for reading the file, as `rete sparql
        /// --memory-budget-mb`.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
        #[command(flatten)]
        limits: commands::query::LimitArgs,
        #[command(flatten)]
        syntax: commands::query::QuerySyntaxArgs,
        #[command(flatten)]
        services: commands::service_http::ServiceArgs,
    },
    /// Run a read-only **Cypher subset** by translating it to SPARQL.
    ///
    /// Prototype `MATCH … [WHERE …] RETURN … [LIMIT n]`. Bare label/rel/property
    /// names map to `<BASE + name>` (BASE defaults to `http://ex/`, set with
    /// `--base`). Example:
    /// `rete cypher deps.rete "MATCH (a)-[:dependsOn*]->(b) WHERE b = <http://ex/log4x> RETURN a"`.
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete cypher [OPTIONS] <FILE> <QUERY>\n       \
                          rete cypher [OPTIONS] --query-file <PATH> <FILE>"
    )]
    Cypher {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// Path to the `.rete` file.
        file: String,
        /// The Cypher query (or `--query-file`).
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line.
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Base IRI for bare names (default `http://ex/`).
        #[arg(long, default_value = cypher::DEFAULT_BASE)]
        base: String,
        /// Emit standard SPARQL Results JSON.
        #[arg(long)]
        json: bool,
    },
    /// Fetch just the pyramid summary (coarse graph) over HTTP — reads only the
    /// header, dictionary, and summary, skipping the (large) triple index.
    SummaryUrl {
        /// http(s):// URL of a `.rete` file (S3, GitHub, any CDN).
        url: String,
    },
    /// Query a triple pattern over HTTP, fetching only the selected permutation
    /// payload after dictionary resolution.
    QueryUrl {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        #[arg(short, long)]
        subject: Option<String>,
        #[arg(short, long)]
        predicate: Option<String>,
        #[arg(short, long)]
        object: Option<String>,
    },
    /// Federate one SPARQL query across several `.rete` sources — local file
    /// paths and/or `http(s)://` URLs (mix allowed) — and merge the results at
    /// the **term (string) level**.
    ///
    /// Each `.rete` has its own dictionary, so integer IDs cannot be merged
    /// across files; federation instead evaluates the query independently on
    /// every source and UNIONS the term-level results. This is correct for
    /// **sharded data where each file yields complete result rows** (e.g.
    /// citations sharded by year). SELECT is a bag: a source's own repeated rows are
    /// kept; the same row from several sources counts once under DISTINCT, as the
    /// sum under `--disjoint`, else as its largest count over the sources. ASK is
    /// OR'd across sources; CONSTRUCT triples are unioned (a set).
    ///
    /// Routing/pruning (default on): each source's predicate set is read cheaply
    /// from its summary (the triple index is never touched), and a source whose
    /// predicates are disjoint from the query's is skipped. `--no-route` queries
    /// every source.
    ///
    /// With several sources, ORDER BY, OFFSET and LIMIT apply to the merged rows,
    /// and `COUNT`/`SUM`/`MIN`/`MAX` (with or without GROUP BY) merge across
    /// sources: `COUNT` and `SUM` only with `--disjoint`. An aggregate or modifier
    /// that cannot merge (AVG, GROUP_CONCAT, HAVING, an ORDER BY on an expression)
    /// is refused with the reason.
    ///
    /// LIMITATIONS (honest prototype): this is UNION federation — it does NOT do
    /// cross-file joins (a triple in file A joined with a triple in file B). See
    /// `docs/federation.md`.
    #[command(group(clap::ArgGroup::new("query_input").required(true)))]
    Federate {
        /// `.rete` sources: local file paths and/or `http(s)://` URLs (≥1).
        #[arg(required = true, num_args = 1..)]
        sources: Vec<String>,
        /// The SPARQL query (SELECT / ASK / CONSTRUCT), or `--query-file`.
        #[arg(long, group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line.
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Emit standard SPARQL Results JSON (SELECT/ASK).
        #[arg(long)]
        json: bool,
        /// Disable predicate routing/pruning: query every source.
        #[arg(long)]
        no_route: bool,
        /// The sources share no triple: lets `COUNT` and `SUM` add the sources'
        /// totals, and a SELECT's rows be added as they are. Without it `COUNT` and
        /// `SUM` are refused (a triple stored in two sources would be counted
        /// twice) and a row found in several sources counts as its largest count.
        #[arg(long)]
        disjoint: bool,
        /// Evaluate each source against its union default graph (see
        /// `sparql --union-default-graph`).
        #[arg(long = "union-default-graph")]
        union_default_graph: bool,
        /// Query limits for the federation as a whole: one deadline and one
        /// fetch budget across the sources, and the row limits on the merged rows.
        #[command(flatten)]
        limits: commands::query::LimitArgs,
        #[command(flatten)]
        syntax: commands::query::QuerySyntaxArgs,
    },
    /// Run a SPARQL query over HTTP, range-fetching the file (no full download).
    ///
    /// A file of up to 8 MiB (`RETE_HTTP_WHOLE_MB`, `0` = never) is the exception:
    /// the open fetches it whole, in two requests, and no query on it reads the
    /// network again. Those bytes count against `--max-fetch-mb`, so the limit has
    /// something to stop: `--max-fetch-mb 0` always stops at once.
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete sparql-url [OPTIONS] <URL> <QUERY>\n       \
                          rete sparql-url [OPTIONS] --query-file <PATH> <URL>"
    )]
    SparqlUrl {
        /// Keys that open sealed values (see `--key` on `rete sparql`).
        #[command(flatten)]
        keys: commands::seal::KeyArgs,
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        /// The SPARQL query (or `--query-file`).
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line, which the OS caps (128 KiB
        /// per argument on Linux, 32,767 characters in all on Windows).
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Emit standard SPARQL Results JSON (SELECT/ASK).
        #[arg(long)]
        json: bool,
        /// OWL 2 QL entailment (see `sparql --entail`): reason over the ontology
        /// while reading only the bytes the rewritten query touches.
        #[arg(long)]
        entail: bool,
        /// Evaluate against the union default graph (see `sparql --union-default-graph`).
        #[arg(long = "union-default-graph")]
        union_default_graph: bool,
        /// Memory budget in MiB for reading the remote file (0 = unlimited;
        /// default: half the memory available, 256–4096, or
        /// RETE_QUERY_BUDGET_MB): bounds the dictionary chunk cache, the index
        /// tile cache
        /// and the raw block cache of a lazily-opened file, Query operators
        /// (hash tables, groups, DISTINCT sets) are not part of it. See
        /// "Memory budget" in docs/sparql.md.
        #[arg(long = "memory-budget-mb")]
        memory_budget_mb: Option<u64>,
        #[command(flatten)]
        limits: commands::query::LimitArgs,
        #[command(flatten)]
        syntax: commands::query::QuerySyntaxArgs,
        #[command(flatten)]
        services: commands::service_http::ServiceArgs,
    },
    /// Explain a triple-pattern result over a **remote** `.rete` (HTTP range):
    /// which permutation, section, and byte ranges answer it — fetching only the
    /// routed tiles. The remote counterpart of `rete why`.
    WhyUrl {
        /// http(s):// URL of a `.rete` file (host must honor Range requests).
        url: String,
        #[arg(short, long)]
        subject: Option<String>,
        #[arg(short, long)]
        predicate: Option<String>,
        #[arg(short, long)]
        object: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Query or edit a local snapshot through a shared SQLite WAL sidecar.
    Local {
        #[command(subcommand)]
        command: commands::serve::local::LocalCommand,
    },
    /// Manage a **manifest**: a writable logical graph made of immutable
    /// `.rete` segments — an ordered log of additions and tombstone deletions
    /// that many sessions can grow independently, queried as ONE graph, and
    /// folded back into a single `.rete` with `compact`. `rete serve` accepts
    /// a manifest too (live SPARQL Update over the fold); `seal` then turns
    /// its journal into fresh segments.
    Manifest {
        #[command(subcommand)]
        command: ManifestCommand,
    },
}

#[derive(Subcommand)]
enum ManifestCommand {
    /// Start a manifest whose log holds one base segment.
    Init {
        /// Path of the manifest to create (conventionally `<name>.rete-manifest.json`).
        manifest: String,
        /// The base `.rete` segment (path relative to the manifest, or http(s):// URL).
        base: String,
        /// Logical graph name (default: the manifest's file stem).
        #[arg(long)]
        name: Option<String>,
        /// Manifest version to create: 1 (one JSON file, one writer at a time) or
        /// 2 (a head naming immutable revisions, safe for concurrent writers;
        /// always used for `s3://` manifests). A version-2 `base` is a path
        /// relative to the current directory (or an http(s):// URL).
        #[arg(long, value_name = "N", default_value_t = 1, value_parser = clap::value_parser!(u8).range(1..=2))]
        manifest_version: u8,
        #[command(flatten)]
        write: commands::manifest::WriteOpts,
    },
    /// Append one log entry — a built segment and/or a tombstone file — and
    /// bump the generation. This is how independent sessions contribute.
    Add {
        /// Path to the manifest.
        manifest: String,
        /// A `.rete` of quads this entry adds.
        #[arg(long)]
        adds: Option<String>,
        /// A `.rete` of quads this entry deletes (a tombstone segment).
        #[arg(long)]
        dels: Option<String>,
        /// Version 2: the revision this change was computed against. An
        /// insert-only batch is rebased over inserts and compactions made since;
        /// anything else gets a conflict (exit status 11) if the head moved.
        /// Default: the head as first read.
        #[arg(long, value_name = "REVISION")]
        expected_revision: Option<String>,
        #[command(flatten)]
        write: commands::manifest::WriteOpts,
    },
    /// Show the log and verify every segment against its `{size, blake3_16}` pin.
    Status {
        /// Path to the manifest.
        manifest: String,
        /// Also run the full fold and report the visible quad count.
        #[arg(long)]
        count: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
        /// Version 2: read this revision instead of the head. Revisions are
        /// immutable, so the answer never changes.
        #[arg(long, value_name = "REVISION")]
        revision: Option<String>,
    },
    /// Run SPARQL over the fold as ONE graph: joins across segments resolve
    /// (pattern-level, unlike `federate`'s per-source UNION).
    #[command(
        group(clap::ArgGroup::new("query_input").required(true)),
        override_usage = "rete manifest query [OPTIONS] <MANIFEST> <QUERY>\n       \
                          rete manifest query [OPTIONS] --query-file <PATH> <MANIFEST>"
    )]
    Query {
        /// Path to the manifest.
        manifest: String,
        /// The SPARQL query (SELECT / ASK / CONSTRUCT), or `--query-file`.
        #[arg(group = "query_input")]
        query: Option<String>,
        /// Read the query from this file instead (`-` = standard input): for a
        /// query too long for the command line.
        #[arg(long = "query-file", value_name = "PATH", group = "query_input")]
        query_file: Option<String>,
        /// Emit standard SPARQL Results JSON (SELECT/ASK).
        #[arg(long)]
        json: bool,
        /// OWL 2 QL entailment (see `sparql --entail`).
        #[arg(long)]
        entail: bool,
        /// Version 2: query this revision instead of the head (see `status`).
        #[arg(long, value_name = "REVISION")]
        revision: Option<String>,
    },
    /// Checkpoint a `rete serve` journal: net its `+`/`-` changes, build them
    /// as an adds segment + a tombstone segment, append one log entry, and
    /// truncate the journal. Stop the server first (single-writer journal).
    Seal {
        /// Path to the manifest.
        manifest: String,
        /// Journal path override (default: `<manifest>.changes`, matching `rete serve`).
        #[arg(long)]
        journal: Option<String>,
        /// Directory for the new segment files (default: the manifest's directory).
        #[arg(long)]
        dir: Option<String>,
        /// Version 2: the revision the journal was written against (see `add`).
        #[arg(long, value_name = "REVISION")]
        expected_revision: Option<String>,
        #[command(flatten)]
        write: commands::manifest::WriteOpts,
    },
    /// Fold the whole log into ONE fresh `.rete` and reset the manifest to a
    /// single entry. Superseded segments are left on disk.
    Compact {
        /// Path to the manifest.
        manifest: String,
        /// Output path for the compacted `.rete` (default: `<name>-g<gen>-<hash>.rete`
        /// next to the manifest).
        #[arg(short, long)]
        output: Option<String>,
        /// Skip the pyramid build (faster; the file loses semantic-zoom summaries).
        #[arg(long)]
        no_pyramid: bool,
        #[command(flatten)]
        write: commands::manifest::WriteOpts,
    },
    /// Turn a version-1 manifest into a version-2 head, in place. Stop every
    /// version-1 writer first: an older `rete` refuses the result, and one that
    /// is mid-write would not notice the change.
    Migrate {
        /// Path to the manifest.
        manifest: String,
        #[command(flatten)]
        write: commands::manifest::WriteOpts,
    },
}

#[derive(Debug)]
enum CliError {
    Usage(clap::Error),
    Runtime(anyhow::Error),
    NonConformance(anyhow::Error),
    /// A memory-bounded build that stopped with a checkpoint to resume from.
    Resumable(anyhow::Error),
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct NonConformance(String);

impl NonConformance {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

pub fn run_cli() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(CliError::Usage(error)) => {
            let code = error.exit_code();
            let _ = error.print();
            ExitCode::from(code as u8)
        }
        Err(CliError::Runtime(error)) => {
            eprintln!("Error: {error:#}");
            ExitCode::from(1)
        }
        Err(CliError::Resumable(error)) => {
            eprintln!("Error: {error:#}");
            ExitCode::from(rete_core::extbuild_resume::EXIT_RESUMABLE as u8)
        }
        Err(CliError::NonConformance(error)) => {
            eprintln!("Error: {error:#}");
            ExitCode::from(3)
        }
    }
}

fn run() -> Result<ExitCode, CliError> {
    let mut matches = Cli::command().try_get_matches().map_err(CliError::Usage)?;
    let pyramid_algo_set = matches
        .subcommand_matches("build")
        .and_then(|m| m.value_source("pyramid_algo"))
        == Some(clap::parser::ValueSource::CommandLine);
    let cli = Cli::from_arg_matches_mut(&mut matches).map_err(CliError::Usage)?;
    install_keys(&cli.command).map_err(CliError::Runtime)?;
    cli.age.install().map_err(CliError::Runtime)?;
    let age_args = cli.age.clone();
    match dispatch(cli.command, age_args, pyramid_algo_set) {
        // A sealed value that did not open has no error channel in an answer:
        // it was left as its `rete:sealed` term, and the run fails here, by name.
        Ok(()) => match rete_core::seal::take_open_error() {
            Some(e) => Err(CliError::Runtime(anyhow::anyhow!(e))),
            None => Ok(ExitCode::SUCCESS),
        },
        Err(error)
            if error
                .downcast_ref::<commands::manifest::ExitWith>()
                .is_some() =>
        {
            // A write that was not a plain success: its receipt is already printed.
            let code = error
                .downcast_ref::<commands::manifest::ExitWith>()
                .map_or(1, |e| e.0);
            Ok(ExitCode::from(code))
        }
        Err(error) if error.downcast_ref::<commands::build::Resumable>().is_some() => {
            Err(CliError::Resumable(error))
        }
        Err(error) if error.downcast_ref::<NonConformance>().is_some() => {
            Err(CliError::NonConformance(error))
        }
        Err(error) => Err(CliError::Runtime(error)),
    }
}

/// The full-text index the `--text-index*` flags ask for (`None` = no index).
fn text_index_scope(
    enabled: bool,
    graphs: &str,
    include: &[String],
    exclude: &[String],
    positions: bool,
    fold_accents: bool,
    legacy: bool,
) -> anyhow::Result<Option<rete_core::TextIndexScope>> {
    if !enabled {
        return Ok(None);
    }
    let graphs = match graphs {
        "all" => rete_core::TextIndexGraphs::All,
        _ => rete_core::TextIndexGraphs::Default,
    };
    rete_core::TextIndexScope::from_options(graphs, include, exclude)
        .map(|s| {
            let s = s.with_positions(positions).with_fold_accents(fold_accents);
            if legacy {
                s.words()
            } else {
                s
            }
        })
        .map(Some)
        .map_err(anyhow::Error::msg)
}

/// Give the files this command opens the keys of its `--key` flags. One file per
/// command: a key must match a slot of it. `merge` opens many, and takes the keys
/// as they match.
fn install_keys(command: &Command) -> anyhow::Result<()> {
    match command {
        Command::Verify { keys, .. }
        | Command::Query { keys, .. }
        | Command::Sparql { keys, .. }
        | Command::Gql { keys, .. }
        | Command::Cypher { keys, .. }
        | Command::QueryUrl { keys, .. }
        | Command::SparqlUrl { keys, .. }
        | Command::Export { keys, .. }
        | Command::Repyramid { keys, .. } => keys.install(true),
        Command::Merge { keys, .. } => keys.install(false),
        _ => Ok(()),
    }
}

fn dispatch(
    command: Command,
    age_args: commands::age::AgeArgs,
    pyramid_algo_set: bool,
) -> anyhow::Result<()> {
    match command {
        Command::Generate { output } => generate_release_artifacts(&output),
        Command::Keygen { seal, age } => match (seal, age) {
            (_, true) => commands::age::keygen(),
            (seal, false) => commands::seal::keygen(seal),
        },
        Command::Encrypt {
            input,
            recipient,
            output,
        } => commands::age::encrypt_cmd(&input, &output, &recipient, &age_args),
        Command::Decrypt { input, output } => commands::age::decrypt_cmd(&input, &output),
        Command::Build {
            inputs,
            output,
            format,
            contexts,
            fetch_contexts,
            collapse_graphs,
            merge_files,
            graph_per_file,
            shared_blank_nodes,
            graph_base,
            materialize,
            reason,
            no_pyramid,
            pyramid_algo,
            text_index,
            text_index_graphs,
            text_index_include,
            text_index_exclude,
            text_index_positions,
            text_index_fold_accents,
            text_index_legacy,
            label_index,
            no_schema,
            type_predicate,
            card,
            card_file,
            title,
            license,
            source,
            description,
            created,
            no_card_costs,
            memory_budget_mb,
            in_memory,
            tmp_dir,
            resume,
            discard_spill,
            no_checkpoint,
            cluster_subjects_by_class,
            typed_values,
            no_derive_iris,
            blobs,
            seal_key,
            seal_predicate,
            seal_base64,
            encrypt,
            spatial_index,
            vector_index,
            vector_predicate,
            vector_quant,
            vector_metric,
            blobs_dir,
            csr,
            subject_layout,
            permutations,
            named_graphs,
            strict,
            quoted_triple_syntax,
            write,
            progress,
        } => {
            write.apply();
            rete_core::write_opts::set_cluster(
                cluster_subjects_by_class.then(rete_core::write_opts::ClusterOpts::default),
            );
            rete_core::write_opts::set_typed_values(typed_values);
            let shape_mode = subject_layout == "shape";
            let perm_str = permutations
                .as_deref()
                .unwrap_or(if shape_mode { "3" } else { "6" });
            let perms = match perm_str {
                "2" if shape_mode => rete_core::PermSet::POS_OSP,
                "2" => anyhow::bail!(
                    "--permutations 2 (POS+OSP without SPO) requires --subject-layout shape"
                ),
                "3" => rete_core::PermSet::CORE,
                _ => rete_core::PermSet::ALL,
            };
            rete_core::write_opts::set_shapes(shape_mode.then(|| {
                rete_core::write_opts::ShapeOpts::default()
                    .with_omit_spo(perms == rete_core::PermSet::POS_OSP)
            }));
            let _progress = progress.start("build")?;
            let vector_opts = vector_index.then(|| {
                use rete_core::vector_index::{VectorIndexOptions, VectorMetric, VectorQuant};
                VectorIndexOptions {
                    metric: VectorMetric::parse(&vector_metric).unwrap_or_default(),
                    quant: VectorQuant::parse(&vector_quant).unwrap_or_default(),
                    predicates: vector_predicate,
                }
            });
            let sections = commands::build::BuildSections {
                label_index,
                schema: !no_schema,
                derive_iris: !no_derive_iris,
                blobs: blobs.map(|n| n as usize),
                // The plan lives as long as the process: a build is one command.
                seal: commands::seal::plan_from_args(
                    &seal_key,
                    &seal_predicate,
                    seal_base64.as_deref(),
                )?
                .map(|p| &*Box::leak(Box::new(p))),
                spatial_index,
                vector_index: vector_opts,
                blobs_dir: blobs_dir.as_deref(),
                csr: csr
                    .as_deref()
                    .map(|mode| rete_core::csr_section::CsrBuildOpts {
                        reverse: mode == "both",
                        ..Default::default()
                    }),
            };
            let graphs = match named_graphs.as_str() {
                "per-graph" if !commands::v06::writes_legacy() => anyhow::bail!(
                    "--named-graphs per-graph: format 0x06 stores named graphs in the quad \
                     index only — drop the flag (quad is the default)"
                ),
                "per-graph" => rete_core::GraphLayout::PerGraph,
                _ => rete_core::GraphLayout::Quad,
            };
            commands::jsonld_ctx::configure(&contexts, fetch_contexts)?;
            let surface = commands::build::input_surface(quoted_triple_syntax.as_deref())?;
            let text_index = text_index_scope(
                text_index,
                &text_index_graphs,
                &text_index_include,
                &text_index_exclude,
                text_index_positions,
                text_index_fold_accents,
                text_index_legacy,
            )?;
            let card_args = commands::card::CardArgs {
                enabled: card,
                file: card_file,
                title,
                license,
                source,
                description,
                created,
            };
            let resolved = commands::build_folder::resolve(
                &inputs,
                &commands::build_folder::Options {
                    format: format.as_deref(),
                    merge_files,
                    graph_per_file,
                    collapse_graphs,
                    graph_base: graph_base.as_deref(),
                    shared_blank_nodes,
                },
            )?;
            let inputs = resolved.files;
            let file_plans = resolved.plans.as_deref();
            let effective_budget_mb = memory_budget_mb.or_else(|| {
                if in_memory || materialize || reason || graphs == rete_core::GraphLayout::PerGraph
                {
                    None
                } else {
                    commands::build::auto_memory_budget_mb(
                        &inputs,
                        format.as_deref(),
                        &pyramid_algo,
                        pyramid_algo_set,
                    )
                }
            });
            // The build, into the path it is given: `-o`, or the plain file
            // beside it when the result is to be encrypted.
            let run = |output: &str| -> anyhow::Result<()> {
                if let Some(mb) = effective_budget_mb {
                    let effective_no_pyramid = no_pyramid || !pyramid_algo_set;
                    commands::build::build_external_cmd(
                        &inputs,
                        output,
                        format.as_deref(),
                        mb,
                        tmp_dir.as_deref(),
                        materialize,
                        reason,
                        text_index,
                        collapse_graphs,
                        card_args,
                        !no_card_costs,
                        perms,
                        graphs,
                        strict,
                        surface,
                        type_predicate.as_deref(),
                        sections,
                        file_plans,
                        commands::build::ResumeArgs {
                            resume,
                            discard: discard_spill,
                            no_checkpoint,
                        },
                        // Louvain needs the whole graph; the `rdf:type`
                        // partition is one pass over the finished index.
                        !effective_no_pyramid
                            && rete_core::PyramidAlgo::from_cli(&pyramid_algo)
                                == Some(rete_core::PyramidAlgo::Types),
                    )
                } else {
                    commands::build::build(
                        &inputs,
                        output,
                        format.as_deref(),
                        materialize,
                        no_pyramid,
                        reason,
                        rete_core::PyramidAlgo::from_cli(&pyramid_algo).unwrap_or_default(),
                        text_index,
                        type_predicate.as_deref(),
                        collapse_graphs,
                        card_args,
                        no_card_costs,
                        perms,
                        graphs,
                        strict,
                        surface,
                        sections,
                        file_plans,
                    )
                }
            };
            match encrypt.recipients()? {
                Some(to) => commands::age::build_encrypted(&output, &to, run),
                None => run(&output),
            }
        }
        Command::Validate {
            inputs,
            format,
            contexts,
            fetch_contexts,
            strict,
            quoted_triple_syntax,
            memory_budget_mb,
            tmp_dir,
            progress,
        } => {
            let _progress = progress.start("validate")?;
            commands::jsonld_ctx::configure(&contexts, fetch_contexts)?;
            commands::build::validate(
                &inputs,
                format.as_deref(),
                strict,
                commands::build::input_surface(quoted_triple_syntax.as_deref())?,
                memory_budget_mb.unwrap_or(commands::build::VALIDATE_DEFAULT_BUDGET_MB),
                tmp_dir.as_deref(),
            )
        }
        Command::Estimate {
            inputs,
            format,
            sample_mb,
            memory_budget_mb,
            no_pyramid,
            label_index,
            text_index,
            card,
            no_card_costs,
            sample_statements,
            json,
        } => commands::estimate::estimate(&commands::estimate::EstimateArgs {
            inputs: &inputs,
            format: format.as_deref(),
            sample_mb,
            memory_budget_mb,
            no_pyramid,
            label_index,
            text_index,
            card,
            no_card_costs,
            sample_statements,
            json,
        }),
        Command::Merge {
            keys: _,
            inputs,
            output,
            memory_budget_mb,
            tmp_dir,
            card,
            card_file,
            title,
            license,
            source,
            description,
            created,
            no_card_costs,
            progress,
        } => {
            let _progress = progress.start("merge")?;
            commands::merge::merge_cmd(
                &inputs,
                &output,
                memory_budget_mb,
                tmp_dir.as_deref(),
                commands::card::CardArgs {
                    enabled: card,
                    file: card_file,
                    title,
                    license,
                    source,
                    description,
                    created,
                },
                !no_card_costs,
            )
        }
        Command::Info { file, raw, json } => commands::inspect::info(&file, raw, json),
        Command::Stats { file } => commands::inspect::stats(&file),
        Command::Verify {
            file,
            section,
            keys: _,
        } => commands::inspect::verify_cmd(&file, section.as_deref()),
        Command::Convert {
            input,
            output,
            quad_clustering,
            tmp_dir,
            cluster_subjects_by_class,
            subject_layout,
            permutations,
            typed_values,
            no_derive_iris,
            no_label_index,
            no_card_costs,
            memory_budget_mb,
        } => {
            rete_core::write_opts::set_cluster(
                cluster_subjects_by_class.then(rete_core::write_opts::ClusterOpts::default),
            );
            rete_core::write_opts::set_typed_values(typed_values);
            let perms_override = match (subject_layout.as_deref(), permutations.as_deref()) {
                (Some("shape"), p) => {
                    let target = match p.unwrap_or("3") {
                        "2" => rete_core::PermSet::POS_OSP,
                        "3" => rete_core::PermSet::CORE,
                        _ => rete_core::PermSet::ALL,
                    };
                    rete_core::write_opts::set_shapes(Some(
                        rete_core::write_opts::ShapeOpts::default()
                            .with_omit_spo(target == rete_core::PermSet::POS_OSP)
                            .with_drop_merge_perms(target == rete_core::PermSet::CORE),
                    ));
                    Some(target)
                }
                (_, Some("2")) => anyhow::bail!(
                    "--permutations 2 (POS+OSP without SPO) requires --subject-layout shape"
                ),
                (_, p) => {
                    rete_core::write_opts::set_shapes(None);
                    p.map(|s| match s {
                        "3" => rete_core::PermSet::CORE,
                        _ => rete_core::PermSet::ALL,
                    })
                }
            };
            commands::v06::convert(
                &input,
                &output,
                quad_clustering.as_deref(),
                tmp_dir.as_deref(),
                !no_label_index,
                commands::v06::CardCosts {
                    skip: no_card_costs,
                    memory_budget_mb,
                },
                (!no_derive_iris).then(rete_core::derived::DeriveOpts::default),
                subject_layout.as_deref(),
                perms_override,
            )
        }
        Command::Search {
            file,
            prefix,
            contains,
            contains_prefix,
            limit,
            json,
        } => {
            if contains.is_empty() && contains_prefix.is_none() {
                commands::inspect::search(&file, &prefix, limit, json)
            } else {
                commands::inspect::search_contains(
                    &file,
                    &contains,
                    contains_prefix.as_deref(),
                    limit,
                    json,
                )
            }
        }
        Command::SearchUrl {
            url,
            prefix,
            contains,
            contains_prefix,
            limit,
            json,
        } => commands::url::search_url(
            &url,
            &prefix,
            &contains,
            contains_prefix.as_deref(),
            limit,
            json,
        ),
        Command::Card {
            file,
            json,
            full,
            format,
            sha256,
        } => commands::card::card_cmd(&file, json, format.as_deref(), sha256.as_deref(), full),
        Command::CardUrl {
            url,
            json,
            full,
            format,
            sha256,
        } => commands::url::card_url(&url, json, format.as_deref(), sha256.as_deref(), full),
        Command::CardAudit {
            path,
            json,
            measure,
            only,
            max_mb,
            write_costs,
            allow_empty,
        } => commands::card::card_audit_cmd(
            &path,
            &commands::card::AuditOptions {
                json,
                measure: measure || write_costs,
                only,
                max_mb,
                write_costs,
                allow_empty,
            },
        ),
        Command::Recard {
            file,
            output,
            in_place,
            card_file,
            keep_curated,
            title,
            license,
            source,
            description,
            created,
            no_card_costs,
            memory_budget_mb,
            verify,
            progress,
        } => {
            let _progress = progress.start("recard")?;
            commands::card::recard_cmd(
                &file,
                &commands::card::RecardOptions {
                    output,
                    in_place,
                    card: commands::card::CardArgs {
                        enabled: false,
                        file: card_file,
                        title,
                        license,
                        source,
                        description,
                        created,
                    },
                    keep_curated,
                    measure_costs: !no_card_costs,
                    memory_budget_mb,
                    verify,
                },
            )
        }
        Command::Graphs { file } => commands::inspect::graphs(&file),
        Command::Export {
            keys: _,
            file,
            format,
            graph,
            subject,
            predicate,
            object,
            sanitize_iris,
            no_prefixes,
            compress,
            compress_level,
            in_memory,
            memory_budget_mb,
            quoted_triple_syntax,
            allow_sealed,
        } => commands::export::export(
            &file,
            &format,
            &commands::export::ExportFilter {
                // `--graph ''` is the default graph alone; a non-empty value is
                // that named graph; absent is every graph (the lossless dump).
                graph: graph.map(|g| (!g.is_empty()).then_some(g)),
                subject: subject.as_deref().map(commands::export::canonical_term),
                predicate: predicate.as_deref().map(commands::export::canonical_term),
                object: object.as_deref().map(commands::export::canonical_term),
            },
            &commands::export::ExportOptions {
                sanitize_iris,
                no_prefixes,
                compress_with: &compress,
                compress_level,
                in_memory,
                memory_budget_mb,
                quoted_triple_syntax: &quoted_triple_syntax,
                allow_sealed,
            },
        ),
        Command::Repyramid {
            keys: _,
            file,
            output,
            type_predicate,
            pyramid_algo,
            text_index,
            text_index_graphs,
            text_index_include,
            text_index_exclude,
            text_index_positions,
            text_index_fold_accents,
            text_index_legacy,
            label_index,
            card,
            card_file,
            title,
            license,
            source,
            description,
            created,
        } => commands::build::repyramid(
            &file,
            &output,
            text_index_scope(
                text_index,
                &text_index_graphs,
                &text_index_include,
                &text_index_exclude,
                text_index_positions,
                text_index_fold_accents,
                text_index_legacy,
            )?,
            type_predicate.as_deref(),
            rete_core::PyramidAlgo::from_cli(&pyramid_algo).unwrap_or_default(),
            commands::card::CardArgs {
                enabled: card,
                file: card_file,
                title,
                license,
                source,
                description,
                created,
            },
            label_index,
        ),
        Command::Query {
            keys: _,
            file,
            subject,
            predicate,
            object,
        } => commands::query::query(&file, subject, predicate, object),
        Command::Why {
            file,
            subject,
            predicate,
            object,
            json,
        } => commands::query::why(&file, subject, predicate, object, json),
        Command::Summary { file, level } => commands::inspect::summary(&file, level),
        Command::Communities {
            file,
            json,
            round,
            min_size,
            profile,
            predicate,
        } => commands::communities::communities(
            &file,
            json,
            round,
            min_size.unwrap_or(1),
            profile,
            predicate.as_deref(),
        ),
        Command::Predicates { file } => commands::inspect::predicates(&file),
        Command::Schema { file } => commands::inspect::schema(&file),
        Command::Reach {
            file,
            predicate,
            seeds,
            seeds_file,
            reverse,
            parallel,
            count,
        } => commands::reach::reach(
            &file, &predicate, seeds, seeds_file, reverse, parallel, count,
        ),
        Command::Edges(args) => commands::edges::edges(args),
        Command::Blob(args) => commands::blob::blob(args),
        Command::Bgp { file, query } => commands::query::bgp(&file, &query),
        Command::Reason {
            file,
            url,
            materialize,
            format,
            check,
            verify_card,
        } => commands::reason::reason_cmd(
            file.as_deref(),
            url.as_deref(),
            materialize,
            &format,
            check,
            verify_card,
        ),
        Command::Shacl {
            file,
            shapes,
            graph,
            format,
        } => commands::shacl::shacl_cmd(&file, &shapes, graph.as_deref(), &format),
        Command::ShaclUrl {
            url,
            shapes,
            format,
        } => commands::shacl::shacl_url(&url, &shapes, &format),
        Command::Cost {
            source,
            query,
            query_file,
            dump,
            graph,
            subject,
            predicate,
            object,
            json,
            explain,
        } => {
            if dump {
                commands::cost::dump_cost(
                    &source,
                    &commands::export::ExportFilter {
                        graph: graph.map(|g| (!g.is_empty()).then_some(g)),
                        subject: subject.as_deref().map(commands::export::canonical_term),
                        predicate: predicate.as_deref().map(commands::export::canonical_term),
                        object: object.as_deref().map(commands::export::canonical_term),
                    },
                    json,
                )
            } else {
                let query = commands::query_text::read_optional(query, query_file.as_deref())?
                    .ok_or_else(|| {
                        anyhow::anyhow!(
                            "`rete cost` needs a SPARQL query (an argument or --query-file), \
                             or `--dump` to preview a dump"
                        )
                    })?;
                commands::cost::cost(&source, &query, json, explain)
            }
        }
        Command::Progressive {
            source,
            query,
            query_file,
            json,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::progressive::progressive(&source, &query, json)
        }
        Command::Sparql {
            keys: _,
            file,
            query,
            query_file,
            json,
            entail,
            union_default_graph,
            memory_budget_mb,
            limits,
            syntax,
            services,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::query::sparql(
                &file,
                &query,
                json,
                entail,
                union_default_graph,
                memory_budget_mb,
                limits.limits(),
                syntax.surface()?,
                &services,
            )
        }
        Command::Serve {
            file,
            bind,
            token,
            journal,
            union_default_graph,
            syntax,
        } => commands::serve::serve(
            &file,
            &bind,
            token.as_deref(),
            journal.as_deref(),
            union_default_graph,
            syntax.surface()?,
        ),
        Command::Gql {
            keys: _,
            source,
            query,
            query_file,
            to_sparql,
            json,
            entail,
            union_default_graph,
            memory_budget_mb,
            limits,
            syntax,
            services,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::query::gql(
                &source,
                &query,
                commands::query::GqlRun {
                    to_sparql,
                    json,
                    entail,
                    union_default_graph,
                    memory_budget_mb,
                    limits: limits.limits(),
                    surface: syntax.surface()?,
                    services: &services,
                },
            )
        }
        Command::Cypher {
            keys: _,
            file,
            query,
            query_file,
            base,
            json,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::query::cypher_cmd(&file, &query, &base, json)
        }
        Command::SummaryUrl { url } => commands::url::summary_url(&url),
        Command::QueryUrl {
            keys: _,
            url,
            subject,
            predicate,
            object,
        } => commands::url::query_url(&url, subject, predicate, object),
        Command::SparqlUrl {
            keys: _,
            url,
            query,
            query_file,
            json,
            entail,
            union_default_graph,
            memory_budget_mb,
            limits,
            syntax,
            services,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::url::sparql_url(
                &url,
                &query,
                json,
                entail,
                union_default_graph,
                memory_budget_mb,
                limits.limits(),
                syntax.surface()?,
                &services,
            )
        }
        Command::WhyUrl {
            url,
            subject,
            predicate,
            object,
            json,
        } => commands::url::why_url(&url, subject, predicate, object, json),
        Command::Federate {
            sources,
            query,
            query_file,
            json,
            no_route,
            disjoint,
            union_default_graph,
            limits,
            syntax,
        } => {
            let query = commands::query_text::read(query, query_file.as_deref())?;
            commands::federate::federate(
                &sources,
                &query,
                json,
                !no_route,
                disjoint,
                union_default_graph,
                limits.limits(),
                syntax.surface()?,
            )
        }
        Command::Local { command } => command.run(),
        Command::Manifest { command } => match command {
            ManifestCommand::Init {
                manifest,
                base,
                name,
                manifest_version,
                write,
            } => commands::manifest::init(
                &manifest,
                &base,
                name.as_deref(),
                manifest_version,
                &write,
            ),
            ManifestCommand::Add {
                manifest,
                adds,
                dels,
                expected_revision,
                write,
            } => commands::manifest::add(
                &manifest,
                adds.as_deref(),
                dels.as_deref(),
                expected_revision.as_deref(),
                &write,
            ),
            ManifestCommand::Status {
                manifest,
                count,
                json,
                revision,
            } => commands::manifest::status(&manifest, count, json, revision.as_deref()),
            ManifestCommand::Query {
                manifest,
                query,
                query_file,
                json,
                entail,
                revision,
            } => {
                let query = commands::query_text::read(query, query_file.as_deref())?;
                commands::manifest::query(&manifest, &query, json, entail, revision.as_deref())
            }
            ManifestCommand::Seal {
                manifest,
                journal,
                dir,
                expected_revision,
                write,
            } => commands::manifest::seal(
                &manifest,
                journal.as_deref(),
                dir.as_deref(),
                expected_revision.as_deref(),
                &write,
            ),
            ManifestCommand::Compact {
                manifest,
                output,
                no_pyramid,
                write,
            } => commands::manifest::compact(&manifest, output.as_deref(), no_pyramid, &write),
            ManifestCommand::Migrate { manifest, write } => {
                commands::manifest::migrate(&manifest, &write)
            }
        },
    }
}

fn generate_release_artifacts(output: &Path) -> anyhow::Result<()> {
    use clap_complete::Shell;
    use std::fs::File;

    std::fs::create_dir_all(output)?;
    for (shell, name) in [
        (Shell::Bash, "rete.bash"),
        (Shell::Zsh, "_rete"),
        (Shell::Fish, "rete.fish"),
        (Shell::PowerShell, "rete.ps1"),
    ] {
        let mut command = Cli::command();
        let mut file = File::create(output.join(name))?;
        clap_complete::generate(shell, &mut command, "rete", &mut file);
    }

    let mut man = File::create(output.join("rete.1"))?;
    clap_mangen::Man::new(Cli::command()).render(&mut man)?;
    Ok(())
}

#[cfg(test)]
mod federate_tests {
    use crate::commands::federate::source_predicates;
    use rete_core::FederationMerge as MergeAcc;
    use rete_core::{
        build_pyramid_meta, eval_query, query_predicates, write_dataset_v05 as write_dataset,
        Binding, DictionaryBuilder, GraphIndexBuilder, QueryOutput, Rete, DEFAULT_TILE_BUDGET,
    };

    /// Build an in-memory `.rete` from `(s, p, o)` N-Triples-token triples.
    fn build_bytes(triples: &[(&str, &str, &str)]) -> Vec<u8> {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let ids: Vec<(u32, u32, u32)> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for &t in &ids {
            ib.push(t);
        }
        let (meta, levels) = build_pyramid_meta(&dict, &ids, DEFAULT_TILE_BUDGET);
        write_dataset(&dict, &ib.build(), &[], false, &meta, levels)
    }

    /// Write a built `.rete` to a temp path and return it.
    fn temp_rete(name: &str, triples: &[(&str, &str, &str)]) -> std::path::PathBuf {
        let path =
            std::env::temp_dir().join(format!("rete_fed_{name}_{}.rete", std::process::id()));
        std::fs::write(&path, build_bytes(triples)).unwrap();
        path
    }

    const CITES: &str = "<http://purl.org/spar/cito/cites>";
    const DATE: &str = "<http://purl.org/dc/terms/date>";

    /// SELECT federation across two shards: union + dedup of term-level rows.
    /// File A and B share one citing IRI (must dedup) and each have a unique one.
    #[test]
    fn federate_select_unions_and_dedups() {
        let a = temp_rete(
            "a",
            &[
                ("<http://a/1>", CITES, "<http://target>"),
                ("<http://shared>", CITES, "<http://target>"),
            ],
        );
        let b = temp_rete(
            "b",
            &[
                ("<http://b/1>", CITES, "<http://target>"),
                ("<http://shared>", CITES, "<http://target>"),
            ],
        );

        let q = format!("SELECT ?citing WHERE {{ ?citing {CITES} <http://target> }}");

        let mut acc = MergeAcc::default();
        for src in [&a, &b] {
            let bytes = std::fs::read(src).unwrap();
            let rete = Rete::open(&bytes).unwrap();
            acc.absorb(eval_query(&rete, &q).unwrap());
        }
        let out = acc.into_output();
        let QueryOutput::Select(_, rows) = out else {
            panic!("expected SELECT")
        };
        // 3 distinct citing IRIs: a/1, b/1, shared (the duplicate is deduped).
        let citings: std::collections::BTreeSet<String> = rows
            .iter()
            .map(|r| r.get("citing").cloned().unwrap_or_default())
            .collect();
        assert_eq!(citings.len(), 3, "rows: {rows:?}");
        assert!(citings.contains("<http://shared>"));
        assert!(citings.contains("<http://a/1>"));
        assert!(citings.contains("<http://b/1>"));

        std::fs::remove_file(&a).ok();
        std::fs::remove_file(&b).ok();
    }

    /// Routing prunes a source whose predicate set is disjoint from the query's.
    /// File A uses `cites`; file B uses only `date`. A `cites` query must keep A
    /// and prune B.
    #[test]
    fn routing_prunes_predicate_disjoint_source() {
        let a = temp_rete("ra", &[("<http://a/1>", CITES, "<http://target>")]);
        let b = temp_rete("rb", &[("<http://b/1>", DATE, "\"2021\"")]);

        let q = format!("SELECT ?x WHERE {{ ?x {CITES} <http://target> }}");
        let query_preds = query_predicates(&q).unwrap();
        assert!(query_preds.contains(CITES));

        let preds_a = source_predicates(a.to_str().unwrap()).unwrap().unwrap();
        let preds_b = source_predicates(b.to_str().unwrap()).unwrap().unwrap();
        // A shares the query predicate → kept; B is disjoint → pruned.
        assert!(!query_preds.is_disjoint(&preds_a));
        assert!(query_preds.is_disjoint(&preds_b));

        std::fs::remove_file(&a).ok();
        std::fs::remove_file(&b).ok();
    }

    /// ASK federation is a logical OR across sources.
    #[test]
    fn federate_ask_is_or() {
        let mut acc = MergeAcc::default();
        acc.absorb(QueryOutput::Ask(false));
        acc.absorb(QueryOutput::Ask(true));
        assert!(matches!(acc.into_output(), QueryOutput::Ask(true)));

        let mut acc2 = MergeAcc::default();
        acc2.absorb(QueryOutput::Ask(false));
        acc2.absorb(QueryOutput::Ask(false));
        assert!(matches!(acc2.into_output(), QueryOutput::Ask(false)));
    }

    /// CONSTRUCT federation unions + dedups triples.
    #[test]
    fn federate_construct_unions_and_dedups() {
        let dup = (
            "<http://s>".to_string(),
            "<http://p>".to_string(),
            "<http://o>".to_string(),
        );
        let uniq = (
            "<http://s2>".to_string(),
            "<http://p>".to_string(),
            "<http://o2>".to_string(),
        );
        let mut acc = MergeAcc::default();
        acc.absorb(QueryOutput::Construct(vec![dup.clone()]));
        acc.absorb(QueryOutput::Construct(vec![dup.clone(), uniq.clone()]));
        let QueryOutput::Construct(ts) = acc.into_output() else {
            panic!("expected CONSTRUCT")
        };
        assert_eq!(ts.len(), 2);
        assert!(ts.contains(&dup));
        assert!(ts.contains(&uniq));
    }

    /// `query_predicates` extracts BGP and property-path predicates; a variable
    /// predicate contributes nothing (so routing cannot prune on it).
    #[test]
    fn query_predicates_extraction() {
        let p = query_predicates(&format!(
            "SELECT ?x WHERE {{ ?x {CITES} ?y . ?y {DATE} ?d }}"
        ))
        .unwrap();
        assert!(p.contains(CITES) && p.contains(DATE));

        let var = query_predicates("SELECT ?x ?p WHERE { ?x ?p ?y }").unwrap();
        assert!(var.is_empty());

        // A `+` property path still surfaces its predicate IRI.
        let path = query_predicates(&format!("SELECT ?x WHERE {{ ?x {CITES}+ ?y }}")).unwrap();
        assert!(path.contains(CITES));
    }

    /// Row order is stable: first source's rows precede the second's new rows.
    #[test]
    fn select_merge_is_stable() {
        let mut a = Binding::new();
        a.insert("v".into(), "<http://1>".into());
        let mut b = Binding::new();
        b.insert("v".into(), "<http://2>".into());
        let mut acc = MergeAcc::default();
        acc.absorb(QueryOutput::Select(vec!["v".into()], vec![a.clone()]));
        acc.absorb(QueryOutput::Select(
            vec!["v".into()],
            vec![a.clone(), b.clone()],
        ));
        let QueryOutput::Select(_, rows) = acc.into_output() else {
            panic!()
        };
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("v").unwrap(), "<http://1>");
        assert_eq!(rows[1].get("v").unwrap(), "<http://2>");
    }
}
