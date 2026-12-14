//! Python bindings for the rete engine: open a `.rete` file — local path,
//! HTTP(S) URL, in-memory bytes, or a user-supplied reader — and query it with
//! SPARQL. The method surface mirrors the wasm `Graph`/`RemoteGraph`
//! (`crates/rete-wasm`); results use the same JSON envelope, parsed into
//! Python values by the pure-Python `rete_graph` wrapper package.
//!
//! Every potentially slow call runs inside `Python::detach` (PyO3's name for
//! the old `allow_threads` since 0.26): opening, querying, dumping, searching,
//! validating, building and deriving a card never hold the GIL, so other
//! Python threads keep running. Inside those calls the native wheels use more
//! than one core: remote range fetches fan out over the HTTP reader's threads,
//! and rete-core's `parallel` feature (rayon, off on Pyodide) spreads a build's
//! sorts and compression and a query's dictionary decodes across the machine.

mod edges;
#[cfg(not(target_os = "emscripten"))]
mod local;
mod readers;

#[cfg(not(target_os = "emscripten"))]
use std::io::Read;
use std::sync::Arc;

use pyo3::exceptions::{PyRuntimeError, PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyBytes};
#[cfg(not(target_os = "emscripten"))]
use rete_core::parse_sparql_json_results;
use rete_core::{
    eval_query_with_warnings, gql_to_sparql, results_envelope_json, schema_profile, validate_shacl,
    warnings_json, Binding, BlockCacheReader, CountingReader, DataGraph, FederateOptions,
    FileServices, QueryOpts, RangeReader, Rete, ReteGraph, ReteSource, ServiceClient, ShaclShapes,
    DEFAULT_BLOCK,
};

#[cfg(not(target_os = "emscripten"))]
use readers::HttpRangeReader;
use readers::{AnyReader, LocalRangeReader, PyRangeReader};

/// Version of the JSON envelopes (mirrors rete-wasm's `JSON_SCHEMA_VERSION`).
const JSON_SCHEMA_VERSION: u8 = 1;

/// Cap on a SERVICE response body — a runaway endpoint must not exhaust RAM.
#[cfg(not(target_os = "emscripten"))]
const MAX_SERVICE_RESPONSE: u64 = 256 * 1024 * 1024;

/// Quads resolved per [`Graph::dump_batch`] call — the memory bound of the
/// whole lazy dump path (`Graph.iter_quads` / `Graph.to_nquads` upstream).
/// 10 000 triples of typical terms is a few MB of Python objects in flight:
/// small enough to be noise beside the interpreter, large enough that the
/// per-call cost (one GIL round trip, one coalesced dictionary prefetch)
/// amortizes to nothing. The caller may override it.
const DUMP_BATCH: usize = 10_000;

/// One [`Graph::dump_batch`] answer: the batch's `(s, p, o)` term tokens, the
/// cursor to resume from, and whether the graph is exhausted. The cursor is
/// opaque — see `Rete::query_batch` — and Python only ever hands it back.
type DumpBatch = (Vec<(String, String, String)>, u64, bool);

/// `SERVICE <endpoint> { … }` transport: SPARQL Protocol over blocking HTTP,
/// the native twin of the CLI's `HttpServiceClient`. Native-only — a SERVICE
/// block on the Pyodide build reports the engine's no-client error.
#[cfg(not(target_os = "emscripten"))]
struct HttpServiceClient;

#[cfg(not(target_os = "emscripten"))]
impl ServiceClient for HttpServiceClient {
    fn query(&self, endpoint: &str, query: &str) -> Result<Vec<Binding>, String> {
        let agent = ureq::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build();
        let resp = agent
            .post(endpoint)
            .set("Accept", "application/sparql-results+json")
            // Public endpoints (Wikidata in particular) require an identifying
            // User-Agent and may throttle or reject the library default.
            .set(
                "User-Agent",
                "rete-graph (python; SPARQL SERVICE federation)",
            )
            .send_form(&[("query", query)])
            .map_err(|e| e.to_string())?;
        let mut body = String::new();
        resp.into_reader()
            .take(MAX_SERVICE_RESPONSE)
            .read_to_string(&mut body)
            .map_err(|e| format!("reading results: {e}"))?;
        parse_sparql_json_results(&body)
    }
}

/// The graph's `SERVICE` client: a registry of open graphs by IRI, falling
/// back (natively) to SPARQL endpoints over HTTP. The registry is shared with
/// the `Graph`, which fills it after the file is open.
struct SharedServices(Arc<FileServices>);

impl ServiceClient for SharedServices {
    fn query(&self, endpoint: &str, query: &str) -> Result<Vec<Binding>, String> {
        self.0.query(endpoint, query)
    }

    fn open_rete(&self, iri: &str) -> Result<Option<Arc<Rete>>, String> {
        self.0.open_rete(iri)
    }
}

fn attach_services(rete: &mut Rete) -> Arc<FileServices> {
    #[cfg(not(target_os = "emscripten"))]
    let endpoint: Option<Box<dyn ServiceClient>> = Some(Box::new(HttpServiceClient));
    #[cfg(target_os = "emscripten")]
    let endpoint: Option<Box<dyn ServiceClient>> = None;
    let services = Arc::new(FileServices::new(endpoint));
    rete.set_service_client(Box::new(SharedServices(services.clone())));
    services
}

/// Block size for the read-through cache over remote/lazy readers, auto-tuned
/// from the file size (same policy as the playground).
fn auto_block(len: u64) -> u64 {
    const MB: u64 = 1 << 20;
    let mult: u64 = if len > 100 * MB {
        8 // 512 KiB
    } else if len > 10 * MB {
        4 // 256 KiB
    } else {
        2 // 128 KiB
    };
    mult * DEFAULT_BLOCK
}

pyo3::create_exception!(
    rete_graph,
    BusyError,
    PyRuntimeError,
    "Another process held the local write lock for the whole 5 s wait; retry."
);

pyo3::create_exception!(
    rete_graph,
    QueryBudgetError,
    PyValueError,
    "A query, edge call or federation ran past one of its limits (limits=). \
     Nothing is returned in part. A ValueError, as the edge calls always raised, \
     but a class of its own: catch it before ValueError to tell a spent budget \
     from a query that does not parse. Has .budget (the limits key), .limit and \
     .reached (seconds for timeout)."
);

/// A spent budget as [`QueryBudgetError`], carrying which limit, its value and
/// the amount reached.
pub(crate) fn budget_err(b: rete_core::BudgetExceeded) -> PyErr {
    use rete_core::Budget;
    let (key, scale) = match b.budget {
        Budget::IntermediateRows => ("max_rows_held", 1.0),
        Budget::FetchedBytes => ("max_fetch_bytes", 1.0),
        Budget::ElapsedMs => ("timeout", 0.001),
        Budget::ResultRows => ("max_result_rows", 1.0),
    };
    let err = QueryBudgetError::new_err(b.to_string());
    Python::attach(|py| {
        let value = err.value(py);
        let number = |n: u64| -> Py<PyAny> {
            if scale == 1.0 {
                n.into_pyobject(py).map(|o| o.into_any().unbind()).unwrap()
            } else {
                (n as f64 * scale)
                    .into_pyobject(py)
                    .map(|o| o.into_any().unbind())
                    .unwrap()
            }
        };
        // Attributes are a convenience: a failure to set one never hides the error.
        let _ = value.setattr("budget", key);
        let _ = value.setattr("limit", number(b.limit));
        let _ = value.setattr("reached", number(b.reached));
    });
    err
}

pyo3::create_exception!(
    rete_graph,
    EditLimitError,
    PyRuntimeError,
    "The local sidecar holds more edited quads than RETE_LOCAL_MAX_EDITS allows;      compile them with LocalGraph.export() and edit that file."
);

