//! The `federate` command: UNION federation of one SPARQL query across several
//! `.rete` sources (local paths and/or http(s) URLs). The routing and the
//! term-level merge live in `rete_core::federate`; this file opens each source
//! and prints.

use rete_core::{
    FederateOptions, FederationSource, QueryLimits, QueryOpts, QueryOutput, SourceError,
    SummaryView,
};

use crate::commands::range_source::{open_local_budget, query_budget};
use crate::commands::render::print_query_output;
use crate::commands::url::open_url_lazy;
use crate::http::HttpRangeReader;

/// Is this source an `http(s)://` URL (vs. a local file path)?
fn is_url(source: &str) -> bool {
    source.starts_with("http://") || source.starts_with("https://")
}

/// Read a source's predicate IRI set cheaply from its summary — the triple index
/// is never read. Used for routing. A file with no pyramid (no summary) yields
/// `None`, in which case the caller must not prune it (we can't tell).
pub(crate) fn source_predicates(
    source: &str,
) -> anyhow::Result<Option<std::collections::BTreeSet<String>>> {
    let view = if is_url(source) {
        let reader = HttpRangeReader::open(source)?;
        SummaryView::open_ranged(&reader)?
    } else {
        // Positional reads of the summary's sections, not the whole file.
        let reader = crate::commands::range_source::LocalRangeReader::open(source)?;
        SummaryView::open_ranged(&reader)?
    };
    Ok(view.map(|v| {
        v.predicate_totals()
            .into_iter()
            .map(|(p, _)| p)
            .collect::<std::collections::BTreeSet<String>>()
    }))
}

/// One command-line source: a path or an `http(s)://` URL, opened only inside
/// [`FederationSource::eval`] and dropped when it returns, so one source is
/// resident at a time.
struct CliSource<'a> {
    source: &'a str,
    /// What the last evaluation fetched, `(bytes, range requests)`, for a URL.
    fetched: std::cell::Cell<Option<(u64, u64)>>,
    /// How long the last evaluation took, open included.
    elapsed: std::cell::Cell<std::time::Duration>,
}

impl FederationSource for CliSource<'_> {
    fn name(&self) -> &str {
        self.source
    }

    fn predicates(&self) -> Result<Option<std::collections::BTreeSet<String>>, String> {
        source_predicates(self.source).map_err(|e| e.to_string())
    }

    /// A URL opens **lazily**, through the same open as `sparql-url`
    /// ([`open_url_lazy`]): the dictionary chunks and index tiles the query
    /// touches are faulted in, under the default memory budget. (The eager
    /// `Rete::open_ranged` reads the whole dictionary and index directory up
    /// front with no cache bound: over three 55-63 GB files a 4 GiB container was
    /// killed after 403 s with no output.) A local path opens like `rete sparql`
    /// does. Each source gets the HTTP `ServiceClient`, so a federated query may
    /// itself carry `SERVICE` blocks.
    ///
    /// `opts.limits` is what is left of the federation's budget. The bytes the open
    /// fetches count against the shared fetch budget (checked once the source is
    /// done); the evaluation itself is limited to what remained before the open.
    fn eval(&self, query: &str, opts: QueryOpts) -> Result<QueryOutput, SourceError> {
        let start = std::time::Instant::now();
        let budget = query_budget(None);
        let (mut rete, counted) = if is_url(self.source) {
            let (rete, reader) = open_url_lazy(self.source, budget).map_err(|e| e.to_string())?;
            (rete, Some(reader))
        } else {
            (
                open_local_budget(self.source, budget).map_err(|e| e.to_string())?,
                None,
            )
        };
        rete.set_service_client(Box::new(super::service_http::HttpServiceClient));
        let out = rete_core::eval_query_with(&rete, query, opts)?;
        // A lazy fetch that failed is reported out of band: a partial answer from
        // one source must fail the federation, not quietly contribute fewer rows.
        if rete.index_incomplete() {
            return Err(
                "a range request failed while reading the file; results would be incomplete, retry"
                    .into(),
            );
        }
        self.fetched
            .set(counted.map(|r| (r.bytes_read(), r.requests())));
        self.elapsed.set(start.elapsed());
        Ok(out)
    }
}

