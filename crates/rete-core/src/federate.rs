//! Union federation of one SPARQL query across several `.rete` sources.
//!
//! The query is evaluated on each source independently and the term-level rows
//! are merged: UNION for SELECT, logical OR for ASK, triple union (a set) for
//! CONSTRUCT. It is correct for sharded data where each file yields complete
//! answer rows; it does **not** join across files. With two or more sources,
//! ORDER BY, OFFSET, LIMIT and mergeable aggregates are applied over the merged
//! rows, and what cannot be merged is refused: see [`FederationPlan`].
//!
//! **SELECT is a bag.** A row a source returns twice is two rows, as a direct
//! query on that source gives. The same row from *different* sources follows
//! [`RowMerge`]: one row if the query says `DISTINCT`; a plain bag union if the
//! caller declares the sources [`disjoint`](FederateOptions::disjoint); otherwise
//! the largest multiplicity over the sources (overlapping copies of one graph
//! answer as the graph does). With one source queried, the answer is exactly the
//! direct query's.
//!
//! This module does no I/O and reads no clock unless a time limit is set, so
//! every binding (CLI, Python, Java, R, wasm) can use it. A binding supplies its
//! sources through [`FederationSource`]: how a source is opened (a path, a URL,
//! an already-open graph) and when it is dropped stays the binding's decision.
//! [`federate`] evaluates the sources one at a time, so an implementation that
//! opens inside [`FederationSource::eval`] holds one file at a time.

use std::collections::{BTreeSet, HashMap};

use crate::bgp::Binding;
use crate::file::Rete;
use crate::guard::{Budget, BudgetExceeded, QueryLimits};
use crate::sparql::{
    eval_query_with, query_predicates_and_form, FederationPlan, QueryOpts, QueryOutput, RowMerge,
    SparqlError,
};

/// Why a source could not answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceError {
    /// It failed: an I/O error, a bad file, a query error. Its text.
    Failed(String),
    /// It ran past a [`QueryLimits`] budget it was given.
    Budget(BudgetExceeded),
}

impl From<String> for SourceError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

impl From<&str> for SourceError {
    fn from(message: &str) -> Self {
        Self::Failed(message.to_string())
    }
}

impl From<SparqlError> for SourceError {
    fn from(e: SparqlError) -> Self {
        match e {
            SparqlError::Budget(b) => Self::Budget(b),
            other => Self::Failed(other.to_string()),
        }
    }
}

impl std::fmt::Display for SourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Failed(m) => write!(f, "{m}"),
            Self::Budget(b) => write!(f, "{b}"),
        }
    }
}

/// One source of a federated query.
pub trait FederationSource {
    /// A label for diagnostics (a path or URL).
    fn name(&self) -> &str;

    /// The predicate IRIs this source holds, read cheaply from its summary, or
    /// `None` when that cannot be told (no summary), in which case the source is
    /// never pruned. The default is `None`.
    fn predicates(&self) -> Result<Option<BTreeSet<String>>, String> {
        Ok(None)
    }

    /// Evaluate `query` against this source. `opts.limits` is what this source
    /// may use: the rest of the federation's budget, not a fresh one. A source
    /// that opens its file in here should open under that budget too (the bytes
    /// an open fetches are counted against the federation's, and checked after
    /// each source), and report a [`SparqlError::Budget`] as
    /// [`SourceError::Budget`] (`SourceError::from` does).
    fn eval(&self, query: &str, opts: QueryOpts) -> Result<QueryOutput, SourceError>;
}

/// An already-open [`Rete`] as a federation source.
pub struct ReteSource<'a> {
    name: &'a str,
    rete: &'a Rete,
}

impl<'a> ReteSource<'a> {
    /// Wrap an open graph; `name` labels it in reports and errors.
    pub fn new(name: &'a str, rete: &'a Rete) -> Self {
        Self { name, rete }
    }
}

impl FederationSource for ReteSource<'_> {
    fn name(&self) -> &str {
        self.name
    }

    /// From the pyramid summary. This faults the pyramid section in on a lazily
    /// opened file; a file without a pyramid yields `None`.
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
        Ok(eval_query_with(self.rete, query, opts)?)
    }
}

/// What happened to one source.
#[derive(Debug, Clone)]
pub struct SourceReport {
    /// The source's [`FederationSource::name`].
    pub name: String,
    /// Skipped because its predicate set is disjoint from the query's.
    pub pruned: bool,
    /// New rows (or triples; for ASK, 1 if it answered true) this source added
    /// to the merge. Zero for a pruned source.
    pub contributed: usize,
    /// Set when routing could not read the source's predicates; the source was
    /// then queried unpruned.
    pub routing_error: Option<String>,
}

/// A merged result and the per-source account of how it was produced.
#[derive(Debug, Clone)]
pub struct FederatedOutput {
    /// The merged result.
    pub output: QueryOutput,
    /// One entry per source, in source order.
    pub sources: Vec<SourceReport>,
}