fn hex16(bytes: &[u8; 16]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn runtime_err<E: std::fmt::Display>(e: E) -> PyErr {
    PyRuntimeError::new_err(e.to_string())
}

/// Give a graph its seal keys (64 hex characters each), matched by key id to
/// the slots of the file. They belong to this graph alone.
fn attach_keys(rete: &Rete, keys: Option<Vec<String>>) -> PyResult<()> {
    let keys = keys
        .unwrap_or_default()
        .iter()
        .map(|k| parse_seal_key(k))
        .collect::<PyResult<Vec<_>>>()?;
    if keys.is_empty() {
        return Ok(());
    }
    rete.set_seal_keys(&keys).map_err(runtime_err)
}

/// The age identities of an open, from the strings Python passes:
/// `AGE-SECRET-KEY-1...` lines (the text of an identity file works too) and a
/// passphrase. They are used for this open alone.
fn age_identities(
    identity: Option<Vec<String>>,
    passphrase: Option<String>,
) -> PyResult<Option<rete_core::age::Identities>> {
    let mut ids = rete_core::age::Identities::new();
    for text in identity.unwrap_or_default() {
        ids.add_identity_file(&text)
            .map_err(PyValueError::new_err)?;
    }
    if let Some(p) = passphrase.filter(|p| !p.is_empty()) {
        ids.add_passphrase(p);
    }
    Ok((!ids.is_empty()).then_some(ids))
}

/// Open a reader lazily: header + dictionary/index directories now, tile
/// payloads faulted in per query — the same path the playground's remote mode
/// uses, so a selective query over a multi-GB file fetches only KBs.
///
/// An age-encrypted file is decrypted BELOW the block cache (a block is then a
/// span of plaintext chunks), and what `counting` sees is the ciphertext the
/// network or disk returned.
fn open_lazy(
    reader: AnyReader,
    keys: Option<Vec<String>>,
    ids: Option<rete_core::age::Identities>,
) -> PyResult<Graph> {
    use rete_core::age;
    let head = reader
        .read_at(0, reader.len().min(age::MAGIC.len() as u64))
        .map_err(runtime_err)?;
    let kind = age::detect(&head);
    if kind == age::Detect::Armored {
        return Err(runtime_err(age::AgeError::Armored));
    }
    let counting = Arc::new(CountingReader::new(reader));
    #[allow(unused_mut)]
    let (mut rete, file_len) = if kind == age::Detect::Age {
        let plain = age::AgeReader::open(counting.clone(), &ids.unwrap_or_default())
            .map_err(runtime_err)?;
        let file_len = plain.len();
        let cached = Arc::new(BlockCacheReader::new(plain, auto_block(file_len)));
        (
            Rete::open_ranged_lazy(cached).map_err(runtime_err)?,
            file_len,
        )
    } else {
        let file_len = counting.len();
        let cached = Arc::new(BlockCacheReader::new(
            counting.clone(),
            auto_block(file_len),
        ));
        (
            Rete::open_ranged_lazy(cached).map_err(runtime_err)?,
            file_len,
        )
    };
    attach_keys(&rete, keys)?;
    let services = attach_services(&mut rete);
    Ok(Graph {
        rete: Arc::new(rete),
        services,
        reader: Some(counting),
        file_len,
    })
}

/// A `.rete` opened once and kept resident, so repeated queries reuse the
/// decoded dictionary chunks, faulted index tiles, and the block cache.
#[pyclass(module = "rete_graph")]
struct Graph {
    rete: Arc<Rete>,
    /// What `SERVICE <iri>` can reach: open graphs registered under an IRI
    /// (see `register_service`), and, natively, SPARQL endpoints over HTTP.
    services: Arc<FileServices>,
    /// Counts PHYSICAL range fetches for lazy opens (`None` for in-memory).
    reader: Option<Arc<CountingReader<AnyReader>>>,
    file_len: u64,
}

impl Graph {
    /// Turn a partial lazy fetch into a hard error: results computed over
    /// silently-incomplete data must never reach the caller.
    fn incomplete_guard(&self) -> PyResult<()> {
        // A sealed item that did not open is an error that names it.
        if let Some(e) = self.rete.dictionary().blobs().and_then(|b| b.take_error()) {
            return Err(PyRuntimeError::new_err(e));
        }
        if self.rete.index_incomplete() {
            return Err(PyRuntimeError::new_err(
                "a range fetch failed mid-query; refusing to return incomplete results — retry",
            ));
        }
        Ok(())
    }

    /// The incompleteness verdict is PER CALL on this resident handle: reset
    /// the sticky failure flags before evaluating, so one transient network
    /// failure fails only the call it happened in — failed tiles/chunks are
    /// never cached, so the next call simply retries them. (Same shape as the
    /// browser engine's RemoteGraph entry points.)
    fn fresh_verdict(&self) {
        self.rete.reset_load_failures();
    }
}

#[pymethods]
impl Graph {
    /// Answer `SERVICE <iri> { … }` in this graph's queries with `graph`, an
    /// open graph. The IRI is only a name. Replaces an earlier registration;
    /// the registration lasts as long as this graph.
    fn register_service(&self, py: Python<'_>, iri: &str, graph: Py<Graph>) {
        self.services.register(iri, graph.borrow(py).rete.clone());
    }

    /// Validate the graph against SHACL Core shapes written in Turtle.
    /// Lazy-aware: over the default graph only the shapes' targets are
    /// fetched (the index is consulted in place); a named `graph` view
    /// materializes that graph first. `format` is "json" (default) or "ttl".
    #[pyo3(signature = (shapes_turtle, *, graph=None, format="json"))]
    fn shacl(
        &self,
        py: Python<'_>,
        shapes_turtle: &str,
        graph: Option<&str>,
        format: &str,
    ) -> PyResult<String> {
        self.fresh_verdict();
        let out = py
            .detach(|| -> Result<String, String> {
                let shapes = ShaclShapes::parse_turtle(shapes_turtle).map_err(|e| e.to_string())?;
                let report = match graph {
                    None => validate_shacl(&ReteGraph::new(&self.rete), &shapes),
                    Some(g) => validate_shacl(&DataGraph::from_rete(&self.rete, Some(g)), &shapes),
                };
                Ok(match format {
                    "ttl" => report.to_turtle(),
                    _ => report.to_json(),
                })
            })
            .map_err(PyRuntimeError::new_err)?;
        self.incomplete_guard()?;
        Ok(out)
    }

    /// Run a SPARQL query (SELECT / ASK / CONSTRUCT / DESCRIBE). Returns the
    /// JSON envelope `{"kind": "select", "vars": [...], "rows": [...]}` etc.;
    /// the Python wrapper parses it into values. `reason=True` turns on OWL 2
    /// QL entailment by query rewriting; `union_default_graph=True` lets a
    /// pattern outside `GRAPH` match every graph (see `QueryOpts`).
    /// `quoted_triple_syntax` is how `<< s p o >>` in a query without a `VERSION`
    /// is read: `"rdf12"` (the default: a SPARQL 1.2 reifier) or `"rdf-star"`.
    ///
    /// `services={iri: graph}` registers open graphs for this and later
    /// queries: `SERVICE <iri> { … }` is then answered by that graph, joined
    /// on terms (the two files' dictionaries differ), with no server. See
    /// `register_service`.
    ///
    /// `max_rows_held`, `max_fetch_bytes`, `timeout` (seconds) and
    /// `max_result_rows` bound the query as the edge calls' `limits` do; one
    /// run past stops it with `QueryBudgetError` and returns nothing in part.
    #[pyo3(signature = (query, *, reason=false, union_default_graph=false, services=None, quoted_triple_syntax="", max_rows_held=None, max_fetch_bytes=None, timeout=None, max_result_rows=None))]
    #[allow(clippy::too_many_arguments)]
    fn query(
        &self,
        py: Python<'_>,
        query: &str,
        reason: bool,
        union_default_graph: bool,
        services: Option<std::collections::HashMap<String, Py<Graph>>>,
        quoted_triple_syntax: &str,
        max_rows_held: Option<u64>,
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
        max_result_rows: Option<u64>,
    ) -> PyResult<String> {
        let surface = quoted_triple_surface(quoted_triple_syntax)?;
        for (iri, g) in services.into_iter().flatten() {
            self.services.register(&iri, g.borrow(py).rete.clone());
        }
        self.fresh_verdict();
        // Evaluation stays on this thread (detach only releases the GIL),
        // which is what the engine's thread-local diagnostics need.
        let (out, warnings) = py
            .detach(|| {
                let opts = QueryOpts {
                    reason,
                    union_default_graph,
                    quoted_triple_syntax: surface,
                    limits: edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
                };
                eval_query_with_warnings(&self.rete, query, opts)
            })
            .map_err(|e| match e {
                rete_core::SparqlError::Budget(b) => budget_err(b),
                e => PyValueError::new_err(e.to_string()),
            })?;
        self.incomplete_guard()?;
        let mut extra = format!(r#","schemaVersion":{JSON_SCHEMA_VERSION}"#);
        // FILTER type errors (CONTAINS on an IRI, …): an optional member, only
        // when there is something to report.
        if !warnings.is_empty() {
            extra.push_str(r#","warnings":"#);
            extra.push_str(&warnings_json(&warnings));
        }
        Ok(results_envelope_json(&out, &extra))
    }

    /// Translate a GQL read query (`MATCH … RETURN …`) to SPARQL, resolving
    /// its bare names against this file. The Python wrapper's `gql()` runs the
    /// result through `query()`.
    fn gql_to_sparql(&self, py: Python<'_>, query: &str) -> PyResult<String> {
        self.fresh_verdict();
        let out = py
            .detach(|| gql_to_sparql(&self.rete, query))
            .map_err(|e| PyValueError::new_err(e.to_string()))?;
        self.incomplete_guard()?;
        Ok(out)
    }

    /// One bounded slice of a lazy triple dump — the primitive the pure-Python
    /// `Graph.iter_quads()` / `Graph.to_nquads()` drive in a loop.
    ///
    /// `graph` is `None` for the default graph or a named-graph token
    /// (`<iri>`); `subject`/`predicate`/`object` optionally restrict the dump to
    /// a triple pattern; `cursor` is 0 on the first call and the value returned
    /// by the previous one afterwards. Returns `(triples, next_cursor, done)`
    /// where `triples` holds at least one row unless `done`, as canonical
    /// N-Triples term tokens.
    ///
    /// This is `Rete::query_batch` verbatim, and that is the point of the
    /// change that introduced the filters. It used to be a *second*
    /// implementation living here — a subject-id cursor that probed
    /// `match_pattern((Some(sid), None, None))` one id at a time — written
    /// because the engine's push-based `dump_each` cannot be paused across the
    /// FFI boundary. The engine grew its own resumable form (whole state = one
    /// opaque `u64`, no borrow held across calls, so it works on the
    /// thread-less Pyodide build for the same reason the old one did), and a
    /// filtered dump has to prune tiles by synopsis, which the probe loop had
    /// no way to do. Keeping one traversal is what makes the Python client's
    /// dump prune exactly like the CLI's and the browser's.
    ///
    /// A filter is not a row test applied after the fact: it routes the scan to
    /// one permutation and drops the tiles whose synopsis rejects it *before*
    /// fetching them. On a remote file that is the difference between a
    /// predicate slice costing the slice and costing the graph.
    #[pyo3(signature = (graph=None, cursor=0, max_quads=DUMP_BATCH, subject=None, predicate=None, object=None))]
    #[allow(clippy::too_many_arguments)]
    fn dump_batch(
        &self,
        py: Python<'_>,
        graph: Option<&str>,
        cursor: u64,
        max_quads: usize,
        subject: Option<&str>,
        predicate: Option<&str>,
        object: Option<&str>,
    ) -> PyResult<DumpBatch> {
        self.fresh_verdict();
        let out = py.detach(|| {
            self.rete
                .query_batch(graph, subject, predicate, object, cursor, max_quads.max(1))
        });
        // A batch computed over a half-fetched index/dictionary would silently
        // drop quads from the dump; refuse it like every other entry point.
        self.incomplete_guard()?;
        Ok(out)
    }

    /// Header summary as JSON:
    /// `{"quads": N, "terms": N, "pyramidLevels": N, "namedGraphs": N,
    /// "contentHash": "…", "viewId": "…"}`. On a local snapshot with edits
    /// `quads` and `terms` count the edited view, `contentHash` is still the
    /// base file's and `viewId` names the view.
    fn info(&self) -> String {
        let h = self.rete.header();
        format!(
            r#"{{"schemaVersion":{JSON_SCHEMA_VERSION},"quads":{},"terms":{},"pyramidLevels":{},"namedGraphs":{},"contentHash":"{}","viewId":"{}"}}"#,
            h.quad_count,
            h.term_count,
            h.pyramid_levels,
            self.rete.graph_names().len(),
            hex16(&h.content_hash),
            hex16(&self.rete.view_id()),
        )
    }

    /// The named-graph IRIs of a dataset.
    fn graph_names(&self, py: Python<'_>) -> Vec<String> {
        py.detach(|| {
            self.rete
                .graph_names()
                .into_iter()
                .map(str::to_owned)
                .collect()
        })
    }

    /// Label prefix search over the pyramid's label index:
    /// `[(label, subject), ...]`.
    #[pyo3(signature = (prefix, limit=20))]
    fn prefix_search(&self, py: Python<'_>, prefix: &str, limit: usize) -> Vec<(String, String)> {
        py.detach(|| self.rete.prefix_search(prefix, limit))
    }

    /// Full-text word / CONTAINS search over the file's TEXT_INDEX section
    /// (built with `rete build --text-index`); returns matching subjects.
    #[pyo3(signature = (words, contains_prefix=None, limit=100))]
    fn text_search(
        &self,
        py: Python<'_>,
        words: Vec<String>,
        contains_prefix: Option<String>,
        limit: usize,
    ) -> Vec<String> {
        py.detach(|| {
            let refs: Vec<&str> = words.iter().map(String::as_str).collect();
            self.rete
                .text_search(&refs, contains_prefix.as_deref(), limit)
        })
    }

    /// The ontology profile as JSON:
    /// `{"classes": [[iri, count], ...], "relations": [[sClass, pred, oClass, count], ...]}`.
    fn schema(&self, py: Python<'_>) -> PyResult<String> {
        let (classes, relations) = py.detach(|| schema_profile(&self.rete));
        serde_json::to_string(&serde_json::json!({
            "schemaVersion": JSON_SCHEMA_VERSION,
            "classes": classes,
            "relations": relations,
        }))
        .map_err(runtime_err)
    }

    /// `{"fileLength": N, "bytes": N, "requests": N}` — CUMULATIVE physical
    /// range fetches since open. In-memory graphs report zero fetches.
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

    /// The hash of the file's bytes (blake3-16, hex). A local snapshot with
    /// edits still answers with its base file's: the edits are not bytes of
    /// any file. Key a cache on [`view_id`](Self::view_id).
    fn content_hash(&self) -> String {
        hex16(&self.rete.header().content_hash)
    }

    /// What identifies the graph this handle shows (32 hex digits): the
    /// content hash for a file, and for a local snapshot with edits a hash of
    /// the base's content hash and the committed edits. See `Rete::view_id`.
    fn view_id(&self) -> String {
        hex16(&self.rete.view_id())
    }

    /// The embedded Dataset Card JSON, or `None` when the file carries none.
    /// Works on eager (bytes) and lazy (path/URL/reader) opens — the lazy path
    /// fetches only the metadata section's byte range.
    fn card(&self, py: Python<'_>) -> PyResult<Option<String>> {
        if let Some(reader) = &self.reader {
            let bytes = py
                .detach(|| rete_core::read_metadata_ranged(reader.as_ref()))
                .map_err(runtime_err)?;
            return Ok(bytes.map(|b| String::from_utf8_lossy(&b).into_owned()));
        }
        Ok(self
            .rete
            .metadata()
            .map(|b| String::from_utf8_lossy(b).into_owned()))
    }

    /// The card's `signals.quoted_triples` as JSON —
    /// `{"present": bool, "export_surfaces": [...], "export_default": "..."}` —
    /// read off the header's `FLAG_HAS_QUOTED_TRIPLES`, exactly as `rete card`
    /// measures it. Never stored in the file, so it answers for files built
    /// before the signal existed.
    fn quoted_triples_signal(&self) -> String {
        let signal = rete_core::card::QuotedTriplesSignal::probe(self.rete.header());
        serde_json::to_string(&signal).expect("the signal serializes")
    }

    #[getter]
    fn quads(&self) -> u64 {
        self.rete.header().quad_count
    }

    #[getter]
    fn terms(&self) -> u64 {
        self.rete.header().term_count
    }

    // --- the graph as integers -----------------------------------------
    //
    // Arrays cross as little-endian `u32` bytes (see `edges.rs`); the pure-Python
    // layer turns them into numpy arrays or memoryviews.

    /// How many nodes the file numbers: the file's node ids are
    /// `0..node_count`.
    #[getter]
    fn node_count(&self) -> u32 {
        self.rete.dictionary().node_count()
    }

    /// The edges as integer columns: `(src, dst, pred, nodes, node_count,
    /// missing_predicates, sorted_by_source)`, the arrays as `u32` bytes. See
    /// `rete_core::edges`. `graph` is a list of named graphs, `union_default_graph`
    /// the default graph merged with all of them; neither: the default graph.
    #[pyo3(signature = (*, predicates=Vec::new(), graph=None, union_default_graph=false,
                        with_predicate=false, dense=true, max_rows_held=None,
                        max_fetch_bytes=None, timeout=None, max_result_rows=None))]
    #[allow(clippy::too_many_arguments)]
    fn edges_raw<'py>(
        &self,
        py: Python<'py>,
        predicates: Vec<String>,
        graph: Option<Vec<String>>,
        union_default_graph: bool,
        with_predicate: bool,
        dense: bool,
        max_rows_held: Option<u64>,
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
        max_result_rows: Option<u64>,
    ) -> PyResult<edges::EdgesOut<'py>> {
        let spec = edges::spec(
            predicates,
            edges::scope(graph, union_default_graph)?,
            with_predicate,
            edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
        );
        self.fresh_verdict();
        let e = py
            .detach(|| rete_core::edges::edges(&self.rete, &spec, edges::ids_space(dense)))
            .map_err(edges::err)?;
        self.incomplete_guard()?;
        Ok(edges::edges_out(py, e, with_predicate))
    }

    /// A chunked read of the same edges (an `EdgeStream`): for a graph that
    /// should not be held whole. Dense numbering reads the index twice.
    #[pyo3(signature = (*, predicates=Vec::new(), graph=None, union_default_graph=false,
                        with_predicate=false, dense=true, max_rows_held=None,
                        max_fetch_bytes=None, timeout=None, max_result_rows=None))]
    #[allow(clippy::too_many_arguments)]
    fn edge_stream(
        &self,
        py: Python<'_>,
        predicates: Vec<String>,
        graph: Option<Vec<String>>,
        union_default_graph: bool,
        with_predicate: bool,
        dense: bool,
        max_rows_held: Option<u64>,
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
        max_result_rows: Option<u64>,
    ) -> PyResult<edges::EdgeStream> {
        let spec = edges::spec(
            predicates,
            edges::scope(graph, union_default_graph)?,
            with_predicate,
            edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
        );
        self.fresh_verdict();
        let s = edges::EdgeStream::new(py, self.rete.clone(), spec, dense)?;
        self.incomplete_guard()?;
        Ok(s)
    }

    /// The graph as a CSR (a `CsrHandle`): row offsets and the other end of
    /// each edge, built from `CSR_DATA` or the index without a comparison sort.
    #[pyo3(signature = (*, predicates=Vec::new(), graph=None, union_default_graph=false,
                        dense=true, direction="out", simple=false, index_width=32,
                        max_rows_held=None, max_fetch_bytes=None, timeout=None,
                        max_result_rows=None))]
    #[allow(clippy::too_many_arguments)]
    fn csr_raw(
        &self,
        py: Python<'_>,
        predicates: Vec<String>,
        graph: Option<Vec<String>>,
        union_default_graph: bool,
        dense: bool,
        direction: &str,
        simple: bool,
        index_width: u8,
        max_rows_held: Option<u64>,
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
        max_result_rows: Option<u64>,
    ) -> PyResult<edges::CsrHandle> {
        if index_width != 32 && index_width != 64 {
            return Err(PyValueError::new_err(format!(
                "index_width must be 32 or 64, not {index_width}"
            )));
        }
        let spec = edges::spec(
            predicates,
            edges::scope(graph, union_default_graph)?,
            false,
            edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
        );
        let opts = edges::csr_opts(dense, direction, simple)?;
        self.fresh_verdict();
        let csr = py
            .detach(|| {
                if index_width == 64 {
                    rete_core::edges::csr_u64(&self.rete, &spec, opts).map(edges::CsrInner::U64)
                } else {
                    rete_core::edges::csr(&self.rete, &spec, opts).map(edges::CsrInner::U32)
                }
            })
            .map_err(edges::err)?;
        self.incomplete_guard()?;
        Ok(edges::CsrHandle { csr })
    }

    /// The columns of a SELECT as node ids: `(vars, columns, nodes,
    /// node_count, query_rows, nulls)`. See `rete_core::edges::query_edges`.
    #[pyo3(signature = (query, *, vars=Vec::new(), nulls="error", dense=true, reason=false,
                        union_default_graph=false, max_rows_held=None, max_fetch_bytes=None,
                        timeout=None, max_result_rows=None))]
    #[allow(clippy::too_many_arguments)]
    fn query_edges_raw<'py>(
        &self,
        py: Python<'py>,
        query: &str,
        vars: Vec<String>,
        nulls: &str,
        dense: bool,
        reason: bool,
        union_default_graph: bool,
        max_rows_held: Option<u64>,
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
        max_result_rows: Option<u64>,
    ) -> PyResult<edges::QueryOut<'py>> {
        let opts = QueryOpts {
            reason,
            union_default_graph,
            limits: edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
            ..QueryOpts::default()
        };
        let out = edges::query(py, &self.rete, query, vars, nulls, dense, opts)?;
        self.incomplete_guard()?;
        Ok(out)
    }

    /// The terms of these node ids (file ids, `u32` bytes), `None` for an id
    /// the file does not have. Only the dictionary chunks the ids are in are
    /// read.
    #[pyo3(signature = (ids, *, max_fetch_bytes=None, timeout=None))]
    fn node_terms(
        &self,
        py: Python<'_>,
        ids: &[u8],
        max_fetch_bytes: Option<u64>,
        timeout: Option<f64>,
    ) -> PyResult<Vec<Option<String>>> {
        let ids = edges::ids_of(ids)?;
        let limits = edges::limits(None, max_fetch_bytes, timeout, None);
        self.fresh_verdict();
        let out = py
            .detach(|| rete_core::edges::node_terms(&self.rete, &ids, limits))
            .map_err(edges::err)?;
        self.incomplete_guard()?;
        Ok(out)
    }

    /// The terms of these predicate ids (1-based, `u32` bytes).
    fn predicate_terms(&self, py: Python<'_>, ids: &[u8]) -> PyResult<Vec<Option<String>>> {
        let ids = edges::ids_of(ids)?;
        self.fresh_verdict();
        let out = py.detach(|| rete_core::edges::predicate_terms(&self.rete, &ids));
        self.incomplete_guard()?;
        Ok(out)
    }

    fn __repr__(&self) -> String {
        let h = self.rete.header();
        format!(
            "<rete Graph: {} quads, {} terms, {} bytes>",
            h.quad_count, h.term_count, self.file_len
        )
    }
}

