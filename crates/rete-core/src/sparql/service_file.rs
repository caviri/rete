//! `SERVICE <x> { … }` where `<x>` is a `.rete` file.
//!
//! The host's [`ServiceClient`](crate::ServiceClient) says whether an IRI is a
//! file ([`open_rete`](crate::ServiceClient::open_rete)). A file's block is
//! evaluated by that file's own engine, on this thread and inside this query,
//! so the reads it makes count against the query's [`crate::QueryLimits`].
//!
//! The two files have different dictionaries: ids mean nothing across them, so
//! rows cross as N-Triples term tokens and meet again as terms. The join of
//! an outer side with a block is one of two shapes:
//!
//! - **bound join**: the outer rows go to the file in batches as a `VALUES`
//!   join on the shared variables. The file's engine looks each term up in its
//!   own dictionary once and substitutes the ids into its patterns, so a term
//!   it does not hold matches nothing and no tile is read for it, and a held
//!   one reads the tiles that match. Only for a block that is one BGP (the
//!   only shape the engine pushes `VALUES` into).
//! - **block first**: the block is evaluated whole, once, and hash-joined.
//!   Any other block shape, and the case where the outer side would send more
//!   distinct tuples than the block is worth probing for.
//!
//! The choice is made in bytes: evaluating the block whole reads at least its
//! patterns' tiles ([`crate::bgp::bgp_scan_bytes`], from the tile directories,
//! no tile read); a bound lookup costs [`PROBE_BYTES_PER_PATTERN`] per pattern.
//! The outer side is pulled until it has sent `scan / probe` distinct tuples:
//! if it ends first the join is bound, otherwise the block is evaluated first.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use spargebra::algebra::GraphPattern;
use spargebra::term::{GroundTerm, Literal, NamedNode, Variable};
use spargebra::Query;

use super::eval::{bindings_to_rows, eval_plan_iter, possible_bound, query_ctx, RowIter};
use super::lower::lower_pattern;
use super::*;
use crate::index::GraphIndex;
use crate::row::{merge_rows, Ctx, Row, Val};

/// Most outer rows pulled to size the outer side against the block.
const PULL_CAP: usize = 1 << 18;
/// Bytes one bound lookup costs per pattern of the block, to a first
/// approximation: the tile that holds the term and the dictionary chunk that
/// resolves it.
const PROBE_BYTES_PER_PATTERN: u64 = 8 << 10;
/// Distinct outer tuples sent per remote evaluation.
const BATCH_TUPLES: usize = 256;
/// Outer rows read per batch at most (many rows repeat a tuple).
const BATCH_ROWS: usize = 4096;

/// How the joins of `SERVICE <file>` blocks on this thread were carried out
/// since the last [`take_join_stats`].
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct JoinStats {
    /// Remote evaluations of a block with a `VALUES` batch of outer rows.
    pub bound_batches: u32,
    /// Joins where the block was evaluated whole because the outer side was larger.
    pub block_first: u32,
    /// Joins where the block's shape (not one BGP) ruled out a bound join.
    pub not_pushable: u32,
}

/// Which join to take, for tests: the rule picks by bytes, and a small file's
/// tiles are never worth probing, so a test of the bound join has to ask.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForcedJoin {
    Auto,
    Bound,
    BlockFirst,
}

thread_local! {
    static FORCED: std::cell::Cell<ForcedJoin> = const { std::cell::Cell::new(ForcedJoin::Auto) };
    static STATS: std::cell::Cell<JoinStats> = std::cell::Cell::new(JoinStats::default());
}

fn count(f: impl FnOnce(&mut JoinStats)) {
    STATS.with(|s| {
        let mut v = s.get();
        f(&mut v);
        s.set(v);
    });
}

/// Run `f` with the `SERVICE <file>` join strategy forced on this thread.
#[doc(hidden)]
pub fn force_join<T>(mode: ForcedJoin, f: impl FnOnce() -> T) -> T {
    let prev = FORCED.with(|c| c.replace(mode));
    struct Restore(ForcedJoin);
    impl Drop for Restore {
        fn drop(&mut self) {
            FORCED.with(|c| c.set(self.0));
        }
    }
    let _restore = Restore(prev);
    f()
}

/// Read and reset this thread's [`JoinStats`] (what the tests assert on).
pub fn take_join_stats() -> JoinStats {
    STATS.with(|s| s.replace(JoinStats::default()))
}

/// What a `SERVICE` IRI is, as far as the host's client can tell.
pub(super) enum Target {
    Endpoint,
    File(Arc<Rete>),
    Failed(String),
}

