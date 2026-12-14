//! R bindings (extendr) for the rete engine: open a `.rete` file — local
//! path, HTTP(S) URL, or a raw vector — and query it with SPARQL. The method
//! surface mirrors the Python client; structured results cross into R as the
//! engine's JSON envelope and are parsed by the package's R layer. Errors
//! surface as ordinary R conditions via `throw_r_error`.

mod readers;

use std::sync::Arc;

use extendr_api::prelude::*;
use rete_core::{
    eval_query_with, results_envelope_json, schema_profile, BlockCacheReader, CountingReader,
    FederateOptions, QueryLimits, QueryOpts, RangeReader, Rete, ReteSource, DEFAULT_BLOCK,
};

use readers::{AnyReader, HttpRangeReader, LocalRangeReader};

/// Version of the JSON envelopes (mirrors the other clients).
const JSON_SCHEMA_VERSION: u8 = 1;

fn fail<E: std::fmt::Display>(e: E) -> ! {
    throw_r_error(e.to_string())
}

/// Block size for the read-through cache, auto-tuned from the file size
/// (same policy as the playground and the Python client).
fn auto_block(len: u64) -> u64 {
    const MB: u64 = 1 << 20;
    let mult: u64 = if len > 100 * MB {
        8
    } else if len > 10 * MB {
        4
    } else {
        2
    };
    mult * DEFAULT_BLOCK
}

/// Seal keys (64 hex characters each) for a graph, matched by key id to the
/// slots of the file. They belong to this graph alone.
fn attach_keys(rete: &Rete, keys: &[String]) {
    let parsed: Vec<rete_core::seal::SealKey> = keys
        .iter()
        .map(
            |k| match rete_core::seal::SealKey::from_file_bytes(k.as_bytes()) {
                Ok(key) => key,
                Err(_) => fail("a seal key is 64 hex characters"),
            },
        )
        .collect();
    if parsed.is_empty() {
        return;
    }
    if let Err(e) = rete.set_seal_keys(&parsed) {
        fail(e);
    }
}

/// The age identities of one open: `AGE-SECRET-KEY-1...` lines (the text of an
/// identity file works too) and a passphrase (`""` for none). Used for this
/// open alone.
fn age_identities(identity: &[String], passphrase: &str) -> Option<rete_core::age::Identities> {
    let mut ids = rete_core::age::Identities::new();
    for text in identity {
        if let Err(e) = ids.add_identity_file(text) {
            fail(e);
        }
    }
    if !passphrase.is_empty() {
        ids.add_passphrase(passphrase.to_string());
    }
    (!ids.is_empty()).then_some(ids)
}

/// A sealed item that did not open is an error that names it.
fn sealed_guard(rete: &Rete) {
    if let Some(e) = rete.dictionary().blobs().and_then(|b| b.take_error()) {
        fail(e);
    }
}

/// Open lazily. An age-encrypted file is decrypted BELOW the block cache (a
/// block is then a span of plaintext chunks); the counters see the ciphertext
/// the disk or the network returned.
fn open_lazy(
    reader: AnyReader,
    keys: &[String],
    ids: Option<rete_core::age::Identities>,
) -> RGraph {
    use rete_core::age;
    let head = match reader.read_at(0, reader.len().min(age::MAGIC.len() as u64)) {
        Ok(head) => head,
        Err(e) => fail(e),
    };
    let kind = age::detect(&head);
    if kind == age::Detect::Armored {
        fail(age::AgeError::Armored);
    }
    let counting = Arc::new(CountingReader::new(reader));
    let (rete, file_len) = if kind == age::Detect::Age {
        let plain = match age::AgeReader::open(counting.clone(), &ids.unwrap_or_default()) {
            Ok(plain) => plain,
            Err(e) => fail(e),
        };
        let file_len = plain.len();
        let cached = Arc::new(BlockCacheReader::new(plain, auto_block(file_len)));
        match Rete::open_ranged_lazy(cached) {
            Ok(rete) => (rete, file_len),
            Err(e) => fail(e),
        }
    } else {
        let file_len = counting.len();
        let cached = Arc::new(BlockCacheReader::new(
            counting.clone(),
            auto_block(file_len),
        ));
        match Rete::open_ranged_lazy(cached) {
            Ok(rete) => (rete, file_len),
            Err(e) => fail(e),
        }
    };
    attach_keys(&rete, keys);
    RGraph {
        rete,
        reader: Some(counting),
        file_len,
    }
}