/// Open a local `.rete` file lazily (positional reads; no whole-file load).
#[pyfunction]
#[pyo3(signature = (path, keys=None, identity=None, passphrase=None))]
fn open_path(
    py: Python<'_>,
    path: String,
    keys: Option<Vec<String>>,
    identity: Option<Vec<String>>,
    passphrase: Option<String>,
) -> PyResult<Graph> {
    let ids = age_identities(identity, passphrase)?;
    py.detach(|| {
        let reader = LocalRangeReader::open(&path).map_err(runtime_err)?;
        open_lazy(AnyReader::Local(reader), keys, ids)
    })
}

/// Open a remote `.rete` over HTTP range requests, lazily. `headers` ride on
/// every request (auth tokens, custom User-Agent). The reader is rete-core's,
/// tuned by the CLI's `RETE_HTTP_*` variables. Native-only: the Pyodide
/// build's `open()` routes URLs through the sync-XHR Python reader instead.
#[cfg(not(target_os = "emscripten"))]
#[pyfunction]
#[pyo3(signature = (url, headers=None, keys=None, identity=None, passphrase=None))]
fn open_url(
    py: Python<'_>,
    url: String,
    headers: Option<std::collections::HashMap<String, String>>,
    keys: Option<Vec<String>>,
    identity: Option<Vec<String>>,
    passphrase: Option<String>,
) -> PyResult<Graph> {
    let ids = age_identities(identity, passphrase)?;
    let headers: Vec<(String, String)> =
        headers.map(|h| h.into_iter().collect()).unwrap_or_default();
    py.detach(|| {
        let policy = rete_core::http::FetchPolicy::from_env();
        let reader =
            HttpRangeReader::open_with_headers(&url, headers, policy).map_err(runtime_err)?;
        open_lazy(AnyReader::Http(reader), keys, ids)
    })
}

