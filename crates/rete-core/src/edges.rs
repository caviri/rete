//! The graph as integers: an **id-level edge projection**.
//!
//! Graph analysis and ML code wants two integer columns (source, target), not
//! strings. A `.rete` stores terms as dictionary ids and its triples as sorted
//! id permutations, so the edges can be read straight from the index with no
//! term decoded; terms are decoded afterwards, only for the ids a caller asks
//! about ([`node_terms`]).
//!
//! # What an edge is
//!
//! Every triple of the chosen graph whose object is a **node**: an IRI, a blank
//! node or a quoted triple. A triple whose object is a literal is not an edge.
//! The subject is always a node. The predicate is not part of the node space:
//! it is an optional third column of predicate ids ([`EdgeSpec::with_predicate`]),
//! decoded with [`predicate_terms`].
//!
//! # Which graph
//!
//! [`GraphScope`] follows the query engine: `Default` is the file's default
//! graph (what a query sees without `FROM`), `Union` is the default graph merged
//! with every named graph (what [`crate::QueryOpts::union_default_graph`] gives),
//! `Named` is one or several named graphs merged (`FROM <g>`). A file converted
//! from a single named graph often has an empty default graph: use `Union` or
//! `Named` there.
//!
//! # The id space
//!
//! The file numbers its nodes `0..N` in one space ([`crate::Dictionary::node_count`]):
//! terms that occur as both subject and object first, then subject-only, then
//! object-only. That space is *sparse for a projection*: it counts every
//! literal and every node the chosen edges never touch, and an analysis that
//! runs over `0..N` would see them as isolated nodes (a PageRank over them is
//! wrong). So there are two spaces ([`IdSpace`]):
//!
//! * `Dense`: `0..n`, one id per node that is an endpoint of a returned edge,
//!   in the order of the dictionary ids, with the array `nodes[dense] = file id`
//!   to map back. The default.
//! * `Dictionary`: the file's own node ids, no remapping. Streamable in one
//!   pass, no array, but `N` may be far larger than the number of endpoints.
//!
//! # Limits
//!
//! [`QueryLimits`] apply on every target: `max_rows_held` bounds the edges
//! buffered at once, `max_result_rows` the edges returned in all, `max_fetch_bytes`
//! the bytes a lazy open fetches, `timeout` the wall clock. On `wasm32` a limit
//! stops the read by marking it ([`crate::guard`]) rather than by unwinding, and
//! a `timeout` needs [`crate::guard::set_clock`].

use crate::csr_section::CsrScalar;
pub use crate::csr_section::{for_each_csr_page, PagedCsr};
use crate::dictionary::{Dictionary, LiteralObjects};
use crate::file::Rete;
use crate::guard::{self, BudgetExceeded, QueryLimits};
use crate::index::{GraphIndex, IndexPermutation, Pattern};
use crate::row::Val;
use crate::sparql::{eval_select_rows, QueryOpts, SparqlError};

/// The id a null cell carries ([`Nulls::Keep`]): no node has it.
pub const NO_NODE: u32 = u32::MAX;

/// The default size of a chunk of edges, in rows.
pub const DEFAULT_CHUNK_EDGES: usize = 1 << 20;

/// Which graph the edges are read from. See the module docs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum GraphScope {
    /// The file's default graph.
    #[default]
    Default,
    /// The default graph and every named graph, each triple once.
    Union,
    /// One named graph, or the merge of several (IRIs, bare or in `<>`). A
    /// graph the file does not have contributes nothing.
    Named(Vec<String>),
}

/// How nodes are numbered in the result. See the module docs.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum IdSpace {
    /// `0..n` over the nodes the edges touch, with a `nodes` array to map back.
    #[default]
    Dense,
    /// The file's own node ids.
    Dictionary,
}

/// What to do with a query cell that is not a stored node.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Nulls {
    /// Fail with [`EdgeError::NotANode`], naming the row, the variable and why.
    #[default]
    Error,
    /// Keep the row, with [`NO_NODE`] in the cell.
    Keep,
    /// Drop the row.
    Drop,
}

/// Why a query cell is not a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NullReason {
    /// The variable is unbound in the row (an `OPTIONAL` that did not match).
    Unbound,
    /// A literal: a value, not a node.
    Literal,
    /// A term the file only uses as a predicate.
    PredicateOnly,
    /// A value the query computed (`BIND`, an aggregate) that is not a term of
    /// the file, so it has no id.
    Computed,
}

impl NullReason {
    fn describe(self) -> &'static str {
        match self {
            NullReason::Unbound => "is unbound",
            NullReason::Literal => "is a literal, not a node",
            NullReason::PredicateOnly => "is a term the file uses only as a predicate",
            NullReason::Computed => "is a value computed by the query, not a term of the file",
        }
    }
}

/// What to project and from where.
#[derive(Debug, Clone, Default)]
pub struct EdgeSpec {
    /// Keep only these predicates (IRIs, bare or in `<>`). Empty: every
    /// predicate. A predicate the file does not have gives no edges and is
    /// listed in [`Edges::missing_predicates`].
    pub predicates: Vec<String>,
    /// The graph to read.
    pub graph: GraphScope,
    /// Also return the predicate id of each edge.
    pub with_predicate: bool,
    /// Budgets for the call. None by default.
    pub limits: QueryLimits,
}

impl EdgeSpec {
    /// Every node-to-node triple of the default graph.
    pub fn new() -> Self {
        Self::default()
    }

    /// Restrict to one more predicate.
    pub fn predicate(mut self, iri: &str) -> Self {
        self.predicates.push(iri.to_string());
        self
    }

    /// Read another graph than the default one.
    pub fn graph(mut self, scope: GraphScope) -> Self {
        self.graph = scope;
        self
    }

    /// Return predicate ids too.
    pub fn with_predicate(mut self, yes: bool) -> Self {
        self.with_predicate = yes;
        self
    }

    /// Set the budgets.
    pub fn limits(mut self, limits: QueryLimits) -> Self {
        self.limits = limits;
        self
    }
}

