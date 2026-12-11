//! Federated queries over open graph handles: one SPARQL query run over several
//! [`Graph`](crate::Graph)s and [`RemoteGraph`](crate::RemoteGraph)s and merged
//! by `rete_core::federate`. The core has no I/O and no clock; the handles here
//! bring the readers (the bytes in memory, or a lazy range reader), and the clock
//! for a time limit comes from `limits::install_clock`.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

use rete_core::{
    eval_query_with_warnings, FederateError, FederateOptions, FederationSource, QueryOpts,
    QueryOutput, QueryWarning, Rete, SourceError,
};
use wasm_bindgen::prelude::*;

use crate::{incomplete_guard, js_error, limits, write_with_warnings, Graph, RemoteGraph};

/// One source: a resident engine handle, and the diagnostics its evaluation
/// raised, kept for the merged envelope.
struct WasmSource {
    name: String,
    rete: Rc<Rete>,
    remote: bool,
    warnings: RefCell<Vec<QueryWarning>>,
}

impl FederationSource for WasmSource {
    fn name(&self) -> &str {
        &self.name
    }

    /// From the pyramid summary (faulted in on a lazy handle); `None` for a
    /// file without one, which is then never pruned.
    fn predicates(&self) -> Result<Option<BTreeSet<String>>, String> {
        let dict = self.rete.dictionary();
        Ok(self.rete.pyramid().map(|p| {
            p.summary
                .iter()
                .filter_map(|e| dict.predicate_term(e.predicate))
                .collect()
        }))
    }

    fn eval(&self, query: &str, opts: QueryOpts) -> Result<QueryOutput, SourceError> {
        let (out, warnings) = eval_query_with_warnings(&self.rete, query, opts)?;
        self.warnings.borrow_mut().extend(warnings);
        Ok(out)
    }
}

/// A set of open graphs to run one query over. Add each handle (the set keeps
/// its own reference, so the handle stays usable), then call
/// [`FederationSet::run`].
#[wasm_bindgen]
pub struct FederationSet {
    sources: Vec<WasmSource>,
}

#[wasm_bindgen]
impl FederationSet {
    #[wasm_bindgen(constructor)]
    pub fn new() -> FederationSet {
        FederationSet {
            sources: Vec::new(),
        }
    }

    /// Add a graph held in memory; `name` labels it in the report and in errors.
    pub fn add_graph(&mut self, graph: &Graph, name: &str) {
        self.push(&graph.rete, name, false);
    }

    /// Add a lazily range-read graph (worker or Node only, like the handle).
    pub fn add_remote(&mut self, graph: &RemoteGraph, name: &str) {
        self.push(&graph.rete, name, true);
    }

    /// How many sources are in the set.
    pub fn len(&self) -> usize {
        self.sources.len()
    }

    pub fn is_empty(&self) -> bool {
        self.sources.is_empty()
    }

    /// Run `query` over every source and merge (see `rete_core::federate`). The
    /// answer is the usual JSON envelope plus a `federation` member
    /// (`{"sources":[{name,pruned,contributed,routingError}]}`) and, when a
    /// FILTER absorbed type errors in any source, `warnings`. `limits` is the
    /// optional JSON of `Graph::query_opts`, bounding the federation as a whole;
    /// a spent budget throws a `BudgetExceededError` with nothing in part.
    /// `quoted_triple_syntax` is `""` (RDF 1.2), `"rdf12"` or `"rdf-star"`.
    pub fn run(
        &self,
        query: &str,
        route: bool,
        disjoint: bool,
        union_default: bool,
        quoted_triple_syntax: &str,
        limits: Option<String>,
    ) -> Result<String, JsValue> {
        let surface = if quoted_triple_syntax.is_empty() {
            rete_core::ingest::QuotedTripleSurface::default()
        } else {
            rete_core::ingest::QuotedTripleSurface::parse(quoted_triple_syntax).ok_or_else(|| {
                js_error(format!(
                    "unknown quotedTripleSyntax {quoted_triple_syntax:?} (expected \"rdf12\" or \"rdf-star\")"
                ))
            })?
        };
        let limits = limits::parse(limits.as_deref())?;
        for s in &self.sources {
            s.rete.reset_load_failures();
            s.warnings.borrow_mut().clear();
        }
        let opts = FederateOptions {
            route,
            disjoint,
            query: QueryOpts {
                union_default_graph: union_default,
                quoted_triple_syntax: surface,
                limits,
                ..QueryOpts::default()
            },
        };
        let got = rete_core::federate(&self.sources, query, opts, |_| {}).map_err(|e| match e {
            FederateError::Budget(b) => limits::budget_error(&b),
            other => js_error(other.to_string()),
        })?;
        // A range fetch that failed mid-query must not pass for a short answer.
        for s in self.sources.iter().filter(|s| s.remote) {
            incomplete_guard(&s.rete, "federated query")?;
        }
        let report: Vec<_> = got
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
            r#","federation":{}"#,
            serde_json::json!({ "sources": report })
        );
        let warnings: Vec<QueryWarning> = self
            .sources
            .iter()
            .flat_map(|s| s.warnings.borrow().clone())
            .collect();
        write_with_warnings(&got.output, &warnings, "json", &extra)
    }
}

impl Default for FederationSet {
    fn default() -> Self {
        Self::new()
    }
}

impl FederationSet {
    fn push(&mut self, rete: &Rc<Rete>, name: &str, remote: bool) {
        self.sources.push(WasmSource {
            name: name.to_string(),
            rete: Rc::clone(rete),
            remote,
            warnings: RefCell::new(Vec::new()),
        });
    }
}