/// How [`federate`] routes and merges.
#[derive(Debug, Clone, Copy)]
pub struct FederateOptions {
    /// Skip sources whose predicates are disjoint from the query's. On by default.
    pub route: bool,
    /// No triple is stored in two sources, so `COUNT` and `SUM` may be added
    /// across them, and a SELECT's rows are a plain bag union ([`RowMerge::Bag`]).
    /// Off by default; see [`FederationPlan`].
    pub disjoint: bool,
    /// Passed to the sources' evaluation. Its [`QueryLimits`] bound the
    /// federation **as a whole**, not each source:
    ///
    /// * `timeout` is one deadline from the start of [`federate`]; each source
    ///   gets what is left of it, and none starts once it has passed;
    /// * `max_fetch_bytes` is one budget: each source gets what the earlier ones
    ///   left, and the bytes a source's open fetches count too (checked after
    ///   it, since the open runs before its evaluation can be limited);
    /// * `max_rows_held` bounds each source's own working relations and the
    ///   merged rows held, counted as they are absorbed;
    /// * `max_result_rows` bounds the merged result, counted as rows are
    ///   absorbed when nothing later shrinks them, else on the finished result.
    ///
    /// A budget that is run past fails the federation with
    /// [`FederateError::Budget`]; nothing partial is returned. Limits are not
    /// available on `wasm32` (a federation with any set is refused there).
    pub query: QueryOpts,
}

impl Default for FederateOptions {
    fn default() -> Self {
        Self {
            route: true,
            disjoint: false,
            query: QueryOpts::default(),
        }
    }
}

/// A federated query failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FederateError {
    /// The query did not parse, or its solution modifiers cannot be merged
    /// across sources (see [`FederationPlan`]).
    Query(String),
    /// A source failed to evaluate it. No partial result is returned.
    Source {
        /// The failing source's name.
        name: String,
        /// Its error text.
        message: String,
    },
    /// The federation ran past one of the [`QueryLimits`] in
    /// [`FederateOptions::query`]: same error, same text, as a single query
    /// ([`SparqlError::Budget`]).
    Budget(BudgetExceeded),
}

impl std::fmt::Display for FederateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Query(m) => write!(f, "{m}"),
            Self::Source { name, message } => write!(f, "{name}: {message}"),
            Self::Budget(b) => write!(f, "{b}"),
        }
    }
}

impl std::error::Error for FederateError {}

/// One deadline for the whole federation.
struct Deadline {
    total: Option<std::time::Duration>,
    #[cfg(not(target_arch = "wasm32"))]
    start: std::time::Instant,
}

impl Deadline {
    fn new(total: Option<std::time::Duration>) -> Self {
        Self {
            total,
            #[cfg(not(target_arch = "wasm32"))]
            start: std::time::Instant::now(),
        }
    }

    /// What is left of the allowance (`None`: no allowance), or the budget
    /// error once it has passed.
    fn remaining(&self) -> Result<Option<std::time::Duration>, BudgetExceeded> {
        let Some(total) = self.total else {
            return Ok(None);
        };
        #[cfg(not(target_arch = "wasm32"))]
        {
            let elapsed = self.start.elapsed();
            if elapsed >= total {
                let limit = total.as_millis() as u64;
                return Err(BudgetExceeded {
                    budget: Budget::ElapsedMs,
                    limit,
                    reached: (elapsed.as_millis() as u64).max(limit + 1),
                });
            }
            Ok(Some(total - elapsed))
        }
        #[cfg(target_arch = "wasm32")]
        Ok(Some(total))
    }
}

/// Run `query` against every source and merge the results.
///
/// With `opts.route` on, a source is skipped when the query pins at least one
/// concrete predicate, the source reports a predicate set, and that set is
/// disjoint from the query's. With two or more sources left, the query's
/// ORDER BY, OFFSET, LIMIT and aggregates are applied over the merged rows (or
/// refused, naming why) as [`FederationPlan`] describes. `on_source` is called
/// for each source in order, after it is handled (pruned or evaluated), so a
/// caller can print progress or time it.
///
/// `opts.query.limits` bound the federation as a whole: see
/// [`FederateOptions::query`].
pub fn federate<S: FederationSource>(
    sources: &[S],
    query: &str,
    opts: FederateOptions,
    on_source: impl FnMut(&SourceReport),
) -> Result<FederatedOutput, FederateError> {
    let limits = opts.query.limits;
    #[cfg(target_arch = "wasm32")]
    if !limits.is_unlimited() {
        return Err(FederateError::Query(
            "query limits are not available on wasm32".into(),
        ));
    }
    // One armed state around the whole federation: bytes fetched while a
    // source opens its file count, whoever fetched them, and a budget tripped
    // between two evaluations stops the federation, not just a source. The
    // sources' own evaluations nest inside it with what is left.
    let overall = QueryLimits {
        max_fetch_bytes: limits.max_fetch_bytes,
        timeout: limits.timeout,
        ..QueryLimits::NONE
    };
    match crate::guard::with_limits(overall, || federate_within(sources, query, opts, on_source)) {
        Ok(r) => r,
        Err(b) => Err(FederateError::Budget(b)),
    }
}