/// A failed projection.
#[derive(Debug)]
pub enum EdgeError {
    /// A [`QueryLimits`] budget was passed; nothing is returned in part.
    Budget(BudgetExceeded),
    /// Not available here (`with_predicate` on a CSR, a time limit without a clock).
    Unsupported(&'static str),
    /// A range fetch failed mid-read: the edges would be incomplete.
    Incomplete,
    /// The file's literal ids cannot be read, so edges cannot be told from
    /// attributes.
    NoLiteralInfo,
    /// An id in the index is outside the file's node space: a corrupt tile.
    Corrupt,
    /// The query failed.
    Query(SparqlError),
    /// The query does not project this variable.
    UnknownVariable(String),
    /// A query cell is not a node ([`Nulls::Error`]); `row` counts from 0.
    NotANode {
        /// Row of the result, from 0.
        row: usize,
        /// The variable, without `?`.
        var: String,
        /// Why the cell is not a node.
        reason: NullReason,
    },
    /// More edges than a `u32` offset can count in a place that needs one.
    TooLarge,
}

impl std::fmt::Display for EdgeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EdgeError::Budget(b) => write!(f, "{b}"),
            EdgeError::Unsupported(what) => write!(f, "{what}"),
            EdgeError::Incomplete => f.write_str(
                "a range fetch failed mid-read; refusing to return incomplete edges, retry",
            ),
            EdgeError::NoLiteralInfo => {
                f.write_str("cannot tell the literal objects of this file from its nodes")
            }
            EdgeError::Corrupt => f.write_str("the index holds an id outside the file's nodes"),
            EdgeError::Query(e) => write!(f, "{e}"),
            EdgeError::UnknownVariable(v) => {
                write!(f, "the query does not project the variable ?{v}")
            }
            EdgeError::NotANode { row, var, reason } => write!(
                f,
                "row {row}: ?{var} {} (use nulls=keep or nulls=drop to go on)",
                reason.describe()
            ),
            EdgeError::TooLarge => f.write_str("more edges than a 32-bit offset can count"),
        }
    }
}

impl std::error::Error for EdgeError {}

impl From<BudgetExceeded> for EdgeError {
    fn from(b: BudgetExceeded) -> Self {
        EdgeError::Budget(b)
    }
}

impl From<SparqlError> for EdgeError {
    fn from(e: SparqlError) -> Self {
        match e {
            SparqlError::Budget(b) => EdgeError::Budget(b),
            e => EdgeError::Query(e),
        }
    }
}

/// Run `f` under `limits`: a budget it runs past is [`EdgeError::Budget`].
fn limited<T>(
    limits: QueryLimits,
    f: impl FnOnce() -> Result<T, EdgeError>,
) -> Result<T, EdgeError> {
    guard::supports(&limits).map_err(EdgeError::Unsupported)?;
    guard::with_limits(limits, f)?
}

// --- node sets and dense ids ------------------------------------------------

/// Collects node ids, then [`build`](Self::build)s a [`NodeSet`].
#[derive(Debug, Clone)]
pub struct NodeSetBuilder {
    universe: u32,
    bits: Vec<u64>,
}

impl NodeSetBuilder {
    /// A set over node ids `0..universe` ([`Dictionary::node_count`]).
    pub fn new(universe: u32) -> Self {
        NodeSetBuilder {
            universe,
            bits: vec![0; (universe as usize).div_ceil(64)],
        }
    }

    /// Add `node`; `false` (and nothing added) when it is outside the universe.
    #[inline]
    pub fn insert(&mut self, node: u32) -> bool {
        if node >= self.universe {
            return false;
        }
        self.bits[(node >> 6) as usize] |= 1u64 << (node & 63);
        true
    }

    /// Freeze the set and index it for [`NodeSet::rank`].
    pub fn build(self) -> NodeSet {
        let mut ranks = Vec::with_capacity(self.bits.len());
        let mut seen = 0u32;
        for w in &self.bits {
            ranks.push(seen);
            seen += w.count_ones();
        }
        NodeSet {
            universe: self.universe,
            bits: self.bits,
            ranks,
            len: seen,
        }
    }
}

/// A set of node ids with O(1) `rank`: the dense id of a node is its rank, so
/// the dense numbering keeps the order of the file's ids. `N/8 + N/16` bytes
/// for a universe of `N` nodes, no hash map.
#[derive(Debug, Clone)]
pub struct NodeSet {
    universe: u32,
    bits: Vec<u64>,
    /// Members before each word.
    ranks: Vec<u32>,
    len: u32,
}

impl NodeSet {
    /// How many nodes are in the set.
    pub fn len(&self) -> u32 {
        self.len
    }

    /// Is the set empty?
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The size of the id space the set was built over.
    pub fn universe(&self) -> u32 {
        self.universe
    }

    /// Is `node` in the set?
    #[inline]
    pub fn contains(&self, node: u32) -> bool {
        node < self.universe && self.bits[(node >> 6) as usize] >> (node & 63) & 1 == 1
    }

    /// The dense id of `node` (how many members come before it), `None` when it
    /// is not a member.
    #[inline]
    pub fn rank(&self, node: u32) -> Option<u32> {
        if !self.contains(node) {
            return None;
        }
        let w = (node >> 6) as usize;
        let below = self.bits[w] & ((1u64 << (node & 63)) - 1);
        Some(self.ranks[w] + below.count_ones())
    }

    /// The members in order: `nodes()[dense] = file id`.
    pub fn nodes(&self) -> Vec<u32> {
        let mut out = Vec::with_capacity(self.len as usize);
        for (w, &word) in self.bits.iter().enumerate() {
            let mut word = word;
            while word != 0 {
                let b = word.trailing_zeros();
                out.push((w as u32) * 64 + b);
                word &= word - 1;
            }
        }
        out
    }
}

// --- scope and plan ----------------------------------------------------------

/// The graph a projection reads: a borrow of one of the file's indexes, or an
/// index built for it (a union, a merge of several graphs).
struct Scope {
    from: Vec<String>,
    union: bool,
    merged: Option<GraphIndex>,
}

impl Scope {
    fn new(rete: &Rete, graph: &GraphScope) -> Scope {
        let (from, union) = match graph {
            GraphScope::Default => (Vec::new(), false),
            GraphScope::Union => (Vec::new(), true),
            GraphScope::Named(gs) => (gs.iter().map(|g| graph_iri(g)).collect(), false),
        };
        let merged = match crate::sparql::borrowed_index(rete, &from, union) {
            Some(_) => None,
            None => Some(crate::sparql::merged_index(rete, &from, union)),
        };
        Scope {
            from,
            union,
            merged,
        }
    }

    fn index<'a>(&'a self, rete: &'a Rete) -> &'a GraphIndex {
        match &self.merged {
            Some(m) => m,
            None => crate::sparql::borrowed_index(rete, &self.from, self.union)
                .unwrap_or_else(|| rete.default_index()),
        }
    }
}

/// `<iri>` for a bare IRI, as the file's graph names are spelled.
fn graph_iri(iri: &str) -> String {
    predicate_token(iri)
}

fn predicate_token(iri: &str) -> String {
    let t = iri.trim();
    if t.starts_with('<') {
        t.to_string()
    } else {
        format!("<{t}>")
    }
}

/// The triple patterns a spec scans, the literal ids and the predicates the
/// file does not have.
struct Plan {
    patterns: Vec<Pattern>,
    missing: Vec<String>,
    lit: LiteralObjects,
    nodes: u32,
}