/// Open a `.rete` image held in memory (eager: sections decode now).
#[pyfunction]
#[pyo3(signature = (data, keys=None, identity=None, passphrase=None))]
fn open_bytes(
    py: Python<'_>,
    data: Vec<u8>,
    keys: Option<Vec<String>>,
    identity: Option<Vec<String>>,
    passphrase: Option<String>,
) -> PyResult<Graph> {
    let ids = age_identities(identity, passphrase)?;
    py.detach(|| {
        // An age image is decrypted into memory, with these identities alone.
        #[allow(unused_mut)]
        let mut rete =
            rete_core::age::with_identities(ids, || Rete::open(&data)).map_err(runtime_err)?;
        attach_keys(&rete, keys)?;
        let services = attach_services(&mut rete);
        Ok(Graph {
            rete: Arc::new(rete),
            services,
            reader: None,
            file_len: data.len() as u64,
        })
    })
}

/// Open via a Python reader object: `read_at(offset, length) -> bytes` plus a
/// length (`len()` method or `__len__`). Backed by fsspec, this reaches any
/// authenticated store (S3, GCS, Azure) with zero code here.
#[pyfunction]
#[pyo3(signature = (obj, keys=None, identity=None, passphrase=None))]
fn open_reader(
    py: Python<'_>,
    obj: Py<PyAny>,
    keys: Option<Vec<String>>,
    identity: Option<Vec<String>>,
    passphrase: Option<String>,
) -> PyResult<Graph> {
    let ids = age_identities(identity, passphrase)?;
    let reader = PyRangeReader::new(py, obj)?;
    py.detach(|| open_lazy(AnyReader::Py(reader), keys, ids))
}