pub(super) fn resolve(ctx: &Ctx, iri: &str) -> Target {
    let Some(client) = ctx.rete.service_client() else {
        return Target::Endpoint;
    };
    match client.open_rete(iri) {
        Ok(None) => Target::Endpoint,
        Ok(Some(r)) => Target::File(r),
        Err(e) if e.contains(iri) => Target::Failed(e),
        Err(e) => Target::Failed(format!("{iri}: {e}")),
    }
}

/// A short stable tag of an IRI, to keep one source's blank nodes apart.
fn scope_tag(iri: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in iri.bytes() {
        h = (h ^ u64::from(b)).wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Run `query` (a standalone SELECT) on the file and return its solutions as
/// term tokens, blank nodes renamed apart from this query's.
///
/// A nested `SERVICE` in the block is refused: the file's handle has no client.
/// A failed lazy read inside the file is a failure here, never fewer rows.
pub(super) fn run_block(remote: &Rete, iri: &str, query: &str) -> Result<Vec<Binding>, String> {
    // A transient failure of an earlier block must not poison this one.
    remote.reset_load_failures();
    let out = super::eval_query_inner(remote, query, QueryOpts::default());
    let nested = remote.take_service_error();
    if let Some(e) = nested {
        return Err(format!(
            "{iri}: a SERVICE inside a SERVICE on a file is not supported ({e})"
        ));
    }
    if remote.index_incomplete() {
        return Err(format!(
            "{iri}: a range request failed while reading the file; the answer would be incomplete"
        ));
    }
    match out {
        Ok(QueryOutput::Select(_, mut rows)) => {
            crate::guard::rows_held(rows.len());
            crate::service::isolate_blank_nodes(&mut rows, &scope_tag(iri));
            Ok(rows)
        }
        Ok(_) => Err(format!("{iri}: the block did not produce solutions")),
        Err(e) => Err(format!("{iri}: {e}")),
    }
}

/// An N-Triples token as a `VALUES` term; `None` for what `VALUES` cannot hold
/// (blank nodes, triple terms).
fn ground_term(token: &str) -> Option<GroundTerm> {
    use crate::terms;
    if let Some(iri) = terms::iri_content(token) {
        return NamedNode::new(iri).ok().map(GroundTerm::NamedNode);
    }
    if terms::is_literal(token) {
        let lex = terms::literal_lexical(token)?;
        let lang = terms::lang_tag(token)?;
        if !lang.is_empty() {
            return Literal::new_language_tagged_literal(lex, lang)
                .ok()
                .map(GroundTerm::Literal);
        }
        let dt = terms::literal_datatype(token)?;
        if dt == "http://www.w3.org/2001/XMLSchema#string" {
            return Some(GroundTerm::Literal(Literal::new_simple_literal(lex)));
        }
        return NamedNode::new(dt)
            .ok()
            .map(|d| GroundTerm::Literal(Literal::new_typed_literal(lex, d)));
    }
    None
}

/// Join `outer` with the `SERVICE` node `svc`, where `svc`'s IRI is a file.
///
/// `Ok` is the joined rows. `Err` means "not handled here, join as usual"; it
/// carries the outer rows already pulled to size the sides (to be replayed),
/// if any.
pub(super) fn join<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    outer: &'q Plan,
    svc: &'q Plan,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> Result<RowIter<'q>, Option<RowIter<'q>>> {
    let Plan::Service {
        silent,
        endpoint,
        block,
        scope,
        ..
    } = svc
    else {
        return Err(None);
    };
    let remote = match resolve(ctx, endpoint) {
        Target::Endpoint => return Err(None),
        Target::Failed(e) => {
            // A failed block under SILENT is the empty solution: the outer
            // rows pass through unchanged. Otherwise the query fails.
            if *silent {
                return Ok(eval_plan_iter(ctx, index, nf, outer));
            }
            ctx.rete.record_service_error(&e);
            return Ok(Box::new(std::iter::empty()));
        }
        Target::File(r) => r,
    };
    let possible = possible_bound(ctx, outer, ctx.slots.len());
    let shared: Vec<(String, usize)> = scope
        .iter()
        .filter_map(|v| {
            let s = ctx.slots.slot(v)?;
            possible[s].then(|| (v.clone(), s))
        })
        .collect();
    if shared.is_empty() {
        return Err(None);
    }
    let Ok(sel) = lower_pattern(&block.0) else {
        return Err(None);
    };
    let plain = sel.project.is_empty()
        && sel.group.is_none()
        && sel.extends.is_empty()
        && sel.order.is_empty()
        && sel.having.is_empty()
        && sel.limit.is_none()
        && sel.offset == 0
        && !sel.distinct;
    let patterns = match &sel.plan {
        Plan::Bgp(p) if plain && !p.is_empty() => p,
        _ => {
            count(|s| s.not_pushable += 1);
            return Err(None);
        }
    };
    // Bound join or block first, by bytes. Evaluating the block whole reads at
    // least what its patterns' tiles weigh (`scan`); a bound lookup costs a
    // tile or two per pattern plus the dictionary chunks of the terms
    // (`PROBE_BYTES_PER_PATTERN`, measured: 636 organisations looked up in a
    // 30 MB file with two patterns read 6.7 MB, where scanning both patterns
    // whole read 2.7 MB). So the outer side may send `scan / probe` distinct
    // tuples before the block is better evaluated whole. A constant the file
    // lacks makes the block empty (0 bytes: the block is "evaluated" at once).
    let scan = {
        let rctx = query_ctx(&remote, &sel);
        crate::bgp::bgp_scan_bytes(&rctx, remote.default_index(), patterns).unwrap_or(0)
    };
    let probe = PROBE_BYTES_PER_PATTERN * patterns.len() as u64;
    let budget = ((scan / probe.max(1)) as usize).saturating_add(1);
    if std::env::var_os("RETE_TRACE_SERVICE").is_some() {
        eprintln!("[service] {endpoint}: block scan {scan} B, {probe} B per outer tuple");
    }
    let forced = FORCED.with(std::cell::Cell::get);
    let cap = match forced {
        ForcedJoin::BlockFirst => 0,
        ForcedJoin::Bound => PULL_CAP,
        ForcedJoin::Auto => budget.min(PULL_CAP),
    };
    let mut it = eval_plan_iter(ctx, index, nf, outer);
    let mut head: Vec<Row> = Vec::new();
    let mut keys: HashSet<Key> = HashSet::new();
    let exhausted = loop {
        crate::guard::check();
        if keys.len() >= cap {
            break false;
        }
        match it.next() {
            Some(r) => {
                keys.insert(shared.iter().map(|(_, s)| r[*s].clone()).collect());
                head.push(r);
            }
            None => break true,
        }
    };
    let left: RowIter<'q> = Box::new(head.into_iter().chain(it));
    // Past the budget the outer side is larger than the block is worth probing
    // for. Past the pull cap with the budget still unspent, the outer side is
    // unknown: probe in batches, which holds nothing.
    if !exhausted
        && (forced == ForcedJoin::BlockFirst || (forced == ForcedJoin::Auto && budget <= PULL_CAP))
    {
        count(|s| s.block_first += 1);
        return Err(Some(left));
    }
    Ok(Box::new(BoundJoin {
        ctx,
        index,
        left,
        remote,
        iri: endpoint.clone(),
        shared,
        block: block.0.clone(),
        silent: *silent,
        optional,
        cond,
        cache: ExistsCache::new(),
        out: VecDeque::new(),
        done: false,
    }))
}

struct BoundJoin<'q> {
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    left: RowIter<'q>,
    remote: Arc<Rete>,
    iri: String,
    /// Block variables that the outer side may bind, with their slots.
    shared: Vec<(String, usize)>,
    block: Arc<GraphPattern>,
    silent: bool,
    optional: bool,
    cond: Option<&'q FExpr>,
    cache: ExistsCache,
    out: VecDeque<Row>,
    done: bool,
}