fn plan(rete: &Rete, spec: &EdgeSpec) -> Result<Plan, EdgeError> {
    let dict = rete.dictionary();
    let lit = dict.literal_objects().ok_or(EdgeError::NoLiteralInfo)?;
    let mut patterns = Vec::new();
    let mut missing = Vec::new();
    if spec.predicates.is_empty() {
        patterns.push((None, None, None));
    } else {
        let mut seen = Vec::new();
        for p in &spec.predicates {
            match dict.predicate_id(&predicate_token(p)) {
                Some(id) if !seen.contains(&id) => {
                    seen.push(id);
                    patterns.push((None, Some(id), None));
                }
                Some(_) => {}
                None => missing.push(p.clone()),
            }
        }
    }
    Ok(Plan {
        patterns,
        missing,
        lit,
        nodes: dict.node_count(),
    })
}

/// What order a scan should come in, if the file can give it for free.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Order {
    Any,
    BySource,
    ByTarget,
}

/// The permutation that gives `order` for `pattern`, among the file's own.
fn permutation_for(index: &GraphIndex, pattern: Pattern, order: Order) -> IndexPermutation {
    let perms = index.perms();
    let want = match (order, pattern.1.is_some()) {
        (Order::Any, _) => None,
        (Order::BySource, false) => Some(IndexPermutation::Spo),
        (Order::BySource, true) => Some(IndexPermutation::Pso),
        (Order::ByTarget, false) => Some(IndexPermutation::Osp),
        (Order::ByTarget, true) => Some(IndexPermutation::Pos),
    };
    match want {
        Some(p) if perms.contains(p) => p,
        _ => GraphIndex::best_permutation_in(perms, pattern),
    }
}

/// Visit every edge of `plan` in `scope`, in scan order, checking the budgets
/// once per 64K edges. `f(source, target, predicate)` takes the unified node ids
/// and the predicate id. Stops with `Ok(())` when `f` returns `false`.
fn scan(
    rete: &Rete,
    scope: &Scope,
    plan: &Plan,
    order: Order,
    f: &mut dyn FnMut(u32, u32, u32) -> Result<bool, EdgeError>,
) -> Result<(), EdgeError> {
    let dict = rete.dictionary();
    let index = scope.index(rete);
    let mut seen = 0usize;
    guard::poll_r()?;
    for &pattern in &plan.patterns {
        let perm = permutation_for(index, pattern, order);
        for (s, p, o) in index.scan_iter_in(pattern, perm, None) {
            seen += 1;
            if seen & 0xFFF == 0 {
                guard::poll_r()?;
            }
            if plan.lit.contains(o) {
                continue;
            }
            let (sn, on) = (dict.subject_node(s), dict.object_node(o));
            if sn >= plan.nodes || on >= plan.nodes {
                return Err(EdgeError::Corrupt);
            }
            if !f(sn, on, p)? {
                return Ok(());
            }
        }
    }
    // The last tiles may have been fetched since the last poll.
    guard::poll_r()?;
    if rete.index_incomplete() {
        return Err(EdgeError::Incomplete);
    }
    Ok(())
}

/// Count `n` held edges against the budgets (every 64K).
#[inline]
fn held(n: usize) -> Result<(), EdgeError> {
    if n & 0xFFFF == 0 {
        guard::rows_held_r(n)?;
        guard::result_rows(n)?;
    }
    Ok(())
}

// --- whole edge lists -----------------------------------------------------

/// Edges as integer columns.
#[derive(Debug, Clone, Default)]
pub struct Edges {
    /// The id space of the columns.
    pub ids: IdSpace,
    /// Source node of each edge.
    pub src: Vec<u32>,
    /// Target node of each edge.
    pub dst: Vec<u32>,
    /// Predicate id of each edge (empty unless asked for): `1..=predicate_count`,
    /// decode with [`predicate_terms`].
    pub pred: Vec<u32>,
    /// `Dense` only: `nodes[dense id] = the file's node id`, ascending.
    pub nodes: Vec<u32>,
    /// How many nodes the ids range over: `nodes.len()` for `Dense`, the file's
    /// node count for `Dictionary`.
    pub node_count: u32,
    /// The requested predicates the file does not have.
    pub missing_predicates: Vec<String>,
    /// Are the edges in ascending order of source id (with the dense numbering
    /// too: it keeps the order)? True for a whole-graph scan and a single
    /// predicate, as the file's own order.
    pub sorted_by_source: bool,
}

impl Edges {
    /// How many edges.
    pub fn len(&self) -> usize {
        self.src.len()
    }

    /// Are there none?
    pub fn is_empty(&self) -> bool {
        self.src.is_empty()
    }
}

/// The edges of `spec` as integer columns, no term decoded.
///
/// One pass over the index. For `Dense` the node set is built from the columns
/// and they are renumbered in place, so the peak is the columns themselves
/// (8 bytes an edge, 12 with predicates) plus `N/8 + N/16` bytes for the set and
/// 4 bytes a node for the map back; a `Dictionary` result needs no more than
/// the columns.
pub fn edges(rete: &Rete, spec: &EdgeSpec, ids: IdSpace) -> Result<Edges, EdgeError> {
    limited(spec.limits, || collect(rete, spec, ids, Order::Any))
}

fn collect(rete: &Rete, spec: &EdgeSpec, ids: IdSpace, order: Order) -> Result<Edges, EdgeError> {
    let plan = plan(rete, spec)?;
    let scope = Scope::new(rete, &spec.graph);
    let mut out = Edges {
        ids,
        missing_predicates: plan.missing.clone(),
        ..Edges::default()
    };
    let with_pred = spec.with_predicate;
    let mut sorted = true;
    let mut last_key = 0u32;
    let key_dst = order == Order::ByTarget;
    scan(rete, &scope, &plan, order, &mut |s, o, p| {
        let key = if key_dst { o } else { s };
        if key < last_key {
            sorted = false;
        }
        last_key = key;
        out.src.push(s);
        out.dst.push(o);
        if with_pred {
            out.pred.push(p);
        }
        held(out.src.len())?;
        Ok(true)
    })?;
    guard::rows_held_r(out.src.len())?;
    guard::result_rows(out.src.len())?;
    out.sorted_by_source = sorted && !key_dst;
    out.node_count = plan.nodes;
    if ids == IdSpace::Dense {
        let mut set = NodeSetBuilder::new(plan.nodes);
        for (&s, &o) in out.src.iter().zip(&out.dst) {
            set.insert(s);
            set.insert(o);
        }
        let set = set.build();
        for v in out.src.iter_mut().chain(out.dst.iter_mut()) {
            *v = set.rank(*v).ok_or(EdgeError::Corrupt)?;
        }
        out.nodes = set.nodes();
        out.node_count = set.len();
    }
    Ok(out)
}

/// The nodes the edges of `spec` touch, as a set: the first pass of a streamed
/// dense projection (then [`for_each_edge_chunk`] and [`NodeSet::rank`]).
pub fn edge_nodes(rete: &Rete, spec: &EdgeSpec) -> Result<NodeSet, EdgeError> {
    limited(spec.limits, || {
        let plan = plan(rete, spec)?;
        let scope = Scope::new(rete, &spec.graph);
        let mut set = NodeSetBuilder::new(plan.nodes);
        let mut n = 0usize;
        scan(rete, &scope, &plan, Order::Any, &mut |s, o, _| {
            set.insert(s);
            set.insert(o);
            n += 1;
            if n & 0xFFFF == 0 {
                guard::result_rows(n)?;
            }
            Ok(true)
        })?;
        guard::result_rows(n)?;
        Ok(set.build())
    })
}