/// The `quoted_triple_syntax` argument: `"rdf12"` (or `""`, the default) or
/// `"rdf-star"` — the vocabulary of `rete build --quoted-triple-syntax`. Anything
/// else is refused by name rather than read as the default.
fn quoted_triple_surface(syntax: &str) -> PyResult<rete_core::ingest::QuotedTripleSurface> {
    if syntax.is_empty() {
        return Ok(rete_core::ingest::QuotedTripleSurface::default());
    }
    rete_core::ingest::QuotedTripleSurface::parse(syntax).ok_or_else(|| {
        PyValueError::new_err(format!(
            "unknown quoted_triple_syntax {syntax:?} (expected \"rdf12\" or \"rdf-star\")"
        ))
    })
}

/// RDF input as Python hands it over: text (`str`), or `bytes`. Jelly is a
/// binary format, so it can only come as bytes; the text formats take either.
enum Source {
    Text(String),
    Bytes(Vec<u8>),
}

impl Source {
    fn extract(obj: &Bound<'_, PyAny>) -> PyResult<Source> {
        if let Ok(text) = obj.extract::<String>() {
            return Ok(Source::Text(text));
        }
        if let Ok(data) = obj.extract::<Vec<u8>>() {
            return Ok(Source::Bytes(data));
        }
        Err(PyTypeError::new_err(
            "RDF input must be str (text) or bytes (e.g. a .jelly file)",
        ))
    }

    fn data(&self) -> &[u8] {
        match self {
            Source::Text(t) => t.as_bytes(),
            Source::Bytes(b) => b,
        }
    }

    /// The build record's name for this input.
    fn kind(&self) -> &'static str {
        match self {
            Source::Text(_) => "string",
            Source::Bytes(_) => "bytes",
        }
    }
}

/// Parse one source in the given quoted-triple surface. The surface reaches
/// only Turtle and TriG; N-Triples, N-Quads, RDF/XML and Jelly ignore it.
fn parse_source(
    src: &Source,
    format: &str,
    syntax: &str,
) -> PyResult<Vec<rete_core::ingest::RawQuad>> {
    let surface = quoted_triple_surface(syntax)?;
    let bad = |e: rete_core::ingest::IngestError| PyValueError::new_err(e.to_string());
    match (src, format) {
        (Source::Bytes(data), "jelly") => rete_core::ingest::parse_jelly_bytes(data).map_err(bad),
        (Source::Text(_), "jelly") => Err(PyValueError::new_err(
            "jelly is a binary format: pass the file's bytes, not text",
        )),
        (Source::Bytes(data), _) => {
            let text = std::str::from_utf8(data).map_err(|e| {
                PyValueError::new_err(format!("input is not valid UTF-8 text: {e}"))
            })?;
            rete_core::ingest::parse_statements_audited_surface(text, format, None, surface)
                .map_err(bad)
        }
        (Source::Text(text), _) => {
            rete_core::ingest::parse_statements_audited_surface(text, format, None, surface)
                .map_err(bad)
        }
    }
}