/// A `.rete` opened once and kept resident, so repeated queries reuse the
/// decoded dictionary chunks, faulted index tiles, and the block cache.
/// The struct-level `#[extendr]` generates the Robj conversions (extendr 0.8
/// splits them from the impl-level macro).
#[extendr]
struct RGraph {
    rete: Rete,
    reader: Option<Arc<CountingReader<AnyReader>>>,
    file_len: u64,
}

#[extendr]
impl RGraph {
    /// Open a local `.rete` file lazily (positional reads). `keys` are seal
    /// keys, `identity` and `passphrase` open an age-encrypted file.
    fn from_path(path: &str, keys: Vec<String>, identity: Vec<String>, passphrase: &str) -> Self {
        let ids = age_identities(&identity, passphrase);
        match LocalRangeReader::open(path) {
            Ok(reader) => open_lazy(AnyReader::Local(reader), &keys, ids),
            Err(e) => fail(e),
        }
    }

    /// Open a remote `.rete` over HTTP range requests, lazily.
    fn from_url(url: &str, keys: Vec<String>, identity: Vec<String>, passphrase: &str) -> Self {
        let ids = age_identities(&identity, passphrase);
        match HttpRangeReader::open(url) {
            Ok(reader) => open_lazy(AnyReader::Http(reader), &keys, ids),
            Err(e) => fail(e),
        }
    }

    /// Open a `.rete` image held in memory (a raw vector from R).
    fn from_bytes(data: Robj, keys: Vec<String>, identity: Vec<String>, passphrase: &str) -> Self {
        let Some(bytes) = data.as_raw_slice() else {
            fail("`source` must be a raw vector holding a complete .rete image");
        };
        // An age image is decrypted into memory, with these identities alone.
        let ids = age_identities(&identity, passphrase);
        let rete = match rete_core::age::with_identities(ids, || Rete::open(bytes)) {
            Ok(rete) => rete,
            Err(e) => fail(e),
        };
        attach_keys(&rete, &keys);
        RGraph {
            rete,
            reader: None,
            file_len: bytes.len() as u64,
        }
    }