/// A chunk of edges, unified node ids (the file's own).
#[derive(Debug, Clone, Default)]
pub struct EdgeChunk {
    /// Source node of each edge.
    pub src: Vec<u32>,
    /// Target node of each edge.
    pub dst: Vec<u32>,
    /// Empty unless the spec asked for predicates.
    pub pred: Vec<u32>,
}

impl EdgeChunk {
    /// How many edges the chunk holds.
    pub fn len(&self) -> usize {
        self.src.len()
    }

    /// Does it hold none?
    pub fn is_empty(&self) -> bool {
        self.src.is_empty()
    }
}

/// Stream the edges of `spec` to `f` in chunks of `chunk` edges, in the file's
/// own node ids, holding one chunk at a time: a 100 M-edge file needs a chunk
/// of memory, not two copies of the edges. `max_rows_held` bounds the chunk,
/// `max_result_rows` the total. For a dense numbering run [`edge_nodes`] first
/// and map each chunk through [`NodeSet::rank`].
pub fn for_each_edge_chunk(
    rete: &Rete,
    spec: &EdgeSpec,
    chunk: usize,
    f: &mut dyn FnMut(&EdgeChunk) -> Result<(), EdgeError>,
) -> Result<(), EdgeError> {
    let chunk = chunk.max(1);
    limited(spec.limits, || {
        let plan = plan(rete, spec)?;
        let scope = Scope::new(rete, &spec.graph);
        let mut buf = EdgeChunk::default();
        let mut total = 0usize;
        let with_pred = spec.with_predicate;
        let mut flush = |buf: &mut EdgeChunk, total: &mut usize| -> Result<(), EdgeError> {
            if buf.is_empty() {
                return Ok(());
            }
            *total += buf.len();
            guard::rows_held_r(buf.len())?;
            guard::result_rows(*total)?;
            guard::poll_r()?;
            f(buf)?;
            buf.src.clear();
            buf.dst.clear();
            buf.pred.clear();
            Ok(())
        };
        scan(rete, &scope, &plan, Order::Any, &mut |s, o, p| {
            buf.src.push(s);
            buf.dst.push(o);
            if with_pred {
                buf.pred.push(p);
            }
            if buf.len() >= chunk {
                flush(&mut buf, &mut total)?;
            }
            Ok(true)
        })?;
        flush(&mut buf, &mut total)
    })
}

// --- a pull cursor, for callers that cannot hand over a callback -------------

/// A resumable read of the edges of a spec, `max_edges` at a time: the pull
/// form of [`for_each_edge_chunk`] for bindings (a Python iterator, a JS
/// generator) that cannot give control to a callback. Chunks hold the file's own
/// node ids. The cursor holds no borrow of the file, so it is passed to
/// [`next_chunk`](Self::next_chunk) with each call.
///
/// Budgets: `timeout`, `max_fetch_bytes` and `max_result_rows` run over the
/// whole read, not per call; `max_rows_held` bounds one chunk.
pub struct EdgeCursor {
    spec: EdgeSpec,
    scope: Scope,
    patterns: Vec<Pattern>,
    lit: LiteralObjects,
    nodes: u32,
    missing: Vec<String>,
    pattern: usize,
    cursor: u64,
    emitted: u64,
    fetched: u64,
    /// The clock when the read began (`guard::now_ms`); `None` without one.
    started: Option<f64>,
}

impl EdgeCursor {
    /// Start a read. The scope is resolved here (a union may be built).
    pub fn new(rete: &Rete, spec: &EdgeSpec) -> Result<EdgeCursor, EdgeError> {
        guard::supports(&spec.limits).map_err(EdgeError::Unsupported)?;
        let p = plan(rete, spec)?;
        Ok(EdgeCursor {
            spec: spec.clone(),
            scope: Scope::new(rete, &spec.graph),
            patterns: p.patterns,
            lit: p.lit,
            nodes: p.nodes,
            missing: p.missing,
            pattern: 0,
            cursor: 0,
            emitted: 0,
            fetched: 0,
            started: guard::now_ms(),
        })
    }

    /// The requested predicates the file does not have.
    pub fn missing_predicates(&self) -> &[String] {
        &self.missing
    }

    /// How many nodes the file has (the universe of the ids in the chunks).
    pub fn node_universe(&self) -> u32 {
        self.nodes
    }

    /// The next chunk of at least `max_edges` edges (a chunk ends on a group of
    /// the index, so it can run over by one group), `None` at the end. Edges are
    /// canonical-sorted within a chunk, not across chunks.
    pub fn next_chunk(
        &mut self,
        rete: &Rete,
        max_edges: usize,
    ) -> Result<Option<EdgeChunk>, EdgeError> {
        let max_edges = max_edges.max(1);
        let mut limits = self.spec.limits;
        if let (Some(t), Some(start), Some(now)) = (limits.timeout, self.started, guard::now_ms()) {
            let spent = std::time::Duration::from_secs_f64(((now - start) / 1000.0).max(0.0));
            limits.timeout = Some(t.saturating_sub(spent));
        }
        if let Some(b) = limits.max_fetch_bytes {
            limits.max_fetch_bytes = Some(b.saturating_sub(self.fetched));
        }
        if let Some(r) = limits.max_result_rows {
            limits.max_result_rows = Some(r.saturating_sub(self.emitted));
        }
        let before = std::mem::take(&mut self.fetched);
        let mut fetched_here = 0u64;
        let out = limited(limits, || {
            let r = self.pull(rete, max_edges);
            fetched_here = guard::fetched_total();
            r
        });
        self.fetched = before.saturating_add(fetched_here);
        let chunk = out?;
        if let Some(c) = &chunk {
            self.emitted += c.len() as u64;
        }
        Ok(chunk)
    }

    fn pull(&mut self, rete: &Rete, max_edges: usize) -> Result<Option<EdgeChunk>, EdgeError> {
        let dict = rete.dictionary();
        let with_pred = self.spec.with_predicate;
        let mut chunk = EdgeChunk::default();
        while self.pattern < self.patterns.len() {
            let pattern = self.patterns[self.pattern];
            let want = max_edges - chunk.len();
            let (triples, next, done) =
                self.scope
                    .index(rete)
                    .scan_batch(pattern, self.cursor, want);
            for (s, p, o) in triples {
                if self.lit.contains(o) {
                    continue;
                }
                let (sn, on) = (dict.subject_node(s), dict.object_node(o));
                if sn >= self.nodes || on >= self.nodes {
                    return Err(EdgeError::Corrupt);
                }
                chunk.src.push(sn);
                chunk.dst.push(on);
                if with_pred {
                    chunk.pred.push(p);
                }
            }
            guard::rows_held_r(chunk.len())?;
            guard::result_rows(chunk.len())?;
            guard::poll_r()?;
            if done {
                self.pattern += 1;
                self.cursor = 0;
            } else {
                self.cursor = next;
            }
            if chunk.len() >= max_edges {
                break;
            }
        }
        if rete.index_incomplete() {
            return Err(EdgeError::Incomplete);
        }
        Ok((!chunk.is_empty()).then_some(chunk))
    }
}