/// The warning to show for RDF text read under the default RDF 1.2 surface that
/// uses `<< s p o >>` and carries no `VERSION` directive — or `None`. The Python
/// layer calls it only when `quoted_triple_syntax` was not given.
#[pyfunction]
fn reifier_notice(source: &Bound<'_, PyAny>) -> PyResult<Option<&'static str>> {
    let text = match Source::extract(source)? {
        Source::Text(t) => t,
        Source::Bytes(b) => String::from_utf8_lossy(&b).into_owned(),
    };
    Ok(rete_core::ingest::reifier_notice(&text).then_some(rete_core::ingest::RDF12_REIFIER_NOTICE))
}

/// A quoted-triple token rewritten into the RDF 1.2 triple-term surface
/// `<<( s p o )>>` (nested object terms too), the token unchanged when it is
/// not a quoted triple, or `None` when RDF 1.2 has no spelling for it (a
/// quoted triple in the subject slot of another). The same rewrite
/// `rete export --quoted-triple-syntax rdf12` applies.
#[pyfunction]
fn rdf12_triple_term(token: &str) -> Option<String> {
    rete_core::terms::rdf12_triple_term(token).map(|t| t.into_owned())
}

/// The file every build returns: the in-RAM `0x05` image laid out as `0x06`
/// (the one step the CLI, the browser and every binding share,
/// [`rete_core::build_record::finish_in_ram`]), with the build record beside
/// the card: engine, options, the inputs (a label, length and BLAKE3 each),
/// counts, `front_end: "python"` and the `run` block (see [`run_block`]).
///
/// `sources` is `(name, format, data)` per input: the name is a file name
/// (never a path) when the caller gave one, as in the CLI's record.
#[allow(clippy::too_many_arguments)]
fn finish_build(
    bytes: Vec<u8>,
    stats: &rete_core::ingest::BuildStats,
    command: &str,
    sources: &[(&str, &str, &[u8])],
    no_pyramid: Option<bool>,
    text_index: bool,
    pyramid_algo: Option<&str>,
    read: u64,
    run: Option<serde_json::Value>,
    blobs: Option<usize>,
    seal: Option<&rete_core::seal::SealKey>,
) -> PyResult<Vec<u8>> {
    use rete_core::build_record as br;
    let record = br::to_json(
        &br::Record {
            front_end: br::front_end::PYTHON.into(),
            front_end_version: env!("CARGO_PKG_VERSION").into(),
            built_at: br::timestamp(),
            options: br::Options {
                command: command.into(),
                format: match sources {
                    [(_, f, _)] => Some((*f).to_string()),
                    _ => None,
                },
                no_pyramid: no_pyramid.unwrap_or(false),
                text_index,
                pyramid_algo: pyramid_algo.map(str::to_string),
                blobs: blobs.map(|n| n as u64),
                seal: seal
                    .map(|k| {
                        vec![rete_core::seal::Slot {
                            slot: 0,
                            kid: k.kid_hex(),
                        }]
                    })
                    .unwrap_or_default(),
                ..Default::default()
            },
            inputs: sources
                .iter()
                .map(|(name, format, data)| match seal {
                    Some(k) => br::Input::from_bytes_sealed(name, format, data, k),
                    None => br::Input::from_bytes(name, format, data),
                })
                .collect(),
            // What the parser handed over: the record's duplicates dropped are
            // this less the unique count.
            statements_read: Some(read),
        },
        Some(stats),
    );
    // The core's record has no `run` block (it has no clock on every target),
    // so it is added here, in the CLI's shape.
    let record = match run {
        Some(run) => match serde_json::from_slice::<serde_json::Value>(&record) {
            Ok(serde_json::Value::Object(mut o)) => {
                o.insert("run".into(), run);
                serde_json::to_vec(&o).unwrap_or(record)
            }
            _ => record,
        },
        None => record,
    };
    br::finish_in_ram(bytes, Some(&record)).map_err(|e| PyValueError::new_err(e.to_string()))
}

/// Peak resident set size of this process (`VmHWM`); `None` off Linux.
fn peak_rss_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmHWM:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

/// The memory limit of this process's cgroup (v2 `memory.max`, else v1
/// `memory.limit_in_bytes`); `None` when unlimited or not on Linux.
fn memory_limit_bytes() -> Option<u64> {
    let v2 = std::fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|c| {
            c.lines()
                .find_map(|l| l.strip_prefix("0::").map(str::to_string))
        })
        .map(|rel| format!("/sys/fs/cgroup{}/memory.max", rel.trim_end_matches('/')));
    for path in v2.into_iter().chain([
        "/sys/fs/cgroup/memory.max".to_string(),
        "/sys/fs/cgroup/memory/memory.limit_in_bytes".to_string(),
    ]) {
        if let Ok(text) = std::fs::read_to_string(&path) {
            let t = text.trim();
            if t == "max" {
                return None;
            }
            if let Ok(n) = t.parse::<u64>() {
                // cgroup v1 reports "unlimited" as a page-rounded i64::MAX.
                return (n < (1u64 << 60)).then_some(n);
            }
        }
    }
    None
}

/// The record's `run` block, in the CLI's shape: wall time, per-phase time
/// (the phases the in-RAM build laps), the process's peak RSS, its cgroup
/// memory limit and the CPUs it can use. Left out under
/// `RETE_BUILD_RECORD=reproducible`, as in the CLI: it differs between two
/// builds of the same data.
///
/// The peak RSS is the whole Python process's, not only the build's.
fn run_block(
    started: std::time::Instant,
    collector: &rete_core::build_trace::Collector,
) -> Option<serde_json::Value> {
    if rete_core::build_record::reproducible() {
        return None;
    }
    let phases: Vec<serde_json::Value> = collector
        .snapshot()
        .phases
        .into_iter()
        .map(|(p, d)| serde_json::json!({"phase": p.as_str(), "ms": d.as_millis() as u64}))
        .collect();
    Some(serde_json::json!({
        "wall_ms": started.elapsed().as_millis() as u64,
        "phases": phases,
        "peak_rss_bytes": peak_rss_bytes(),
        "memory_limit_bytes": memory_limit_bytes(),
        "cpus": std::thread::available_parallelism().ok().map(|n| n.get() as u64),
    }))
}

/// Build a complete `.rete` file image from RDF text (or bytes). `format` is
/// `"nt"`, `"nq"` (named graphs become a dataset), `"ttl"`, `"trig"`,
/// `"rdfxml"` or `"jelly"` (binary, so `text` must then be `bytes`);
/// `quoted_triple_syntax` is how Turtle/TriG `<< … >>` is read (`""`: RDF 1.2);
/// `blobs` is `rete build --blobs[=MIN]` (see [`blobs_arg`]).
#[pyfunction]
#[pyo3(signature = (text, format="nt", quoted_triple_syntax="", blobs=None, seal_key=None))]
fn build(
    py: Python<'_>,
    text: &Bound<'_, PyAny>,
    format: &str,
    quoted_triple_syntax: &str,
    blobs: Option<&Bound<'_, PyAny>>,
    seal_key: Option<String>,
) -> PyResult<Py<PyBytes>> {
    let text = Source::extract(text)?;
    let blobs = blobs_arg(blobs)?;
    let seal = seal_key_arg(seal_key)?;
    let bytes = py.detach(|| -> PyResult<Vec<u8>> {
        let collector = rete_core::build_trace::Collector::start();
        let started = std::time::Instant::now();
        let quads = parse_source(&text, format, quoted_triple_syntax)?;
        if quads.is_empty() {
            return Err(PyValueError::new_err(
                "no statements parsed (empty input or only comments)",
            ));
        }
        rete_core::build_trace::lap(rete_core::build_trace::Phase::Parse);
        let read = quads.len() as u64;
        let opts = rete_core::ingest::AssembleOptions {
            blobs,
            seal: seal.as_ref(),
            ..rete_core::ingest::AssembleOptions::bindings()
        };
        let (bytes, stats) =
            rete_core::ingest::assemble_dataset_checked(quads, &opts, |_, _| Vec::new())
                .map_err(|e| PyValueError::new_err(e.to_string()))?;
        finish_build(
            bytes,
            &stats,
            "build",
            &[(text.kind(), format, text.data())],
            Some(false),
            false,
            Some("louvain"),
            read,
            run_block(started, &collector),
            blobs,
            seal.as_ref(),
        )
    })?;
    Ok(PyBytes::new(py, &bytes).unbind())
}

/// The `seal_key` argument of the builders: 64 hex characters, or nothing.
fn seal_key_arg(k: Option<String>) -> PyResult<Option<rete_core::seal::SealKey>> {
    k.map(|h| parse_seal_key(&h)).transpose()
}