    /// Run a SPARQL query; returns the JSON result envelope (parsed in R).
    /// `reason = TRUE` turns on OWL 2 QL entailment by query rewriting;
    /// `union_default = TRUE` lets a pattern outside `GRAPH` match every graph.
    fn query(&self, query: &str, reason: bool, union_default: bool) -> String {
        let opts = QueryOpts {
            reason,
            union_default_graph: union_default,
            ..QueryOpts::default()
        };
        let out = match eval_query_with(&self.rete, query, opts) {
            Ok(out) => out,
            Err(e) => fail(e),
        };
        sealed_guard(&self.rete);
        if self.rete.index_incomplete() {
            fail("a range fetch failed mid-query; refusing to return incomplete results — retry");
        }
        results_envelope_json(&out, &format!(r#","schemaVersion":{JSON_SCHEMA_VERSION}"#))
    }

    /// Translate a GQL read query (`MATCH … RETURN …`) to SPARQL, resolving
    /// its bare names against this file. `rete_gql()` runs the result.
    fn gql_to_sparql(&self, query: &str) -> String {
        let out = match rete_core::gql_to_sparql(&self.rete, query) {
            Ok(out) => out,
            Err(e) => fail(e),
        };
        sealed_guard(&self.rete);
        if self.rete.index_incomplete() {
            fail("a range fetch failed mid-query; refusing to return incomplete results — retry");
        }
        out
    }

    /// Header summary as JSON.
    fn info(&self) -> String {
        let h = self.rete.header();
        format!(
            r#"{{"schemaVersion":{JSON_SCHEMA_VERSION},"quads":{},"terms":{},"pyramidLevels":{},"namedGraphs":{}}}"#,
            h.quad_count,
            h.term_count,
            h.pyramid_levels,
            self.rete.graph_names().len()
        )
    }

    /// Named-graph IRI tokens of a dataset (cleaned in R).
    fn graph_names(&self) -> Vec<String> {
        self.rete
            .graph_names()
            .into_iter()
            .map(str::to_owned)
            .collect()
    }

    /// Label prefix search as JSON `[{"label":…,"subject":…}, …]`.
    fn prefix_search(&self, prefix: &str, limit: i32) -> String {
        let hits: Vec<serde_json::Value> = self
            .rete
            .prefix_search(prefix, limit.max(0) as usize)
            .into_iter()
            .map(|(label, subject)| serde_json::json!({ "label": label, "subject": subject }))
            .collect();
        serde_json::to_string(&hits).unwrap_or_else(|e| fail(e))
    }

    /// Full-text search over the TEXT_INDEX; returns subject tokens.
    fn text_search(&self, words: Vec<String>, contains: &str, limit: i32) -> Vec<String> {
        let refs: Vec<&str> = words.iter().map(String::as_str).collect();
        let contains = if contains.is_empty() {
            None
        } else {
            Some(contains)
        };
        self.rete
            .text_search(&refs, contains, limit.max(0) as usize)
    }

    /// Class/predicate profile as JSON.
    fn schema(&self) -> String {
        let (classes, relations) = schema_profile(&self.rete);
        serde_json::to_string(&serde_json::json!({
            "schemaVersion": JSON_SCHEMA_VERSION,
            "classes": classes,
            "relations": relations,
        }))
        .unwrap_or_else(|e| fail(e))
    }

    /// The embedded Dataset Card JSON, or "" when the file carries none.
    /// Lazy opens fetch only the metadata section's byte range.
    fn card(&self) -> String {
        if let Some(reader) = &self.reader {
            let bytes = match rete_core::read_metadata_ranged(reader.as_ref()) {
                Ok(bytes) => bytes,
                Err(e) => fail(e),
            };
            return bytes
                .map(|b| String::from_utf8_lossy(&b).into_owned())
                .unwrap_or_default();
        }
        self.rete
            .metadata()
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default()
    }

    /// The card's `signals.quoted_triples` as JSON, read off the header's
    /// `FLAG_HAS_QUOTED_TRIPLES` exactly as `rete card` measures it (never stored,
    /// so files built before the signal existed answer it too).
    fn quoted_triples_signal(&self) -> String {
        let signal = rete_core::card::QuotedTriplesSignal::probe(self.rete.header());
        serde_json::to_string(&signal).unwrap_or_else(|e| fail(e))
    }

    /// Cumulative physical fetch counters as JSON.
    fn stats(&self) -> String {
        let (bytes, requests) = match &self.reader {
            Some(r) => (r.bytes_read(), r.requests()),
            None => (0, 0),
        };
        format!(
            r#"{{"schemaVersion":{JSON_SCHEMA_VERSION},"fileLength":{},"bytes":{bytes},"requests":{requests}}}"#,
            self.file_len
        )
    }

    /// blake3-16 hex content hash.
    fn content_hash(&self) -> String {
        self.rete
            .header()
            .content_hash
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }
}

/// Serialize the Dataset Card: caller's curated JSON plus the count fields
/// the CLI card schema requires (mirrors the Python client's card_bytes).
fn card_bytes(
    curated: Option<serde_json::Value>,
    stats: &rete_core::ingest::BuildStats,
) -> Vec<u8> {
    let Some(mut value) = curated else {
        return Vec::new();
    };
    let obj = value.as_object_mut().expect("validated as object");
    obj.insert("triple_count".into(), stats.default_triples.into());
    obj.insert("quad_count".into(), stats.statements.into());
    obj.insert("named_graph_count".into(), stats.named_graphs.into());
    obj.insert("term_count".into(), stats.terms.into());
    obj.insert(
        "format_version".into(),
        rete_core::LEGACY_FORMAT_VERSION.into(),
    );
    serde_json::to_vec(&value).unwrap_or_default()
}

/// The curated half of a card, typed and validated exactly as
/// `rete build --card-file` validates it — the input card derivation takes.
/// Mirrors the Python client's `curated_for_derivation`: `queries` is split
/// off (it is written by the caller, not derived) and appended afterwards.
fn curated_for_derivation(
    value: serde_json::Value,
) -> (
    rete_core::card::CardInput,
    Vec<rete_core::card::ExampleQuery>,
) {
    let mut obj = match value {
        serde_json::Value::Object(o) => o,
        _ => fail("card must be a JSON object"),
    };
    let examples: Vec<rete_core::card::ExampleQuery> = match obj.remove("queries") {
        None => Vec::new(),
        Some(q) => match serde_json::from_value(q) {
            Ok(v) => v,
            Err(e) => fail(format!(
                "card `queries` is not a list of example queries: {e}"
            )),
        },
    };
    let doc = serde_json::Value::Object(obj);
    // The document validator first: its wording is the CLI's.
    if let Err(e) = rete_core::card::validate_curated_card(&doc) {
        fail(e);
    }
    match rete_core::card::CardInput::from_json_str(&doc.to_string()) {
        Ok(curated) => (curated, examples),
        Err(e) => fail(e),
    }
}

/// Build a complete `.rete` file image from RDF text, or from a raw vector
/// (required for `"jelly"`, which is binary). `card_json` may be ""
/// (no card); `pyramid_algo` is "louvain", "types", or "none";
/// `derive_card` opts into the auto-derived card profile;
/// `quoted_triple_syntax` ("rdf-star" or "rdf12") is how Turtle/TriG
/// `<< … >>` is read. `blobs` is the blob section's threshold in bytes
/// (`rete build --blobs=MIN`), 0 for none. `seal_key` is `rete build
/// --seal-key` as 64 hex characters, "" for none. Internal — users call the
/// documented `rete_build()`.
/// @noRd
#[extendr]
#[allow(clippy::too_many_arguments)]
fn build_dataset(
    text: Robj,
    format: &str,
    card_json: &str,
    pyramid_algo: &str,
    text_index: bool,
    derive_card: bool,
    quoted_triple_syntax: &str,
    blobs: f64,
    seal_key: &str,
) -> Vec<u8> {
    let seal = if seal_key.is_empty() {
        None
    } else {
        match rete_core::seal::SealKey::from_file_bytes(seal_key.as_bytes()) {
            Ok(k) => Some(k),
            Err(_) => fail("a seal key is 64 hex characters"),
        }
    };
    let blobs: Option<usize> = if blobs == 0.0 {
        None
    } else if blobs.is_finite() && blobs >= 1.0 && blobs.fract() == 0.0 && blobs < 9.0e15 {
        Some(blobs as usize)
    } else {
        fail("blobs must be TRUE, FALSE or a whole number of bytes, at least 1")
    };
    let surface = match rete_core::ingest::QuotedTripleSurface::parse(quoted_triple_syntax) {
        Some(surface) => surface,
        None => fail(format!(
            "unknown quoted_triple_syntax {quoted_triple_syntax:?} (expected \"rdf-star\" or \"rdf12\")"
        )),
    };
    let (with_pyramid, algo) = match pyramid_algo {
        "none" => (false, rete_core::PyramidAlgo::Louvain),
        other => match rete_core::PyramidAlgo::from_cli(other) {
            Some(algo) => (true, algo),
            None => fail(format!("unknown pyramid algo {other:?}")),
        },
    };
    let curated: Option<serde_json::Value> = if card_json.is_empty() {
        None
    } else {
        match serde_json::from_str::<serde_json::Value>(card_json) {
            Ok(value) if value.is_object() => Some(value),
            Ok(_) => fail("card must be a JSON object"),
            Err(e) => fail(format!("card is not valid JSON: {e}")),
        }
    };
    // Validate + type the curated half BEFORE parsing, so a malformed card
    // fails before the graph is read rather than after.
    let derived_input = if derive_card {
        Some(curated_for_derivation(
            curated.clone().unwrap_or_else(|| serde_json::json!({})),
        ))
    } else {
        None
    };
    let (data, as_text): (&[u8], Option<&str>) = if let Some(raw) = text.as_raw_slice() {
        (raw, None)
    } else if let Some(s) = text.as_str() {
        (s.as_bytes(), Some(s))
    } else {
        fail("`text` must be a character string, or a raw vector (the bytes of a .jelly file)")
    };
    let parsed = match (as_text, format) {
        (None, "jelly") => rete_core::ingest::parse_jelly_bytes(data),
        (Some(_), "jelly") => fail(
            "jelly is a binary format: pass the file's bytes as a raw vector (readBin()), not text",
        ),
        (None, _) => match std::str::from_utf8(data) {
            Ok(t) => rete_core::ingest::parse_statements_audited_surface(t, format, None, surface),
            Err(e) => fail(format!("input is not valid UTF-8 text: {e}")),
        },
        (Some(t), _) => {
            rete_core::ingest::parse_statements_audited_surface(t, format, None, surface)
        }
    };
    let quads = match parsed {
        Ok(quads) => quads,
        Err(e) => fail(e),
    };
    if quads.is_empty() {
        fail("no statements parsed (empty input or only comments)");
    }
    let read = quads.len() as u64;
    let finish = |bytes: Vec<u8>, stats: &rete_core::ingest::BuildStats| -> Vec<u8> {
        use rete_core::build_record as br;
        let record = br::to_json(
            &br::Record {
                front_end: br::front_end::R.into(),
                front_end_version: env!("CARGO_PKG_VERSION").into(),
                built_at: br::timestamp(),
                options: br::Options {
                    command: "build_dataset".into(),
                    format: Some(format.to_string()),
                    no_pyramid: !with_pyramid,
                    text_index,
                    pyramid_algo: with_pyramid.then(|| pyramid_algo.to_string()),
                    blobs: blobs.map(|n| n as u64),
                    seal: seal
                        .as_ref()
                        .map(|k| {
                            vec![rete_core::seal::Slot {
                                slot: 0,
                                kid: k.kid_hex(),
                            }]
                        })
                        .unwrap_or_default(),
                    ..Default::default()
                },
                inputs: vec![{
                    let name = if as_text.is_some() { "string" } else { "bytes" };
                    match seal.as_ref() {
                        Some(k) => br::Input::from_bytes_sealed(name, format, data, k),
                        None => br::Input::from_bytes(name, format, data),
                    }
                }],
                statements_read: Some(read),
            },
            Some(stats),
        );
        match br::finish_in_ram(bytes, Some(&record)) {
            Ok(b) => b,
            Err(e) => fail(e),
        }
    };
    let opts = rete_core::ingest::AssembleOptions {
        with_pyramid,
        with_text_index: text_index,
        algo,
        blobs,
        seal: seal.as_ref(),
        ..rete_core::ingest::AssembleOptions::bindings()
    };
    if let Some((input, examples)) = derived_input {
        let (bytes, stats) =
            rete_core::ingest::assemble_dataset_checked(quads, &opts, move |stats, quads| {
                let mut card = rete_core::card::derive_card(
                    quads,
                    stats.terms as u64,
                    stats.named_graphs as u64,
                    input,
                );
                card.queries.extend(examples);
                // Two-stage, exactly as the CLI does it: derive while the quads
                // are resident, stamp the DEDUPLICATED counts once the indexes
                // exist.
                rete_core::ingest::DeferredMetadata::new(move |counts| {
                    card.with_final_counts(counts).to_json_bytes()
                })
            })
            .unwrap_or_else(|e| fail(e));
        return finish(bytes, &stats);
    }
    let (bytes, stats) =
        rete_core::ingest::assemble_dataset_checked(quads, &opts, move |stats, _quads| {
            card_bytes(curated, stats)
        })
        .unwrap_or_else(|e| fail(e));
    finish(bytes, &stats)
}

/// Run one SPARQL query over several open graphs and merge the results (union
/// federation, `rete_core::federate`). `graphs` is a list of `RGraph` pointers,
/// `names` labels them in the report and in errors. The four limits are numbers
/// bounding the whole federation; a negative or `NA` one is not set. Returns the
/// usual JSON envelope plus a `federation` member with the per-source account.
/// Internal — users call the documented `rete_federate()`.
/// @noRd
#[extendr]
#[allow(clippy::too_many_arguments)]
fn federate_graphs(
    graphs: List,
    names: Vec<String>,
    query: &str,
    route: bool,
    disjoint: bool,
    union_default: bool,
    max_rows_held: f64,
    max_fetch_bytes: f64,
    timeout: f64,
    max_result_rows: f64,
) -> String {
    if graphs.len() != names.len() {
        fail("graphs and names differ in length");
    }
    let mut pointers: Vec<ExternalPtr<RGraph>> = Vec::with_capacity(graphs.len());
    for (_, robj) in graphs.iter() {
        match ExternalPtr::<RGraph>::try_from(robj) {
            Ok(p) => pointers.push(p),
            Err(_) => fail("every source must be a graph from rete_open()"),
        }
    }
    let count = |v: f64| (v.is_finite() && v >= 0.0).then_some(v as u64);
    let limits = QueryLimits {
        max_rows_held: count(max_rows_held),
        max_fetch_bytes: count(max_fetch_bytes),
        timeout: (timeout.is_finite() && timeout >= 0.0)
            .then(|| std::time::Duration::from_secs_f64(timeout)),
        max_result_rows: count(max_result_rows),
    };
    let sources: Vec<ReteSource> = names
        .iter()
        .zip(&pointers)
        .map(|(n, p)| ReteSource::new(n, &p.rete))
        .collect();
    let opts = FederateOptions {
        route,
        disjoint,
        query: QueryOpts {
            union_default_graph: union_default,
            limits,
            ..QueryOpts::default()
        },
    };
    let got = match rete_core::federate(&sources, query, opts, |_| {}) {
        Ok(got) => got,
        Err(e) => fail(e),
    };
    for p in &pointers {
        sealed_guard(&p.rete);
    }
    if pointers.iter().any(|p| p.rete.index_incomplete()) {
        fail("a range fetch failed mid-query; refusing to return incomplete results — retry");
    }
    let report: Vec<serde_json::Value> = got
        .sources
        .iter()
        .map(|s| {
            serde_json::json!({
                "name": s.name,
                "pruned": s.pruned,
                "contributed": s.contributed,
                "routingError": s.routing_error,
            })
        })
        .collect();
    let extra = format!(
        r#","schemaVersion":{JSON_SCHEMA_VERSION},"federation":{}"#,
        serde_json::json!({ "sources": report })
    );
    results_envelope_json(&got.output, &extra)
}

/// Version of the Rust engine compiled into this package. The package's own
/// version tracks the binding and shares only the engine's major.minor, so this
/// is what answers "which engine am I actually running?".
/// @export
#[extendr]
fn engine_version() -> String {
    rete_core::VERSION.to_string()
}

// Macro to generate exports.
extendr_module! {
    mod rete;
    fn build_dataset;
    fn engine_version;
    fn federate_graphs;
    impl RGraph;
}