// --- CSR -------------------------------------------------------------------

/// Which way a CSR's rows point.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Direction {
    /// A row per source, its targets in `indices`.
    #[default]
    Out,
    /// A row per target, its sources in `indices`.
    In,
}

/// Options of [`csr`].
#[derive(Debug, Clone, Copy, Default)]
pub struct CsrOpts {
    /// The id space of the rows and `indices`.
    pub ids: IdSpace,
    /// Which way the rows point.
    pub direction: Direction,
    /// Sort each row and drop repeated entries (parallel edges under different
    /// predicates, or the same triple in several graphs of a union): a simple
    /// graph. Costs a sort of each row; without it a row keeps the order the
    /// index gives.
    pub simple: bool,
}

/// A graph in compressed sparse row form.
#[derive(Debug, Clone, Default)]
pub struct Csr {
    /// The id space of the rows and `indices`.
    pub ids: IdSpace,
    /// Which way the rows point.
    pub direction: Direction,
    /// Row `i` is `indices[indptr[i]..indptr[i + 1]]`; `node_count + 1` entries.
    /// 64-bit: a graph may have more than 2^32 edges.
    pub indptr: Vec<u64>,
    /// The other end of each edge, grouped by row.
    pub indices: Vec<u32>,
    /// `Dense` only, as [`Edges::nodes`].
    pub nodes: Vec<u32>,
    /// How many nodes (rows).
    pub node_count: u32,
    /// The requested predicates the file does not have.
    pub missing_predicates: Vec<String>,
    /// Did the index give the rows in order, so that no sort or scatter was
    /// needed? True for a whole-graph scan or one predicate in the direction
    /// asked, on a file that stores the permutation (SPO and OSP for all
    /// predicates, PSO and POS for one); false when the edges were scattered
    /// by a counting sort, O(edges + nodes) with no comparison sort.
    pub rows_in_index_order: bool,
}

/// A graph in 64-bit compressed sparse row form: both `indptr` and `indices`
/// are 64-bit unsigned integers, matching zero-copy `arrow::UInt64Array`
/// construction in `icebug` (`GraphR`) and 64-bit GraphBLAS descriptors without
/// allocating an intermediate `Vec<u32>`.
#[derive(Debug, Clone, Default)]
pub struct Csr64 {
    /// The id space of the rows and `indices`.
    pub ids: IdSpace,
    /// Which way the rows point.
    pub direction: Direction,
    /// Row `i` is `indices[indptr[i]..indptr[i + 1]]`; `node_count + 1` entries.
    pub indptr: Vec<u64>,
    /// The other end of each edge as 64-bit unsigned integers, grouped by row.
    pub indices: Vec<u64>,
    /// `Dense` only (`Some(nodes)` where `nodes[dense id] = file node id`);
    /// `None` for `IdSpace::Dictionary`.
    pub nodes: Option<Vec<u32>>,
    /// How many nodes (rows).
    pub node_count: u32,
    /// The requested predicates the file does not have.
    pub missing_predicates: Vec<String>,
    /// Did the index (or `CSR_DATA`) give the rows in order without scatter?
    pub rows_in_index_order: bool,
}

struct RawCsr<I> {
    indptr: Vec<u64>,
    indices: Vec<I>,
    nodes: Option<Vec<u32>>,
    node_count: u32,
    missing_predicates: Vec<String>,
    rows_in_index_order: bool,
}

fn make_simple_in_place<I: CsrScalar>(indptr: &mut [u64], indices: &mut Vec<I>) {
    let n = indptr.len().saturating_sub(1);
    let mut w = 0usize;
    let mut start = 0usize;
    for i in 0..n {
        let end = indptr[i + 1] as usize;
        indices[start..end].sort_unstable();
        let row_start = w;
        let mut prev: Option<I> = None;
        for r in start..end {
            let v = indices[r];
            if prev != Some(v) {
                indices[w] = v;
                w += 1;
                prev = Some(v);
            }
        }
        start = end;
        indptr[i] = row_start as u64;
    }
    if !indptr.is_empty() {
        indptr[n] = w as u64;
    }
    indices.truncate(w);
}

fn transpose_raw<I: CsrScalar>(
    node_count: u32,
    indptr: &[u64],
    indices: &[I],
) -> (Vec<u64>, Vec<I>) {
    let n = node_count as usize;
    let mut out_ptr = vec![0u64; n + 1];
    for &c in indices {
        out_ptr[c.to_usize() + 1] += 1;
    }
    for i in 0..n {
        out_ptr[i + 1] += out_ptr[i];
    }
    let mut next: Vec<u64> = out_ptr[..n].to_vec();
    let mut out_idx = vec![I::default(); indices.len()];
    for r in 0..n {
        let r_val = I::from_u32(r as u32);
        for &c in &indices[indptr[r] as usize..indptr[r + 1] as usize] {
            let ci = c.to_usize();
            out_idx[next[ci] as usize] = r_val;
            next[ci] += 1;
        }
    }
    (out_ptr, out_idx)
}

fn is_row_ordered_scan(
    index: &GraphIndex,
    pattern: Pattern,
    order: Order,
) -> Option<IndexPermutation> {
    let perm = permutation_for(index, pattern, order);
    if !index.scan_is_ordered(perm, pattern) {
        return None;
    }
    let matches_lead = match (order, pattern.1.is_some()) {
        (Order::BySource, false) => perm == IndexPermutation::Spo,
        (Order::BySource, true) => perm == IndexPermutation::Pso,
        (Order::ByTarget, false) => perm == IndexPermutation::Osp,
        (Order::ByTarget, true) => perm == IndexPermutation::Pos,
        (Order::Any, _) => false,
    };
    matches_lead.then_some(perm)
}