fn parse_seal_key(h: &str) -> PyResult<rete_core::seal::SealKey> {
    rete_core::seal::SealKey::from_file_bytes(h.as_bytes())
        .map_err(|_| PyValueError::new_err("a seal key is 64 hex characters"))
}

/// The `blobs` argument of [`build`] and [`build_dataset`]:
/// `rete build --blobs[=MIN]`. `None` or `False` writes no blob section;
/// `True` stores every `xsd:base64Binary` object of at least
/// [`rete_core::blob::DEFAULT_MIN`] decoded bytes (16 KiB) once, raw, in the
/// blob section; an `int` sets that threshold in bytes (at least 1).
fn blobs_arg(v: Option<&Bound<'_, PyAny>>) -> PyResult<Option<usize>> {
    let Some(v) = v.filter(|v| !v.is_none()) else {
        return Ok(None);
    };
    if v.is_instance_of::<PyBool>() {
        return Ok(v.extract::<bool>()?.then_some(rete_core::blob::DEFAULT_MIN));
    }
    match v.extract::<i64>() {
        Ok(n) if n >= 1 => usize::try_from(n)
            .map(Some)
            .map_err(|_| PyValueError::new_err(format!("blobs={n} is too large"))),
        Ok(n) => Err(PyValueError::new_err(format!(
            "blobs={n}: the threshold is a number of bytes, at least 1"
        ))),
        Err(_) => Err(PyTypeError::new_err(
            "blobs must be True, False or a number of bytes",
        )),
    }
}

/// The build record (JSON text) of a `.rete` image, or `None` when it carries
/// none: how the file came to be — engine, front end, options, inputs.
#[pyfunction]
fn read_build_record(data: Vec<u8>) -> PyResult<Option<String>> {
    let record = rete_core::read_build_info(&data).map_err(runtime_err)?;
    Ok(record.map(|b| String::from_utf8_lossy(&b).trim_end().to_string()))
}

/// Whether the image's content hash (and, in `0x06`, every section digest)
/// matches its bytes.
#[pyfunction]
fn verify_image(py: Python<'_>, data: Vec<u8>) -> PyResult<bool> {
    py.detach(|| rete_core::verify(&data)).map_err(runtime_err)
}

/// Serialize the Dataset Card for the metadata section: the caller's curated
/// fields plus the count fields the CLI card schema REQUIRES (they have no
/// serde defaults over there), so `rete card` / `rete info` can always read a
/// Python-built card. Count semantics mirror the CLI: `quad_count` = all
/// statements, `triple_count` = default-graph triples.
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
/// `rete build --card-file` validates it — the input the derivation takes.
///
/// Two things happen here that the pass-through path never did: the top level
/// is held **reserved** (a stray key is a named error, not a silent write), and
/// `keywords`/`theme`/`extra`/`description` go through the shared write-time
/// gates. So a Python-derived card is one the CLI would also have accepted.
///
/// `queries` is split off first: it is not a rete-defined *curated* field (the
/// CLI derives that list), but `Builder.example()` writes one, and dropping a
/// caller's hand-written examples on the floor because they asked for
/// derivation would be a nasty surprise. They are returned separately and
/// appended to the derived library.
fn curated_for_derivation(
    value: serde_json::Value,
) -> PyResult<(
    rete_core::card::CardInput,
    Vec<rete_core::card::ExampleQuery>,
)> {
    let mut obj = match value {
        serde_json::Value::Object(o) => o,
        _ => return Err(PyValueError::new_err("card must be a JSON object")),
    };
    let examples: Vec<rete_core::card::ExampleQuery> = match obj.remove("queries") {
        None => Vec::new(),
        Some(q) => serde_json::from_value(q).map_err(|e| {
            PyValueError::new_err(format!(
                "card `queries` is not a list of example queries: {e}"
            ))
        })?,
    };
    let doc = serde_json::Value::Object(obj);
    // Validate through the document validator first: its wording is the one
    // the CLI and the browser builder both show (a free-text theme is pointed
    // at `keywords`; a stray key is pointed at the `extra` bag).
    rete_core::card::validate_curated_card(&doc).map_err(PyValueError::new_err)?;
    let curated = rete_core::card::CardInput::from_json_str(&doc.to_string())
        .map_err(PyValueError::new_err)?;
    Ok((curated, examples))
}

/// Full-option build behind `rete_graph.Builder`: multiple parsed sources
/// (`(text_or_bytes, format, quoted_triple_syntax, name)` each; `name` is the
/// input's file name for the build record, or `None` for a label), an optional Dataset Card, pyramid on/off + algorithm, opt-in text index,
/// a forced type predicate, and opt-in card derivation. Returns
/// `(file_bytes, stats_json)`.
///
/// `derive_card` is **off by default and must stay that way**: `rete-graph` is
/// published, and a caller who wrote `.card(title=…)` last release must get
/// the same bytes this release. Derivation also walks the graph twice more —
/// a cost nobody should pay without asking.
// One keyword argument per build option, which is the shape a `#[pyfunction]`
// with a `signature` has to take — the wrapper calls it with keywords, so an
// options struct here would only move the same list one level down.
#[allow(clippy::too_many_arguments)]
#[pyfunction]
#[pyo3(signature = (sources, card=None, pyramid=true, pyramid_algo="louvain", text_index=false, type_predicate=None, derive_card=false, blobs=None, seal_key=None))]
fn build_dataset(
    py: Python<'_>,
    sources: Vec<(Bound<'_, PyAny>, String, String, Option<String>)>,
    card: Option<String>,
    pyramid: bool,
    pyramid_algo: &str,
    text_index: bool,
    type_predicate: Option<String>,
    derive_card: bool,
    blobs: Option<&Bound<'_, PyAny>>,
    seal_key: Option<String>,
) -> PyResult<(Py<PyBytes>, String)> {
    let blobs = blobs_arg(blobs)?;
    let seal = seal_key_arg(seal_key)?;
    let algo = rete_core::PyramidAlgo::from_cli(pyramid_algo).ok_or_else(|| {
        PyValueError::new_err(format!(
            "unknown pyramid_algo {pyramid_algo:?} (expected \"louvain\" or \"types\")"
        ))
    })?;
    // Validate the card up front so a bad payload is a clean ValueError, not a
    // silently empty metadata section.
    let curated: Option<serde_json::Value> = match card {
        None => None,
        Some(json) => {
            let value: serde_json::Value = serde_json::from_str(&json)
                .map_err(|e| PyValueError::new_err(format!("card is not valid JSON: {e}")))?;
            if !value.is_object() {
                return Err(PyValueError::new_err("card must be a JSON object"));
            }
            Some(value)
        }
    };
    // The derived path types + validates the curated half before any parsing,
    // so a malformed card fails before the graph is read rather than after.
    let derived_input = if derive_card {
        Some(curated_for_derivation(
            curated.clone().unwrap_or_else(|| serde_json::json!({})),
        )?)
    } else {
        None
    };
    let sources = sources
        .iter()
        .map(|(src, format, syntax, name)| {
            Ok((
                Source::extract(src)?,
                format.clone(),
                syntax.clone(),
                name.clone(),
            ))
        })
        .collect::<PyResult<Vec<(Source, String, String, Option<String>)>>>()?;
    let (bytes, stats) = py.detach(|| -> PyResult<_> {
        let collector = rete_core::build_trace::Collector::start();
        let started = std::time::Instant::now();
        let mut quads = Vec::new();
        for (src, format, syntax, _) in &sources {
            quads.extend(parse_source(src, format, syntax)?);
        }
        if quads.is_empty() {
            return Err(PyValueError::new_err(
                "no statements parsed (empty input or only comments)",
            ));
        }
        rete_core::build_trace::lap(rete_core::build_trace::Phase::Parse);
        let refs: Vec<(&str, &str, &[u8])> = sources
            .iter()
            .map(|(src, f, _, name)| {
                (
                    name.as_deref().unwrap_or(src.kind()),
                    f.as_str(),
                    src.data(),
                )
            })
            .collect();
        let read = quads.len() as u64;
        let scope = text_index.then(rete_core::text_index::TextIndexScope::default);
        let opts = rete_core::ingest::AssembleOptions {
            with_pyramid: pyramid,
            with_text_index: text_index,
            text_index_scope: scope.as_ref(),
            type_override: type_predicate.as_deref(),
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
                    // Two-stage, exactly as the CLI does it: derive while the
                    // quads are resident, stamp the DEDUPLICATED counts once
                    // the indexes exist.
                    rete_core::ingest::DeferredMetadata::new(move |counts| {
                        card.with_final_counts(counts).to_json_bytes()
                    })
                })
                .map_err(|e| PyValueError::new_err(e.to_string()))?;
            let bytes = finish_build(
                bytes,
                &stats,
                "build_dataset",
                &refs,
                Some(!pyramid),
                text_index,
                pyramid.then_some(pyramid_algo),
                read,
                run_block(started, &collector),
                blobs,
                seal.as_ref(),
            )?;
            return Ok((bytes, stats));
        }
        let (bytes, stats) =
            rete_core::ingest::assemble_dataset_checked(quads, &opts, move |stats, _quads| {
                card_bytes(curated, stats)
            })
            .map_err(|e| PyValueError::new_err(e.to_string()))?;
        let bytes = finish_build(
            bytes,
            &stats,
            "build_dataset",
            &refs,
            Some(!pyramid),
            text_index,
            pyramid.then_some(pyramid_algo),
            read,
            run_block(started, &collector),
            blobs,
            seal.as_ref(),
        )?;
        Ok((bytes, stats))
    })?;
    let stats_json = format!(
        r#"{{"statements":{},"defaultTriples":{},"namedGraphs":{},"terms":{},"pyramidLevels":{}}}"#,
        stats.statements,
        stats.default_triples,
        stats.named_graphs,
        stats.terms,
        stats.pyramid_levels
    );
    Ok((PyBytes::new(py, &bytes).unbind(), stats_json))
}