fn federate_within<S: FederationSource>(
    sources: &[S],
    query: &str,
    opts: FederateOptions,
    mut on_source: impl FnMut(&SourceReport),
) -> Result<FederatedOutput, FederateError> {
    let limits = opts.query.limits;
    let deadline = Deadline::new(limits.timeout);
    let (query_preds, form) =
        query_predicates_and_form(query).map_err(|e| FederateError::Query(e.to_string()))?;

    // Route every source first (summaries only), so the plan knows how many
    // will answer. Evaluation below still holds one source at a time.
    let mut reports: Vec<SourceReport> = Vec::with_capacity(sources.len());
    for source in sources {
        let mut routing_error = None;
        let mut pruned = false;
        if opts.route && !query_preds.is_empty() {
            match source.predicates() {
                Ok(Some(preds)) => pruned = query_preds.is_disjoint(&preds),
                Ok(None) => {}
                Err(e) => routing_error = Some(e),
            }
        }
        reports.push(SourceReport {
            name: source.name().to_string(),
            pruned,
            contributed: 0,
            routing_error,
        });
    }

    let queried = reports.iter().filter(|r| !r.pruned).count();
    let plan = if queried > 1 {
        Some(
            FederationPlan::new(query, opts.disjoint)
                .map_err(|e| FederateError::Query(e.to_string()))?,
        )
    } else {
        None
    };
    let source_query = match &plan {
        Some(p) => p
            .source_query(query)
            .map_err(|e| FederateError::Query(e.to_string()))?,
        None => query.to_string(),
    };

    let mut merge = FederationMerge::default();
    // One source answers the whole query itself: its rows are the answer, as
    // they come. Otherwise the plan says how the sources' rows combine.
    merge.row_merge(
        plan.as_ref()
            .map_or(RowMerge::Bag, FederationPlan::row_merge),
    );
    merge.limit_held_rows(limits.max_rows_held);
    // A running count is the result's size only while nothing shrinks the rows
    // afterwards; else the finished result is checked below.
    let shrinks = plan.as_ref().is_some_and(FederationPlan::reduces_rows);
    if !shrinks {
        merge.limit_result_rows(limits.max_result_rows);
    }
    // A lone source can be held to the result limit while it evaluates.
    let source_result_limit = if plan.is_none() {
        limits.max_result_rows
    } else {
        None
    };

    for (source, report) in sources.iter().zip(reports.iter_mut()) {
        if !report.pruned {
            let source_limits = QueryLimits {
                max_rows_held: limits.max_rows_held,
                max_fetch_bytes: limits
                    .max_fetch_bytes
                    .map(|l| l.saturating_sub(crate::guard::fetched_total())),
                timeout: deadline.remaining().map_err(FederateError::Budget)?,
                max_result_rows: source_result_limit,
            };
            let out = source
                .eval(
                    &source_query,
                    QueryOpts {
                        limits: source_limits,
                        ..opts.query
                    },
                )
                .map_err(|e| match e {
                    SourceError::Failed(message) => FederateError::Source {
                        name: report.name.clone(),
                        message,
                    },
                    SourceError::Budget(b) => FederateError::Budget(b),
                })?;
            if let Some(limit) = limits.max_fetch_bytes {
                let reached = crate::guard::fetched_total();
                if reached > limit {
                    return Err(FederateError::Budget(BudgetExceeded {
                        budget: Budget::FetchedBytes,
                        limit,
                        reached,
                    }));
                }
            }
            report.contributed = merge.try_absorb(out).map_err(FederateError::Budget)?;
        }
        on_source(report);
    }
    // Every source pruned: no result told the merge its shape, and a false ASK
    // or an empty CONSTRUCT must not come back as an empty SELECT.
    merge.expect_form(form);
    let mut output = merge.into_output();
    if let (Some(plan), QueryOutput::Select(_, rows)) = (&plan, &mut output) {
        *rows = plan.finish(std::mem::take(rows));
    }
    if shrinks {
        if let (Some(limit), QueryOutput::Select(_, rows)) = (limits.max_result_rows, &output) {
            if rows.len() as u64 > limit {
                return Err(FederateError::Budget(BudgetExceeded {
                    budget: Budget::ResultRows,
                    limit,
                    reached: rows.len() as u64,
                }));
            }
        }
    }
    Ok(FederatedOutput {
        output,
        sources: reports,
    })
}

/// Term-level merge accumulator: combines SELECT rows as [`RowMerge`] says
/// (the default: the largest multiplicity over the sources), ORs ASK results and
/// unions CONSTRUCT triples (a set), all in stable insertion order. The output
/// kind is fixed by the first absorbed result.
///
/// [`federate`] is built on this. Use it directly when the caller evaluates the
/// sources itself, for example a browser that fetches each one asynchronously.
#[derive(Default)]
pub struct FederationMerge {
    kind: Option<OutKind>,
    select_vars: Vec<String>,
    select_rows: Vec<Binding>,
    rows: RowMerge,
    /// Per row key, how many copies the merge holds. Empty for [`RowMerge::Bag`].
    held: HashMap<String, usize>,
    /// Per row key, how many copies the source being absorbed has had so far
    /// ([`RowMerge::Max`] only).
    local: HashMap<String, usize>,
    ask_any: bool,
    construct: Vec<(String, String, String)>,
    construct_seen: BTreeSet<(String, String, String)>,
    held_limit: Option<u64>,
    result_limit: Option<u64>,
}

#[derive(Clone, Copy, PartialEq)]
enum OutKind {
    Select,
    Ask,
    Construct,
}

impl FederationMerge {
    /// How equal SELECT rows from different sources combine. Set it before the
    /// first [`absorb`](Self::absorb); the default is [`RowMerge::Max`].
    pub fn row_merge(&mut self, rows: RowMerge) {
        self.rows = rows;
    }

    /// Stop [`try_absorb`](Self::try_absorb) with a
    /// [`Budget::IntermediateRows`] error once the merge holds more than `max`
    /// rows (or triples). `None`: no limit.
    pub fn limit_held_rows(&mut self, max: Option<u64>) {
        self.held_limit = max;
    }

    /// Stop [`try_absorb`](Self::try_absorb) with a [`Budget::ResultRows`]
    /// error once the merge holds more than `max` rows (or triples). Right only
    /// when nothing later shrinks the rows (no aggregate, OFFSET or LIMIT over
    /// the merge); else check the finished result. `None`: no limit.
    pub fn limit_result_rows(&mut self, max: Option<u64>) {
        self.result_limit = max;
    }