fn build_csr_generic<I: CsrScalar>(
    rete: &Rete,
    spec: &EdgeSpec,
    opts: CsrOpts,
) -> Result<RawCsr<I>, EdgeError> {
    if spec.with_predicate {
        return Err(EdgeError::Unsupported("a CSR has no predicate column"));
    }
    limited(spec.limits, || {
        // Fast path 1: when `P_CSR` is present and covers this default-graph all-predicate
        // request, stream-fill `(indptr, indices)` directly from `CSR_DATA` pages with zero
        // intermediate `(src, dst)` vectors and zero varint tile scans.
        if spec.graph == GraphScope::Default && spec.predicates.is_empty() {
            if let Some(pcsr) = rete.paged_csr() {
                if opts.direction == Direction::Out || pcsr.has_reverse() {
                    let mut raw = match opts.ids {
                        IdSpace::Dense => {
                            let (indptr, indices, nodes) =
                                pcsr.fill_dense_in_scope::<I>(opts.direction)?;
                            let node_count = nodes.len() as u32;
                            RawCsr {
                                indptr,
                                indices,
                                nodes: Some(nodes),
                                node_count,
                                missing_predicates: Vec::new(),
                                rows_in_index_order: true,
                            }
                        }
                        IdSpace::Dictionary => {
                            let dict_nodes = rete.dictionary().node_count();
                            let (indptr, indices) =
                                pcsr.fill_dictionary_in_scope::<I>(opts.direction, dict_nodes)?;
                            RawCsr {
                                indptr,
                                indices,
                                nodes: None,
                                node_count: dict_nodes,
                                missing_predicates: Vec::new(),
                                rows_in_index_order: true,
                            }
                        }
                    };
                    if opts.simple {
                        make_simple_in_place(&mut raw.indptr, &mut raw.indices);
                    }
                    return Ok(raw);
                }
            }
        }

        let order = match opts.direction {
            Direction::Out => Order::BySource,
            Direction::In => Order::ByTarget,
        };
        let plan = plan(rete, spec)?;
        if plan.patterns.is_empty() {
            let n = match opts.ids {
                IdSpace::Dense => 0,
                IdSpace::Dictionary => plan.nodes,
            };
            return Ok(RawCsr {
                indptr: vec![0u64; n as usize + 1],
                indices: Vec::new(),
                nodes: (opts.ids == IdSpace::Dense).then(Vec::new),
                node_count: n,
                missing_predicates: plan.missing,
                rows_in_index_order: true,
            });
        }

        let scope = Scope::new(rete, &spec.graph);
        let index = scope.index(rete);

        // Fast path 2: even WITHOUT `P_CSR`, a single-pattern sorted `SPO`/`PSO` (Out) or
        // `OSP`/`POS` (In) scan streams in row order, so we build `(indptr, indices)` in a
        // single streaming pass without keeping `(e.src, e.dst)` alive alongside `(indptr, indices)`.
        if plan.patterns.len() == 1 && rete.dictionary().overlay.is_none() {
            let pattern = plan.patterns[0];
            if let Some(perm) = is_row_ordered_scan(index, pattern, order) {
                let dict = rete.dictionary();
                let mut seen = 0usize;
                guard::poll_r()?;
                let mut raw = match opts.ids {
                    IdSpace::Dictionary => {
                        let mut indptr = vec![0u64; plan.nodes as usize + 1];
                        let mut indices: Vec<I> = Vec::new();
                        let mut last_r = 0u32;
                        for (s, _p, o) in index.scan_iter_in(pattern, perm, None) {
                            seen += 1;
                            if seen & 0xFFF == 0 {
                                guard::poll_r()?;
                            }
                            if plan.lit.contains(o) {
                                continue;
                            }
                            let (sn, on) = (dict.subject_node(s), dict.object_node(o));
                            if sn >= plan.nodes || on >= plan.nodes {
                                return Err(EdgeError::Corrupt);
                            }
                            let (r, c) = match opts.direction {
                                Direction::Out => (sn, on),
                                Direction::In => (on, sn),
                            };
                            if r < last_r {
                                return Err(EdgeError::Corrupt);
                            }
                            last_r = r;
                            indptr[r as usize + 1] += 1;
                            indices.push(I::from_u32(c));
                            held(indices.len())?;
                        }
                        guard::poll_r()?;
                        if rete.index_incomplete() {
                            return Err(EdgeError::Incomplete);
                        }
                        guard::rows_held_r(indices.len())?;
                        guard::result_rows(indices.len())?;
                        for i in 0..plan.nodes as usize {
                            indptr[i + 1] += indptr[i];
                        }
                        RawCsr {
                            indptr,
                            indices,
                            nodes: None,
                            node_count: plan.nodes,
                            missing_predicates: plan.missing,
                            rows_in_index_order: true,
                        }
                    }
                    IdSpace::Dense => {
                        let mut set_b = NodeSetBuilder::new(plan.nodes);
                        let mut sparse_rows: Vec<(u32, u64)> = Vec::new();
                        let mut indices: Vec<I> = Vec::new();
                        for (s, _p, o) in index.scan_iter_in(pattern, perm, None) {
                            seen += 1;
                            if seen & 0xFFF == 0 {
                                guard::poll_r()?;
                            }
                            if plan.lit.contains(o) {
                                continue;
                            }
                            let (sn, on) = (dict.subject_node(s), dict.object_node(o));
                            if sn >= plan.nodes || on >= plan.nodes {
                                return Err(EdgeError::Corrupt);
                            }
                            set_b.insert(sn);
                            set_b.insert(on);
                            let (r, c) = match opts.direction {
                                Direction::Out => (sn, on),
                                Direction::In => (on, sn),
                            };
                            match sparse_rows.last_mut() {
                                Some((prev_r, deg)) if *prev_r == r => *deg += 1,
                                Some((prev_r, _)) if r < *prev_r => return Err(EdgeError::Corrupt),
                                _ => sparse_rows.push((r, 1)),
                            }
                            indices.push(I::from_u32(c));
                            held(indices.len())?;
                        }
                        guard::poll_r()?;
                        if rete.index_incomplete() {
                            return Err(EdgeError::Incomplete);
                        }
                        guard::rows_held_r(indices.len())?;
                        guard::result_rows(indices.len())?;
                        let set = set_b.build();
                        let n = set.len();
                        let mut indptr = vec![0u64; n as usize + 1];
                        for (file_r, deg) in sparse_rows {
                            let dense_r = set.rank(file_r).ok_or(EdgeError::Corrupt)? as usize;
                            indptr[dense_r + 1] = deg;
                        }
                        for i in 0..n as usize {
                            indptr[i + 1] += indptr[i];
                        }
                        for v in &mut indices {
                            let dense_c =
                                set.rank(v.to_usize() as u32).ok_or(EdgeError::Corrupt)?;
                            *v = I::from_u32(dense_c);
                        }
                        RawCsr {
                            indptr,
                            indices,
                            nodes: Some(set.nodes()),
                            node_count: n,
                            missing_predicates: plan.missing,
                            rows_in_index_order: true,
                        }
                    }
                };
                if opts.simple {
                    make_simple_in_place(&mut raw.indptr, &mut raw.indices);
                }
                return Ok(raw);
            }
        }

        // Fallback: scattered scan (multiple predicates, unordered union, or clustered SPO
        // without `P_CSR`), placed by linear counting sort.
        let e = collect(rete, spec, IdSpace::Dictionary, order)?;
        let mut sorted = true;
        let (rows, cols) = match opts.direction {
            Direction::Out => (&e.src, &e.dst),
            Direction::In => (&e.dst, &e.src),
        };
        let mut last = 0u32;
        for &r in rows {
            if r < last {
                sorted = false;
                break;
            }
            last = r;
        }
        let (n, map, set): (u32, Option<Vec<u32>>, Option<NodeSet>) = match opts.ids {
            IdSpace::Dictionary => (e.node_count, None, None),
            IdSpace::Dense => {
                let mut b = NodeSetBuilder::new(e.node_count);
                for (&s, &o) in e.src.iter().zip(&e.dst) {
                    b.insert(s);
                    b.insert(o);
                }
                let set = b.build();
                (set.len(), Some(set.nodes()), Some(set))
            }
        };
        let id = |v: u32| -> Result<u32, EdgeError> {
            match &set {
                Some(s) => s.rank(v).ok_or(EdgeError::Corrupt),
                None => Ok(v),
            }
        };
        let mut indptr = vec![0u64; n as usize + 1];
        for &r in rows {
            indptr[id(r)? as usize + 1] += 1;
        }
        for i in 0..n as usize {
            indptr[i + 1] += indptr[i];
        }
        let mut indices = vec![I::default(); cols.len()];
        if sorted {
            for (slot, &c) in indices.iter_mut().zip(cols) {
                *slot = I::from_u32(id(c)?);
            }
        } else {
            let mut next: Vec<u64> = indptr[..n as usize].to_vec();
            for (&r, &c) in rows.iter().zip(cols) {
                let r = id(r)? as usize;
                indices[next[r] as usize] = I::from_u32(id(c)?);
                next[r] += 1;
            }
        }
        drop(e);
        let mut raw = RawCsr {
            indptr,
            indices,
            nodes: map,
            node_count: n,
            missing_predicates: plan.missing,
            rows_in_index_order: sorted,
        };
        if opts.simple {
            make_simple_in_place(&mut raw.indptr, &mut raw.indices);
        }
        Ok(raw)
    })
}