type Key = Vec<Option<Val>>;

impl BoundJoin<'_> {
    fn key_of(&self, row: &Row) -> Key {
        self.shared.iter().map(|(_, s)| row[*s].clone()).collect()
    }

    /// Does the row bind a shared variable to a blank node? Such a row cannot
    /// match: blank nodes of two files are two nodes.
    fn has_blank(&self, key: &Key) -> bool {
        key.iter().flatten().any(|v| {
            self.ctx
                .resolver
                .str_of(v)
                .is_some_and(|t| crate::terms::is_blank(&t))
        })
    }

    /// The block text: the block itself, or joined with a `VALUES` of the
    /// outer tuples over the shared variables bound in some of them.
    fn query_for(&self, tuples: &[Key]) -> (String, Vec<usize>) {
        let pushed: Vec<usize> = (0..self.shared.len())
            .filter(|&i| tuples.iter().any(|t| t[i].is_some()))
            .collect();
        let block = (*self.block).clone();
        let pattern = if pushed.is_empty() {
            block
        } else {
            let variables: Vec<Variable> = pushed
                .iter()
                .filter_map(|&i| Variable::new(&self.shared[i].0).ok())
                .collect();
            let bindings: Vec<Vec<Option<GroundTerm>>> = tuples
                .iter()
                .map(|t| {
                    pushed
                        .iter()
                        .map(|&i| {
                            let tok = self.ctx.resolver.str_of(t[i].as_ref()?)?;
                            ground_term(&tok)
                        })
                        .collect()
                })
                .collect();
            GraphPattern::Join {
                left: Box::new(GraphPattern::Values {
                    variables,
                    bindings,
                }),
                right: Box::new(block),
            }
        };
        let text = Query::Select {
            dataset: None,
            pattern,
            base_iri: None,
        }
        .to_string();
        (text, pushed)
    }

    fn batch(&mut self) {
        let mut rows: Vec<Row> = Vec::new();
        let mut keys: Vec<Key> = Vec::new();
        let mut seen: HashSet<Key> = HashSet::new();
        let mut tuples: Vec<Key> = Vec::new();
        while rows.len() < BATCH_ROWS && tuples.len() < BATCH_TUPLES {
            let Some(row) = self.left.next() else {
                self.done = true;
                break;
            };
            let key = self.key_of(&row);
            if !self.has_blank(&key) && seen.insert(key.clone()) {
                tuples.push(key.clone());
            }
            keys.push(key);
            rows.push(row);
        }
        crate::guard::check();
        if rows.is_empty() {
            return;
        }
        // The rows that can match: nothing is asked for the others.
        let sendable: Vec<Key> = tuples;
        let results: Vec<Row> = if sendable.is_empty() {
            Vec::new()
        } else {
            count(|s| s.bound_batches += 1);
            let (text, pushed) = self.query_for(&sendable);
            match run_block(&self.remote, &self.iri, &text) {
                Ok(b) => {
                    let _ = pushed;
                    bindings_to_rows(self.ctx, b)
                }
                Err(e) if self.silent => {
                    let _ = e;
                    vec![self.ctx.slots.empty_row()]
                }
                Err(e) => {
                    self.ctx.rete.record_service_error(&e);
                    self.done = true;
                    return;
                }
            }
        };
        // Index the results by the values of the shared variables.
        let slots: Vec<usize> = self.shared.iter().map(|(_, s)| *s).collect();
        let mut by_key: HashMap<Key, Vec<usize>> = HashMap::new();
        let mut loose: Vec<usize> = Vec::new();
        for (i, r) in results.iter().enumerate() {
            let k: Key = slots.iter().map(|&s| r[s].clone()).collect();
            if k.iter().all(Option::is_some) {
                by_key.entry(k).or_default().push(i);
            } else {
                loose.push(i);
            }
        }
        for (row, key) in rows.into_iter().zip(keys) {
            crate::guard::check();
            let mut matched = false;
            if !self.has_blank(&key) {
                let cands: Vec<usize> = if key.iter().all(Option::is_some) {
                    let mut c = by_key.get(&key).cloned().unwrap_or_default();
                    c.extend_from_slice(&loose);
                    c
                } else {
                    (0..results.len()).collect()
                };
                for ri in cands {
                    if let Some(m) = merge_rows(&row, &results[ri]) {
                        if self
                            .cond
                            .is_none_or(|f| f.boolean(self.ctx, self.index, &m, &mut self.cache))
                        {
                            matched = true;
                            self.out.push_back(m);
                        }
                    }
                }
            }
            if self.optional && !matched {
                self.out.push_back(row);
            }
        }
        crate::guard::rows_held(self.out.len());
    }
}

impl Iterator for BoundJoin<'_> {
    type Item = Row;

    fn next(&mut self) -> Option<Row> {
        loop {
            if let Some(r) = self.out.pop_front() {
                return Some(r);
            }
            if self.done {
                return None;
            }
            self.batch();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terms_become_values_terms() {
        assert!(matches!(
            ground_term("<http://ex/a>"),
            Some(GroundTerm::NamedNode(_))
        ));
        assert!(matches!(
            ground_term("\"x\"@en"),
            Some(GroundTerm::Literal(_))
        ));
        assert!(matches!(
            ground_term("\"1\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            Some(GroundTerm::Literal(_))
        ));
        assert!(ground_term("_:b0").is_none());
    }
}