    /// Name the query form (`"ask"`, `"construct"`, anything else is SELECT)
    /// for a merge that absorbed nothing, so an empty result keeps its shape.
    /// No effect once a source has answered.
    pub fn expect_form(&mut self, form: &str) {
        self.kind.get_or_insert(match form {
            "ask" => OutKind::Ask,
            "construct" | "describe" => OutKind::Construct,
            _ => OutKind::Select,
        });
    }

    /// Fold one source's result in; return how many *new* rows/triples it added
    /// (for ASK: 1 if it answered true, else 0). Ignores the limits: see
    /// [`try_absorb`](Self::try_absorb).
    pub fn absorb(&mut self, out: QueryOutput) -> usize {
        self.absorb_inner(out, false)
            .unwrap_or_else(|_| unreachable!("limits are not enforced"))
    }

    /// [`absorb`](Self::absorb) that enforces the limits as it goes: rows are
    /// counted one by one, so a result far past a limit is not accumulated
    /// first. The merge is unusable after an error.
    pub fn try_absorb(&mut self, out: QueryOutput) -> Result<usize, BudgetExceeded> {
        self.absorb_inner(out, true)
    }

    fn over(&self, n: usize) -> Result<(), BudgetExceeded> {
        let n = n as u64;
        for (limit, budget) in [
            (self.held_limit, Budget::IntermediateRows),
            (self.result_limit, Budget::ResultRows),
        ] {
            if let Some(limit) = limit.filter(|l| n > *l) {
                return Err(BudgetExceeded {
                    budget,
                    limit,
                    reached: n,
                });
            }
        }
        Ok(())
    }

    fn absorb_inner(&mut self, out: QueryOutput, enforce: bool) -> Result<usize, BudgetExceeded> {
        match out {
            QueryOutput::Select(vars, rows) => {
                self.kind.get_or_insert(OutKind::Select);
                if self.select_vars.is_empty() {
                    self.select_vars = vars;
                }
                let before = self.select_rows.len();
                self.local.clear();
                for row in rows {
                    let keep = match self.rows {
                        RowMerge::Bag => true,
                        RowMerge::Distinct => {
                            // Canonical key over the projected vars so identical
                            // rows dedup across sources regardless of map order.
                            let key = row_key(&self.select_vars, &row);
                            self.held.insert(key, 1).is_none()
                        }
                        RowMerge::Max => {
                            let key = row_key(&self.select_vars, &row);
                            // This source's n-th copy is new only if the merge
                            // holds fewer than n copies of the row.
                            let n = {
                                let c = self.local.entry(key.clone()).or_insert(0);
                                *c += 1;
                                *c
                            };
                            let held = self.held.entry(key).or_insert(0);
                            let new = n > *held;
                            *held = (*held).max(n);
                            new
                        }
                    };
                    if keep {
                        self.select_rows.push(row);
                        if enforce {
                            self.over(self.select_rows.len())?;
                        }
                    }
                }
                Ok(self.select_rows.len() - before)
            }
            QueryOutput::Ask(b) => {
                self.kind.get_or_insert(OutKind::Ask);
                self.ask_any |= b;
                Ok(usize::from(b))
            }
            QueryOutput::Construct(triples) => {
                self.kind.get_or_insert(OutKind::Construct);
                let before = self.construct.len();
                for t in triples {
                    if self.construct_seen.insert(t.clone()) {
                        self.construct.push(t);
                        if enforce {
                            self.over(self.construct.len())?;
                        }
                    }
                }
                Ok(self.construct.len() - before)
            }
        }
    }

    /// Finalize into one merged [`QueryOutput`]. With nothing absorbed, an empty
    /// SELECT.
    pub fn into_output(self) -> QueryOutput {
        match self.kind {
            Some(OutKind::Ask) => QueryOutput::Ask(self.ask_any),
            Some(OutKind::Construct) => QueryOutput::Construct(self.construct),
            Some(OutKind::Select) | None => QueryOutput::Select(self.select_vars, self.select_rows),
        }
    }
}