/// The graph of `spec` as a CSR, built from `CSR_DATA` (when `P_CSR` is present)
/// or streamed from the sorted index without a comparison sort.
///
/// The scan comes in source order (`Out`) or target order (`In`) from the
/// permutation that stores it (SPO / PSO, OSP / POS): when it does, `(indptr, indices)`
/// are built in a streaming pass without holding intermediate `(src, dst)` arrays.
/// When it does not (several predicates, a union of graphs, a file without that
/// permutation, a clustered section), the edges are placed by a counting sort,
/// still linear. Predicates are not kept.
pub fn csr(rete: &Rete, spec: &EdgeSpec, opts: CsrOpts) -> Result<Csr, EdgeError> {
    let raw = build_csr_generic::<u32>(rete, spec, opts)?;
    Ok(Csr {
        ids: opts.ids,
        direction: opts.direction,
        indptr: raw.indptr,
        indices: raw.indices,
        nodes: raw.nodes.unwrap_or_default(),
        node_count: raw.node_count,
        missing_predicates: raw.missing_predicates,
        rows_in_index_order: raw.rows_in_index_order,
    })
}

/// The graph of `spec` as a 64-bit [`Csr64`] (`indptr: Vec<u64>`, `indices: Vec<u64>`),
/// streaming 64-bit neighbor indices directly from `CSR_DATA` or index tiles
/// without allocating a `Vec<u32>` first — ready for zero-copy `arrow::UInt64Array`
/// / `icebug` `GraphR` and 64-bit GraphBLAS ingestion.
pub fn csr_u64(rete: &Rete, spec: &EdgeSpec, opts: CsrOpts) -> Result<Csr64, EdgeError> {
    let raw = build_csr_generic::<u64>(rete, spec, opts)?;
    Ok(Csr64 {
        ids: opts.ids,
        direction: opts.direction,
        indptr: raw.indptr,
        indices: raw.indices,
        nodes: raw.nodes,
        node_count: raw.node_count,
        missing_predicates: raw.missing_predicates,
        rows_in_index_order: raw.rows_in_index_order,
    })
}

impl Csr {
    /// Sort every row and drop repeated entries, in place.
    pub fn make_simple(&mut self) {
        make_simple_in_place(&mut self.indptr, &mut self.indices);
    }

    /// The same graph with its rows the other way round, by a counting sort over
    /// the edges already in memory: no second scan of the file.
    pub fn transpose(&self) -> Csr {
        let (indptr, indices) = transpose_raw(self.node_count, &self.indptr, &self.indices);
        Csr {
            ids: self.ids,
            direction: match self.direction {
                Direction::Out => Direction::In,
                Direction::In => Direction::Out,
            },
            indptr,
            indices,
            nodes: self.nodes.clone(),
            node_count: self.node_count,
            missing_predicates: self.missing_predicates.clone(),
            rows_in_index_order: false,
        }
    }
}

impl Csr64 {
    /// Sort every row and drop repeated entries, in place.
    pub fn make_simple(&mut self) {
        make_simple_in_place(&mut self.indptr, &mut self.indices);
    }

    /// The same graph with its rows the other way round, by a counting sort over
    /// the edges already in memory: no second scan of the file.
    pub fn transpose(&self) -> Csr64 {
        let (indptr, indices) = transpose_raw(self.node_count, &self.indptr, &self.indices);
        Csr64 {
            ids: self.ids,
            direction: match self.direction {
                Direction::Out => Direction::In,
                Direction::In => Direction::Out,
            },
            indptr,
            indices,
            nodes: self.nodes.clone(),
            node_count: self.node_count,
            missing_predicates: self.missing_predicates.clone(),
            rows_in_index_order: false,
        }
    }
}

// --- from a query ------------------------------------------------------------

/// Node-id columns of a SELECT.
#[derive(Debug, Clone, Default)]
pub struct QueryEdges {
    /// The id space of the columns.
    pub ids: IdSpace,
    /// The projected variables, as asked (no `?`).
    pub vars: Vec<String>,
    /// One column per variable, equal length. [`NO_NODE`] marks a null cell
    /// under [`Nulls::Keep`].
    pub columns: Vec<Vec<u32>>,
    /// `Dense` only: `nodes[dense id] = the file's node id`.
    pub nodes: Vec<u32>,
    /// How many nodes the ids range over.
    pub node_count: u32,
    /// Rows the query had; with [`Nulls::Drop`] some may have been dropped.
    pub query_rows: usize,
    /// Null cells kept ([`Nulls::Keep`]) or rows dropped ([`Nulls::Drop`]).
    pub nulls: usize,
}

/// The node id of a solution value, or why it is not one.
fn val_node(dict: &Dictionary, lit: &LiteralObjects, val: &Option<Val>) -> Result<u32, NullReason> {
    match val {
        None => Err(NullReason::Unbound),
        Some(Val::Str(_)) => Err(NullReason::Computed),
        Some(Val::Id(i)) if *i < 0 => Err(NullReason::PredicateOnly),
        Some(Val::Id(i)) => {
            let node = u32::try_from(*i).map_err(|_| NullReason::Computed)?;
            if node >= dict.node_count() {
                return Err(NullReason::Computed);
            }
            if node_is_literal(dict, lit, node) {
                return Err(NullReason::Literal);
            }
            Ok(node)
        }
    }
}