/// `rete federate`: run one SPARQL query across several `.rete` sources (local
/// paths and/or http(s) URLs) and merge the term-level results.
///
/// - **Routing** (`route`): skip any source whose predicate set is disjoint from
///   the query's concrete predicates (read from each summary; index untouched).
/// - **Merge**: SELECT → union, a bag: a source's own repeated rows are kept, and
///   the same row from several sources counts once under `DISTINCT`, as a plain
///   bag union under `disjoint`, else as its largest count over the sources (see
///   [`RowMerge`]), in stable order; ASK → logical OR; CONSTRUCT → union (a set)
///   of triples.
/// - **Solution modifiers** (more than one source queried): ORDER BY, OFFSET and
///   LIMIT apply to the merged rows (LIMIT+OFFSET also goes to each source as an
///   upper bound); `COUNT`/`SUM` (with `disjoint`), `MIN` and `MAX` merge across
///   sources, grouped by the GROUP BY variables; anything else that cannot merge
///   is refused. See [`FederationPlan`].
///
/// `limits` bound the federation as a whole (one deadline, one fetch budget, the
/// merged row counts); a budget run past fails it with the same named error and
/// exit code as `rete sparql`.
///
/// This is UNION federation (no cross-file joins). Per-source diagnostics go to
/// stderr.
#[allow(clippy::too_many_arguments)]
pub(crate) fn federate(
    sources: &[String],
    query: &str,
    json: bool,
    route: bool,
    disjoint: bool,
    union_default_graph: bool,
    limits: QueryLimits,
    surface: rete_core::ingest::QuotedTripleSurface,
) -> anyhow::Result<()> {
    let cli_sources: Vec<CliSource> = sources
        .iter()
        .map(|source| CliSource {
            source,
            fetched: std::cell::Cell::new(None),
            elapsed: std::cell::Cell::new(std::time::Duration::ZERO),
        })
        .collect();
    let opts = FederateOptions {
        route,
        disjoint,
        query: QueryOpts {
            union_default_graph,
            limits,
            quoted_triple_syntax: surface,
            ..QueryOpts::default()
        },
    };
    let mut next = 0;
    let got = rete_core::federate(&cli_sources, query, opts, |report| {
        if let Some(e) = &report.routing_error {
            eprintln!("warning: {}: routing skipped ({e})", report.name);
        }
        if !report.pruned {
            let elapsed = cli_sources[next].elapsed.get();
            match cli_sources[next].fetched.get() {
                Some((bytes, requests)) => eprintln!(
                    "  {}: {} row(s) in {elapsed:.1?} (fetched {bytes} bytes in {requests} range request(s))",
                    report.name, report.contributed
                ),
                None => eprintln!(
                    "  {}: {} row(s) in {elapsed:.1?}",
                    report.name, report.contributed
                ),
            }
        }
        next += 1;
    })
    .map_err(|e| anyhow::anyhow!("{e}"))?;

    print_query_output(&got.output, json);

    let skipped: Vec<&str> = got
        .sources
        .iter()
        .filter(|r| r.pruned)
        .map(|r| r.name.as_str())
        .collect();
    eprintln!(
        "federated {} source(s): {} queried, {} pruned (routing {}); {} merged result(s)",
        sources.len(),
        sources.len() - skipped.len(),
        skipped.len(),
        if route { "on" } else { "off" },
        match &got.output {
            QueryOutput::Select(_, rows) => rows.len(),
            QueryOutput::Ask(_) => 1,
            QueryOutput::Construct(ts) => ts.len(),
            _ => 0,
        }
    );
    if !skipped.is_empty() {
        eprintln!("  pruned (predicate-disjoint): {}", skipped.join(", "));
    }
    Ok(())
}