/// Run one SPARQL query over several open graphs and merge the results (union
/// federation; see `rete_core::federate`). Returns the usual JSON envelope plus
/// a `federation` member: the per-source account. `names` label the graphs in
/// that account and in errors. A query whose ORDER BY, LIMIT or aggregates cannot
/// be merged across sources is refused (a `ValueError`).
#[pyfunction]
#[pyo3(signature = (graphs, names, query, *, route=true, disjoint=false, union_default_graph=false, quoted_triple_syntax="", max_rows_held=None, max_fetch_bytes=None, timeout=None, max_result_rows=None))]
#[allow(clippy::too_many_arguments)]
fn federate(
    py: Python<'_>,
    graphs: Vec<PyRef<'_, Graph>>,
    names: Vec<String>,
    query: &str,
    route: bool,
    disjoint: bool,
    union_default_graph: bool,
    quoted_triple_syntax: &str,
    max_rows_held: Option<u64>,
    max_fetch_bytes: Option<u64>,
    timeout: Option<f64>,
    max_result_rows: Option<u64>,
) -> PyResult<String> {
    let surface = quoted_triple_surface(quoted_triple_syntax)?;
    if graphs.len() != names.len() {
        return Err(PyValueError::new_err("graphs and names differ in length"));
    }
    for g in &graphs {
        g.fresh_verdict();
    }
    // Plain `&Rete`s cross `detach`; the `PyRef` guards themselves do not.
    let retes: Vec<&Rete> = graphs.iter().map(|g| &*g.rete).collect();
    let got = py
        .detach(|| {
            let sources: Vec<ReteSource> = names
                .iter()
                .zip(&retes)
                .map(|(n, r)| ReteSource::new(n, r))
                .collect();
            let opts = FederateOptions {
                route,
                disjoint,
                query: QueryOpts {
                    union_default_graph,
                    quoted_triple_syntax: surface,
                    // The limits bound the federation as a whole.
                    limits: edges::limits(max_rows_held, max_fetch_bytes, timeout, max_result_rows),
                    ..QueryOpts::default()
                },
            };
            rete_core::federate(&sources, query, opts, |_| {})
        })
        // A query that cannot be federated is the caller's to fix; a source
        // that failed is an I/O or format problem, as everywhere in this client.
        .map_err(|e| match e {
            rete_core::FederateError::Query(_) => PyValueError::new_err(e.to_string()),
            rete_core::FederateError::Source { .. } => PyRuntimeError::new_err(e.to_string()),
            rete_core::FederateError::Budget(b) => budget_err(b),
        })?;
    for g in &graphs {
        g.incomplete_guard()?;
    }
    let sources: Vec<_> = got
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
    let federation = serde_json::json!({"sources": sources});
    let extra = format!(r#","schemaVersion":{JSON_SCHEMA_VERSION},"federation":{federation}"#);
    Ok(results_envelope_json(&got.output, &extra))
}

// `gil_used = true` keeps the module's declared GIL contract what it was before
// PyO3 0.28 flipped the default to "free-threading safe". The abi3 wheels do not
// load on a free-threaded interpreter anyway; declaring support there is its own
// decision, not a side effect of a dependency bump.
#[pymodule(gil_used = true)]
fn _rete(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<Graph>()?;
    m.add_class::<edges::CsrHandle>()?;
    m.add_class::<edges::EdgeStream>()?;
    m.add("BusyError", m.py().get_type::<BusyError>())?;
    m.add("EditLimitError", m.py().get_type::<EditLimitError>())?;
    m.add("QueryBudgetError", m.py().get_type::<QueryBudgetError>())?;
    #[cfg(not(target_os = "emscripten"))]
    m.add_class::<local::LocalGraph>()?;
    m.add_function(wrap_pyfunction!(open_path, m)?)?;
    #[cfg(not(target_os = "emscripten"))]
    m.add_function(wrap_pyfunction!(open_url, m)?)?;
    m.add_function(wrap_pyfunction!(open_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(open_reader, m)?)?;
    m.add_function(wrap_pyfunction!(federate, m)?)?;
    m.add_function(wrap_pyfunction!(build, m)?)?;
    m.add_function(wrap_pyfunction!(build_dataset, m)?)?;
    m.add_function(wrap_pyfunction!(read_build_record, m)?)?;
    m.add_function(wrap_pyfunction!(verify_image, m)?)?;
    m.add_function(wrap_pyfunction!(rdf12_triple_term, m)?)?;
    m.add_function(wrap_pyfunction!(reifier_notice, m)?)?;
    // Single source of truth for the dump batch size, so the pure-Python
    // wrapper's default cannot drift from the binding's.
    m.add("DUMP_BATCH", DUMP_BATCH)?;
    m.add("__version__", env!("CARGO_PKG_VERSION"))?;
    // The binding's version tracks the binding; this reports the engine actually
    // compiled into the wheel, which is what "does my install support X?" means.
    m.add("__engine_version__", rete_core::VERSION)?;
    // The rete-core features compiled into this wheel: a native wheel has
    // `parallel` and `http`, a Pyodide one has neither.
    m.add("__engine_features__", engine_features())?;
    Ok(())
}

/// The rete-core features this module was built with: the ones a build
/// record names (`compression`, `parallel`, …), as rete-core reports them, and
/// `http` when the native range reader (`open_url`) is compiled in.
fn engine_features() -> Vec<&'static str> {
    let mut f = rete_core::build_trace::enabled_features();
    if cfg!(not(target_os = "emscripten")) {
        f.push("http");
    }
    f
}