/// Is the file's node `node` a literal? (Literals are object ids only.)
pub fn node_is_literal(dict: &Dictionary, lit: &LiteralObjects, node: u32) -> bool {
    let shared = dict.shared_count();
    if node < shared {
        return lit.contains(node + 1);
    }
    let su = dict.subject_only_count();
    if node < shared.saturating_add(su) {
        return false;
    }
    lit.contains(node - su + 1)
}

/// Run a SELECT and return its `vars` (default: all projected, in order) as
/// node-id columns, with no term decoded. The rows are held as ids by the query
/// engine already; this reads them where [`crate::SelectRows::page`] would
/// decode them.
///
/// A cell that is not a stored node (unbound, a literal, a computed value, a
/// term only used as a predicate) is handled as `nulls` says: an error naming the
/// row and variable (the default: a silent null in an adjacency list is a
/// silent bug), a [`NO_NODE`] sentinel, or the row dropped.
///
/// Budgets in `opts.limits` apply to the query. The result is held whole: for
/// a very large answer, page with `LIMIT`/`OFFSET` or use [`for_each_edge_chunk`].
pub fn query_edges(
    rete: &Rete,
    query: &str,
    opts: QueryOpts,
    vars: &[&str],
    nulls: Nulls,
    ids: IdSpace,
) -> Result<QueryEdges, EdgeError> {
    let rows = eval_select_rows(rete, query, opts)?;
    let (all, cells) = rows.raw();
    let names: Vec<String> = if vars.is_empty() {
        all.to_vec()
    } else {
        vars.iter()
            .map(|v| v.trim().trim_start_matches(['?', '$']).to_string())
            .collect()
    };
    let slots: Vec<usize> = names
        .iter()
        .map(|n| {
            all.iter()
                .position(|v| v == n)
                .ok_or_else(|| EdgeError::UnknownVariable(n.clone()))
        })
        .collect::<Result<_, _>>()?;
    let dict = rete.dictionary();
    let lit = dict.literal_objects().ok_or(EdgeError::NoLiteralInfo)?;
    let mut columns: Vec<Vec<u32>> = vec![Vec::with_capacity(cells.len()); slots.len()];
    let mut null_count = 0usize;
    let mut row_buf = vec![0u32; slots.len()];
    for (r, row) in cells.iter().enumerate() {
        let mut bad = false;
        for (k, &slot) in slots.iter().enumerate() {
            let cell = row.get(slot).unwrap_or(&None);
            match val_node(dict, &lit, cell) {
                Ok(n) => row_buf[k] = n,
                Err(reason) => match nulls {
                    Nulls::Error => {
                        return Err(EdgeError::NotANode {
                            row: r,
                            var: names[k].clone(),
                            reason,
                        })
                    }
                    Nulls::Keep => {
                        row_buf[k] = NO_NODE;
                        null_count += 1;
                    }
                    Nulls::Drop => {
                        bad = true;
                    }
                },
            }
        }
        if bad {
            null_count += 1;
            continue;
        }
        for (col, &v) in columns.iter_mut().zip(&row_buf) {
            col.push(v);
        }
    }
    if rete.index_incomplete() {
        return Err(EdgeError::Incomplete);
    }
    let mut out = QueryEdges {
        ids,
        vars: names,
        query_rows: cells.len(),
        nulls: null_count,
        node_count: dict.node_count(),
        ..QueryEdges::default()
    };
    if ids == IdSpace::Dense {
        let mut b = NodeSetBuilder::new(dict.node_count());
        for col in &columns {
            for &v in col {
                if v != NO_NODE {
                    b.insert(v);
                }
            }
        }
        let set = b.build();
        for col in &mut columns {
            for v in col.iter_mut() {
                if *v != NO_NODE {
                    *v = set.rank(*v).ok_or(EdgeError::Corrupt)?;
                }
            }
        }
        out.nodes = set.nodes();
        out.node_count = set.len();
    }
    out.columns = columns;
    Ok(out)
}

// --- decoding ----------------------------------------------------------------

/// The terms of these file node ids (`None` for an id the file does not have),
/// in order. Only the dictionary chunks the ids fall in are read, in coalesced
/// batches: on a remote file, the ids of a top-k result cost a few requests.
/// `limits` apply as to a query (`max_result_rows` bounds the ids).
pub fn node_terms(
    rete: &Rete,
    ids: &[u32],
    limits: QueryLimits,
) -> Result<Vec<Option<String>>, EdgeError> {
    limited(limits, || {
        guard::result_rows(ids.len())?;
        let dict = rete.dictionary();
        let mut out = Vec::with_capacity(ids.len());
        for batch in ids.chunks(1 << 16) {
            dict.prefetch_node_terms(batch);
            guard::poll_r()?;
            out.extend(batch.iter().map(|&id| dict.node_term(id)));
        }
        if rete.index_incomplete() {
            return Err(EdgeError::Incomplete);
        }
        Ok(out)
    })
}

/// The terms of these predicate ids (`1..=predicate_count`), `None` for an id
/// the file does not have.
pub fn predicate_terms(rete: &Rete, ids: &[u32]) -> Vec<Option<String>> {
    let dict = rete.dictionary();
    ids.iter().map(|&p| dict.predicate_term(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_node_set_ranks_across_word_boundaries() {
        let members = [0u32, 1, 63, 64, 65, 127, 128, 1000, 4095];
        let mut b = NodeSetBuilder::new(4096);
        for &m in &members {
            assert!(b.insert(m));
        }
        assert!(!b.insert(4096), "outside the universe");
        let set = b.build();
        assert_eq!(set.len(), members.len() as u32);
        assert_eq!(set.universe(), 4096);
        assert_eq!(set.nodes(), members);
        for (i, &m) in members.iter().enumerate() {
            assert_eq!(set.rank(m), Some(i as u32));
        }
        for gap in [2u32, 62, 66, 126, 129, 999, 4094, 4096, u32::MAX] {
            assert_eq!(set.rank(gap), None);
            assert!(!set.contains(gap));
        }
        let empty = NodeSetBuilder::new(0).build();
        assert!(empty.is_empty() && empty.nodes().is_empty());
    }

    #[test]
    fn making_a_csr_simple_sorts_rows_and_drops_repeats() {
        let mut c = Csr {
            indptr: vec![0, 4, 4, 7],
            indices: vec![2, 1, 2, 1, 0, 0, 1],
            node_count: 3,
            ..Csr::default()
        };
        c.make_simple();
        assert_eq!(c.indptr, [0, 2, 2, 4]);
        assert_eq!(c.indices, [1, 2, 0, 1]);
        let t = c.transpose();
        assert_eq!(t.direction, Direction::In);
        assert_eq!(t.indptr.len(), 4);
        assert_eq!(t.indices.len(), 4);
    }
}