/// A canonical, order-independent string key for a SELECT solution row over the
/// given variable order, used to match identical rows across sources.
fn row_key(vars: &[String], row: &Binding) -> String {
    if vars.is_empty() {
        // SELECT * : key over all bindings in sorted (Binding is a BTreeMap) order.
        row.iter()
            .map(|(k, v)| format!("{k}\u{1}{v}"))
            .collect::<Vec<_>>()
            .join("\u{2}")
    } else {
        vars.iter()
            .map(|v| row.get(v).map(String::as_str).unwrap_or("").to_string())
            .collect::<Vec<_>>()
            .join("\u{2}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        build_pyramid_meta, write_dataset, DictionaryBuilder, GraphIndexBuilder,
        DEFAULT_TILE_BUDGET,
    };

    const CITES: &str = "<http://purl.org/spar/cito/cites>";
    fn route(route: bool) -> FederateOptions {
        FederateOptions {
            route,
            ..FederateOptions::default()
        }
    }

    const DATE: &str = "<http://purl.org/dc/terms/date>";

    fn build(triples: &[(&str, &str, &str)]) -> Rete {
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
        let bytes = write_dataset(&dict, &ib.build(), &[], false, &meta, levels);
        Rete::open(&bytes).unwrap()
    }

    /// A source that fails, to prove an error is not swallowed into fewer rows.
    struct Failing;
    impl FederationSource for Failing {
        fn name(&self) -> &str {
            "failing"
        }
        fn eval(&self, _: &str, _: QueryOpts) -> Result<QueryOutput, SourceError> {
            Err("range request failed".into())
        }
    }

    fn two_shards() -> (Rete, Rete) {
        let a = build(&[
            ("<http://a/1>", CITES, "<http://target>"),
            ("<http://shared>", CITES, "<http://target>"),
        ]);
        let b = build(&[
            ("<http://b/1>", CITES, "<http://target>"),
            ("<http://shared>", CITES, "<http://target>"),
        ]);
        (a, b)
    }

    #[test]
    fn select_unions_and_dedups_across_sources() {
        let (a, b) = two_shards();
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let q = format!("SELECT ?c WHERE {{ ?c {CITES} <http://target> }}");
        let got = federate(&srcs, &q, route(true), |_| {}).unwrap();
        let QueryOutput::Select(_, rows) = got.output else {
            panic!("expected SELECT")
        };
        let cs: BTreeSet<_> = rows.iter().map(|r| r["c"].clone()).collect();
        assert_eq!(cs.len(), 3, "rows: {rows:?}");
        // a adds 2, b adds only its own (the shared row is a duplicate).
        assert_eq!(got.sources[0].contributed, 2);
        assert_eq!(got.sources[1].contributed, 1);
    }

    #[test]
    fn routing_prunes_a_predicate_disjoint_source() {
        let a = build(&[("<http://a/1>", CITES, "<http://target>")]);
        let b = build(&[("<http://b/1>", DATE, "\"2021\"")]);
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let q = format!("SELECT ?c WHERE {{ ?c {CITES} <http://target> }}");

        let mut seen = Vec::new();
        let on = federate(&srcs, &q, route(true), |r| {
            seen.push((r.name.clone(), r.pruned))
        })
        .unwrap();
        assert_eq!(seen, [("a".into(), false), ("b".into(), true)]);
        assert!(on.sources[1].pruned);

        let off = federate(&srcs, &q, route(false), |_| {}).unwrap();
        assert!(off.sources.iter().all(|s| !s.pruned));
    }

    #[test]
    fn a_fully_pruned_query_keeps_its_shape() {
        let a = build(&[("<http://a/1>", DATE, "\"2021\"")]);
        let srcs = [ReteSource::new("a", &a)];
        let ask = format!("ASK {{ ?s {CITES} ?o }}");
        let got = federate(&srcs, &ask, route(true), |_| {}).unwrap();
        assert!(got.sources[0].pruned);
        assert!(matches!(got.output, QueryOutput::Ask(false)));
        let con = format!("CONSTRUCT {{ ?s {CITES} ?o }} WHERE {{ ?s {CITES} ?o }}");
        let got = federate(&srcs, &con, route(true), |_| {}).unwrap();
        assert!(matches!(got.output, QueryOutput::Construct(ref t) if t.is_empty()));
    }

    #[test]
    fn modifiers_apply_over_the_merged_rows() {
        let (a, b) = two_shards();
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let q = format!("SELECT ?c WHERE {{ ?c {CITES} <http://target> }} ORDER BY ?c LIMIT 2");
        let got = federate(&srcs, &q, route(true), |_| {}).unwrap();
        let QueryOutput::Select(_, rows) = got.output else {
            panic!("expected SELECT")
        };
        let cs: Vec<_> = rows.iter().map(|r| r["c"].as_str()).collect();
        assert_eq!(cs, ["<http://a/1>", "<http://b/1>"]);
    }

    #[test]
    fn an_aggregate_that_cannot_merge_is_refused() {
        let (a, b) = two_shards();
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let q = format!("SELECT (AVG(?x) AS ?m) WHERE {{ ?c {CITES} ?x }}");
        let err = federate(&srcs, &q, route(true), |_| {}).unwrap_err();
        assert!(matches!(err, FederateError::Query(_)), "{err:?}");
        // One source answers the whole query itself, so nothing is refused.
        assert!(federate(&srcs[..1], &q, route(true), |_| {}).is_ok());
    }

    #[test]
    fn a_variable_predicate_query_prunes_nothing() {
        let a = build(&[("<http://a/1>", CITES, "<http://target>")]);
        let b = build(&[("<http://b/1>", DATE, "\"2021\"")]);
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let got = federate(&srcs, "SELECT ?s WHERE { ?s ?p ?o }", route(true), |_| {}).unwrap();
        assert!(got.sources.iter().all(|s| !s.pruned));
    }

    #[test]
    fn ask_is_or_and_construct_unions() {
        let (a, b) = two_shards();
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];

        let ask = format!("ASK {{ <http://b/1> {CITES} <http://target> }}");
        let got = federate(&srcs, &ask, route(true), |_| {}).unwrap();
        assert!(matches!(got.output, QueryOutput::Ask(true)));

        let con = format!(
            "CONSTRUCT {{ ?c {CITES} <http://target> }} WHERE {{ ?c {CITES} <http://target> }}"
        );
        let got = federate(&srcs, &con, route(true), |_| {}).unwrap();
        let QueryOutput::Construct(ts) = got.output else {
            panic!("expected CONSTRUCT")
        };
        assert_eq!(ts.len(), 3);
    }

    #[test]
    fn a_failing_source_is_an_error_not_fewer_rows() {
        let (a, _) = two_shards();
        let ok = ReteSource::new("a", &a);
        let q = format!("SELECT ?c WHERE {{ ?c {CITES} <http://target> }}");
        // Two different source types cannot share a slice, so drive the failing
        // one on its own: the contract is the error, with the source named.
        let err = federate(&[Failing], &q, route(false), |_| {}).unwrap_err();
        assert_eq!(
            err,
            FederateError::Source {
                name: "failing".into(),
                message: "range request failed".into()
            }
        );
        assert!(federate(&[ok], &q, route(false), |_| {}).is_ok());
    }

    #[test]
    fn a_bad_query_is_reported_before_any_source_runs() {
        let (a, _) = two_shards();
        let err = federate(
            &[ReteSource::new("a", &a)],
            "SELECT WHERE {",
            route(true),
            |_| {},
        )
        .unwrap_err();
        assert!(matches!(err, FederateError::Query(_)), "{err:?}");
    }

    // --- bag semantics ---------------------------------------------------------

    const NAME: &str = "<http://xmlns.com/foaf/0.1/name>";
    const NAMES: &str = "SELECT ?name WHERE { ?p <http://xmlns.com/foaf/0.1/name> ?name }";

    /// A graph of people, one `foaf:name` triple each (`who` makes the subject
    /// unique, so equal names are different triples).
    fn people(who: &str, names: &[&str]) -> Rete {
        let triples: Vec<(String, String, String)> = names
            .iter()
            .enumerate()
            .map(|(i, n)| {
                (
                    format!("<http://{who}/{i}>"),
                    NAME.to_string(),
                    format!("\"{n}\""),
                )
            })
            .collect();
        let refs: Vec<(&str, &str, &str)> = triples
            .iter()
            .map(|(s, p, o)| (s.as_str(), p.as_str(), o.as_str()))
            .collect();
        build(&refs)
    }

    fn rows_of(out: QueryOutput) -> Vec<String> {
        let QueryOutput::Select(_, rows) = out else {
            panic!("expected SELECT")
        };
        rows.iter().map(|r| r["name"].clone()).collect()
    }

    fn fed(sources: &[&Rete], query: &str, disjoint: bool) -> Vec<String> {
        let srcs: Vec<_> = sources
            .iter()
            .enumerate()
            .map(|(i, r)| (format!("s{i}"), *r))
            .collect();
        let srcs: Vec<_> = srcs.iter().map(|(n, r)| ReteSource::new(n, r)).collect();
        let opts = FederateOptions {
            disjoint,
            ..FederateOptions::default()
        };
        rows_of(federate(&srcs, query, opts, |_| {}).unwrap().output)
    }

    fn counts(rows: &[String]) -> Vec<(String, usize)> {
        let mut m = std::collections::BTreeMap::new();
        for r in rows {
            *m.entry(r.clone()).or_insert(0) += 1;
        }
        m.into_iter().collect()
    }

    fn c(name: &str, n: usize) -> (String, usize) {
        (format!("\"{name}\""), n)
    }

    #[test]
    fn one_source_answers_exactly_as_the_direct_query() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let direct = rows_of(eval_query_with(&a, NAMES, QueryOpts::default()).unwrap());
        assert_eq!(direct.len(), 3);
        assert_eq!(fed(&[&a], NAMES, false), direct);
        assert_eq!(fed(&[&a], NAMES, true), direct);
        // A second source pruned away leaves one queried: same.
        let b = build(&[("<http://b/1>", DATE, "\"2021\"")]);
        assert_eq!(fed(&[&a, &b], NAMES, false), direct);
        // DISTINCT is the query's own, answered by the source.
        let q = NAMES.replace("SELECT", "SELECT DISTINCT");
        assert_eq!(fed(&[&a], &q, false).len(), 2);
    }

    #[test]
    fn a_sources_own_duplicates_are_kept() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let b = people("b", &["Cy"]);
        for disjoint in [false, true] {
            assert_eq!(
                counts(&fed(&[&a, &b], NAMES, disjoint)),
                [c("Ana", 2), c("Bo", 1), c("Cy", 1)],
                "disjoint={disjoint}"
            );
        }
    }

    #[test]
    fn the_same_row_in_two_sources_is_the_largest_multiplicity_by_default() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let b = people("b", &["Ana", "Ana", "Ana", "Cy"]);
        assert_eq!(
            counts(&fed(&[&a, &b], NAMES, false)),
            [c("Ana", 3), c("Bo", 1), c("Cy", 1)]
        );
        // Order does not change it, and an exact copy answers as one graph.
        assert_eq!(
            counts(&fed(&[&b, &a], NAMES, false)),
            [c("Ana", 3), c("Bo", 1), c("Cy", 1)]
        );
        let copy = people("c", &["Ana", "Ana", "Bo"]);
        assert_eq!(
            counts(&fed(&[&a, &copy], NAMES, false)),
            [c("Ana", 2), c("Bo", 1)]
        );
    }

    #[test]
    fn disjoint_sources_are_a_plain_bag_union() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let b = people("b", &["Ana", "Ana", "Ana", "Cy"]);
        let rows = fed(&[&a, &b], NAMES, true);
        assert_eq!(rows.len(), 7);
        assert_eq!(counts(&rows), [c("Ana", 5), c("Bo", 1), c("Cy", 1)]);
    }

    #[test]
    fn distinct_removes_repeats_across_everything() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let b = people("b", &["Ana", "Cy"]);
        for q in [
            NAMES.replace("SELECT", "SELECT DISTINCT"),
            NAMES.replace("SELECT", "SELECT REDUCED"),
        ] {
            for disjoint in [false, true] {
                assert_eq!(
                    counts(&fed(&[&a, &b], &q, disjoint)),
                    [c("Ana", 1), c("Bo", 1), c("Cy", 1)],
                    "{q} disjoint={disjoint}"
                );
            }
        }
    }

    #[test]
    fn order_by_offset_and_limit_cut_the_merged_bag() {
        let a = people("a", &["Ana", "Ana", "Cy"]);
        let b = people("b", &["Ana", "Bo"]);
        let q = |tail: &str| format!("{NAMES} ORDER BY ?name {tail}");
        let name = |rows: Vec<String>| -> Vec<String> {
            rows.into_iter()
                .map(|r| r.trim_matches('"').to_string())
                .collect()
        };
        // Largest multiplicity: Ana x2, Bo, Cy.
        assert_eq!(
            name(fed(&[&a, &b], &q("LIMIT 3"), false)),
            ["Ana", "Ana", "Bo"]
        );
        assert_eq!(
            name(fed(&[&a, &b], &q("OFFSET 1 LIMIT 2"), false)),
            ["Ana", "Bo"]
        );
        assert_eq!(
            name(fed(&[&a, &b], &q(""), false)),
            ["Ana", "Ana", "Bo", "Cy"]
        );
        // Plain union: Ana x3, Bo, Cy.
        assert_eq!(
            name(fed(&[&a, &b], &q("LIMIT 4"), true)),
            ["Ana", "Ana", "Ana", "Bo"]
        );
        assert_eq!(
            name(fed(&[&a, &b], &q("OFFSET 3 LIMIT 5"), true)),
            ["Bo", "Cy"]
        );
        // DISTINCT: the cut counts distinct rows.
        let d = format!("SELECT DISTINCT ?name WHERE {{ ?p {NAME} ?name }} ORDER BY ?name LIMIT 2");
        assert_eq!(name(fed(&[&a, &b], &d, false)), ["Ana", "Bo"]);
    }

    #[test]
    fn a_pushed_down_limit_never_loses_a_row_of_the_merge() {
        // The merged top 3 needs a's two Ana rows even though b alone has one.
        let a = people("a", &["Ana", "Ana", "Ana", "Zed"]);
        let b = people("b", &["Ana", "Bo", "Bo", "Bo"]);
        let q = format!("{NAMES} ORDER BY ?name LIMIT 4");
        let cut = |rows: Vec<String>| rows.len();
        assert_eq!(cut(fed(&[&a, &b], &q, false)), 4);
        assert_eq!(
            counts(&fed(&[&a, &b], &q, false)),
            [c("Ana", 3), c("Bo", 1)]
        );
    }

    // --- limits over the whole federation --------------------------------------

    fn limited(limits: QueryLimits) -> FederateOptions {
        FederateOptions {
            query: QueryOpts {
                limits,
                ..QueryOpts::default()
            },
            ..FederateOptions::default()
        }
    }

    fn budget(r: Result<FederatedOutput, FederateError>) -> BudgetExceeded {
        match r {
            Err(FederateError::Budget(b)) => b,
            other => panic!("expected a budget error, got {other:?}"),
        }
    }

    /// A source that answers one row after `nap`, and notes what it was allowed.
    struct Probe {
        name: &'static str,
        nap: std::time::Duration,
        fetch: u64,
        evals: std::cell::Cell<u32>,
        saw: std::cell::RefCell<Vec<QueryLimits>>,
    }

    impl Probe {
        fn new(name: &'static str, nap_ms: u64, fetch: u64) -> Self {
            Probe {
                name,
                nap: std::time::Duration::from_millis(nap_ms),
                fetch,
                evals: std::cell::Cell::new(0),
                saw: Default::default(),
            }
        }
    }

    impl FederationSource for &Probe {
        fn name(&self) -> &str {
            self.name
        }
        fn eval(&self, _: &str, opts: QueryOpts) -> Result<QueryOutput, SourceError> {
            self.evals.set(self.evals.get() + 1);
            self.saw.borrow_mut().push(opts.limits);
            std::thread::sleep(self.nap);
            crate::guard::fetched(self.fetch);
            let mut row = Binding::new();
            row.insert("name".into(), format!("\"{}\"", self.name));
            Ok(QueryOutput::Select(vec!["name".into()], vec![row]))
        }
    }

    #[test]
    fn a_result_limit_trips_on_the_merged_count_not_each_sources() {
        let a = people("a", &["Ana", "Bo"]);
        let b = people("b", &["Cy", "Di"]);
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let at = |n| {
            limited(QueryLimits {
                max_result_rows: Some(n),
                ..QueryLimits::NONE
            })
        };
        // Each source holds 2 rows, under 3; the merge holds 4.
        let e = budget(federate(&srcs, NAMES, at(3), |_| {}));
        assert_eq!(e.budget, Budget::ResultRows);
        assert_eq!((e.limit, e.reached), (3, 4));
        assert_eq!(
            FederateError::Budget(e).to_string(),
            "query budget exceeded: result rows 4 > limit 3"
        );
        // At the count, it passes.
        assert!(federate(&srcs, NAMES, at(4), |_| {}).is_ok());
        // A LIMIT shrinks the merge: the finished result is what counts.
        let q = format!("{NAMES} ORDER BY ?name LIMIT 2");
        assert!(federate(&srcs, &q, at(2), |_| {}).is_ok());
        let e = budget(federate(&srcs, &q, at(1), |_| {}));
        assert_eq!((e.budget, e.reached), (Budget::ResultRows, 2));
        // One source queried: the limit is the source's, same error.
        let e = budget(federate(&srcs[..1], NAMES, at(1), |_| {}));
        assert_eq!(e.budget, Budget::ResultRows);
    }

    #[test]
    fn a_rows_held_limit_trips_on_the_merged_rows_as_they_are_absorbed() {
        let a = people("a", &["Ana", "Bo"]);
        let b = people("b", &["Cy", "Di"]);
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let held = |n| {
            limited(QueryLimits {
                max_rows_held: Some(n),
                ..QueryLimits::NONE
            })
        };
        let e = budget(federate(&srcs, NAMES, held(3), |_| {}));
        assert_eq!(e.budget, Budget::IntermediateRows);
        assert_eq!((e.limit, e.reached), (3, 4));
        assert!(federate(&srcs, NAMES, held(4), |_| {}).is_ok());
    }

    #[test]
    fn the_merge_stops_at_the_limit_instead_of_accumulating_past_it() {
        let rows: Vec<Binding> = (0..1000)
            .map(|i| Binding::from([("x".to_string(), format!("<http://x/{i}>"))]))
            .collect();
        let mut m = FederationMerge::default();
        m.limit_held_rows(Some(10));
        let e = m
            .try_absorb(QueryOutput::Select(vec!["x".into()], rows.clone()))
            .unwrap_err();
        assert_eq!((e.budget, e.reached), (Budget::IntermediateRows, 11));
        // `absorb` is the unlimited fold.
        let mut m = FederationMerge::default();
        m.limit_held_rows(Some(10));
        assert_eq!(m.absorb(QueryOutput::Select(vec!["x".into()], rows)), 1000);
    }

    #[test]
    fn one_deadline_covers_every_source() {
        let (a, b, c) = (
            Probe::new("a", 40, 0),
            Probe::new("b", 40, 0),
            Probe::new("c", 40, 0),
        );
        let t = std::time::Duration::from_millis(60);
        let opts = limited(QueryLimits {
            timeout: Some(t),
            ..QueryLimits::NONE
        });
        let srcs = [&a, &b, &c];
        let e = budget(federate(
            &srcs,
            "SELECT ?name WHERE { ?s ?p ?name }",
            opts,
            |_| {},
        ));
        assert_eq!(e.budget, Budget::ElapsedMs);
        assert_eq!(e.limit, 60);
        assert!(e.reached > 60, "{e:?}");
        // a and b ran (40 ms each, 60 ms total), c never started.
        assert_eq!((a.evals.get(), b.evals.get(), c.evals.get()), (1, 1, 0));
        // Each got what was left, not a fresh allowance.
        let first = a.saw.borrow()[0].timeout.unwrap();
        let second = b.saw.borrow()[0].timeout.unwrap();
        assert!(first <= t && second < first, "{first:?} {second:?}");
        assert!(second <= t - std::time::Duration::from_millis(40));
    }

    #[test]
    fn a_zero_timeout_stops_before_any_source() {
        let a = Probe::new("a", 0, 0);
        let opts = limited(QueryLimits {
            timeout: Some(std::time::Duration::ZERO),
            ..QueryLimits::NONE
        });
        let e = budget(federate(
            &[&a],
            "SELECT ?name WHERE { ?s ?p ?name }",
            opts,
            |_| {},
        ));
        assert_eq!((e.budget, e.limit), (Budget::ElapsedMs, 0));
        assert_eq!(a.evals.get(), 0);
    }

    #[test]
    fn one_fetch_budget_is_shared_and_an_opens_bytes_count() {
        let (a, b) = (Probe::new("a", 0, 600), Probe::new("b", 0, 600));
        let srcs = [&a, &b];
        let at = |n| {
            limited(QueryLimits {
                max_fetch_bytes: Some(n),
                ..QueryLimits::NONE
            })
        };
        let q = "SELECT ?name WHERE { ?s ?p ?name }";
        let e = budget(federate(&srcs, q, at(1000), |_| {}));
        assert_eq!(
            (e.budget, e.limit, e.reached),
            (Budget::FetchedBytes, 1000, 1200)
        );
        // The second source was handed what the first left.
        assert_eq!(a.saw.borrow()[0].max_fetch_bytes, Some(1000));
        assert_eq!(b.saw.borrow()[0].max_fetch_bytes, Some(400));
        let ok = federate(&srcs, q, at(1200), |_| {}).unwrap();
        assert_eq!(rows_of(ok.output).len(), 2);
    }

    #[test]
    fn a_source_reporting_a_budget_error_fails_the_federation_with_it() {
        struct Over;
        impl FederationSource for Over {
            fn name(&self) -> &str {
                "over"
            }
            fn eval(&self, _: &str, _: QueryOpts) -> Result<QueryOutput, SourceError> {
                Err(SparqlError::Budget(BudgetExceeded {
                    budget: Budget::IntermediateRows,
                    limit: 5,
                    reached: 6,
                })
                .into())
            }
        }
        let e = budget(federate(
            &[Over],
            "SELECT ?s WHERE { ?s ?p ?o }",
            route(false),
            |_| {},
        ));
        assert_eq!(e.budget, Budget::IntermediateRows);
    }

    #[test]
    fn no_limits_set_changes_nothing() {
        let a = people("a", &["Ana", "Ana", "Bo"]);
        let b = people("b", &["Ana", "Cy"]);
        let srcs = [ReteSource::new("a", &a), ReteSource::new("b", &b)];
        let plain = rows_of(federate(&srcs, NAMES, route(true), |_| {}).unwrap().output);
        let generous = limited(QueryLimits {
            max_rows_held: Some(1_000_000),
            max_fetch_bytes: Some(1 << 30),
            timeout: Some(std::time::Duration::from_secs(600)),
            max_result_rows: Some(1_000_000),
        });
        let with = rows_of(federate(&srcs, NAMES, generous, |_| {}).unwrap().output);
        assert_eq!(plain, with);
        assert_eq!(plain.len(), 4);
        let q = format!("{NAMES} ORDER BY ?name LIMIT 2");
        let a = rows_of(federate(&srcs, &q, route(true), |_| {}).unwrap().output);
        let b = rows_of(federate(&srcs, &q, generous, |_| {}).unwrap().output);
        assert_eq!(a, b);
    }
}
