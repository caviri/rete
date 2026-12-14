//! A join whose right side is evaluated **from** the rows of the left side.
//!
//! `OPTIONAL { ?c :isPartOf ?p } OPTIONAL { ?p :title ?t }` joins the second
//! pattern to the rows of the first, where `?p` is bound only if the first
//! OPTIONAL matched. The right side was evaluated whole (every title in the
//! file) and hashed, because `?p` is not *certainly* bound on the left, and the
//! nested spelling `OPTIONAL { ?c :isPartOf ?p . OPTIONAL { ?p :title ?t } }`
//! was a right side that is not one BGP. On a 30 M-triple file that was 2 GB for
//! three rows.
//!
//! When the left side is small next to what the right side would read, each
//! left row is the seed of the right side's probes instead: its bound variables
//! become index constants ([`ProbeJoin`]), and the rows it finds are its
//! matches. A row that binds none of the variables the right side starts from
//! cannot be probed (it is compatible with every right row, and a probe would
//! scan the whole predicate for it); such a row is merged with the right side
//! evaluated whole, once, and only if there is one.
//!
//! The rows are the same multiset as the hash join's. What makes that hold:
//!
//! * a BGP seeded with a row is exactly the BGP's rows compatible with it;
//! * `a JOIN b` seeded with `s` is `b` seeded with each row of `a` seeded with `s`;
//! * `a OPTIONAL b` is that too, with the row itself where `b` finds nothing,
//!   but **only** when every variable of `b` the seed binds is certainly bound
//!   by `a`: otherwise `s` would narrow `b` to rows `a` alone would not have
//!   matched, and a row `a` leaves unmatched in the join is matched in the
//!   seeded one (and the other way round). Such a tree is not seeded.

use super::eval::{certain_bound, eval_plan_iter, possible_bound, RowIter};
use super::*;
use crate::bgp::{PatternTerm, ProbeJoin, ProbePlan, TriplePattern};
use crate::index::GraphIndex;
use crate::row::{merge_rows, Ctx, Row};
use std::sync::Arc;

/// The most left rows seeded (more would be thousands of probes), and over a
/// network the most before the one-pass scan is the cheaper read.
const SEED_MAX_ROWS: usize = 1 << 16;
const SEED_MAX_ROWS_REMOTE: usize = 1 << 12;

/// Rows that bind none of the right side's first variables, merged with the
/// right side evaluated whole: past this many the hash join does it better.
const MAX_UNCONNECTED: usize = 64;

/// The right side, compiled for seeding.
enum Node {
    /// A BGP whose constants are not all in the file: no rows.
    Empty,
    Probe(Arc<ProbePlan>),
    Join(Box<Node>, Box<Node>),
    Left(Box<Node>, Box<Node>),
}

/// Every BGP of a right side that is only BGPs, joins and OPTIONALs without a
/// condition.
fn leaves(plan: &Plan, out: &mut Vec<TriplePattern>) -> bool {
    match plan {
        Plan::Bgp(p) if !p.is_empty() => {
            out.extend(p.iter().cloned());
            true
        }
        Plan::Join(a, b) | Plan::LeftJoin(a, b, None) => leaves(a, out) && leaves(b, out),
        _ => false,
    }
}

fn bgp_slots(ctx: &Ctx, p: &[TriplePattern]) -> Vec<usize> {
    let mut v = Vec::new();
    for t in p.iter().flat_map(|t| [&t.s, &t.p, &t.o]) {
        if let PatternTerm::Var(name) = t {
            if let Some(i) = ctx.slots.slot(name) {
                if !v.contains(&i) {
                    v.push(i);
                }
            }
        }
    }
    v
}

fn plan_slots(ctx: &Ctx, plan: &Plan) -> Vec<usize> {
    let mut all = Vec::new();
    let mut ps = Vec::new();
    if leaves(plan, &mut ps) {
        all = bgp_slots(ctx, &ps);
    }
    all
}

struct Compiler<'a> {
    ctx: &'a Ctx<'a>,
    index: &'a GraphIndex,
    /// Slots the seed rows may bind.
    seed: Vec<bool>,
    /// The slots of the leftmost BGP, which a seed must bind one of.
    first: Option<Vec<usize>>,
    first_plan: Option<Arc<ProbePlan>>,
}

impl Compiler<'_> {
    /// `mask`: the slots certainly bound when `plan` runs; grown by what the
    /// plan binds for certain.
    ///
    /// `cset`: the slots the context the plan is seeded from may bind (the seed
    /// rows, and what the plans to its left bind).
    fn compile(&mut self, plan: &Plan, mask: &mut Vec<bool>, cset: &[bool]) -> Option<Node> {
        let n = mask.len();
        match plan {
            Plan::Bgp(p) if !p.is_empty() => {
                let slots = bgp_slots(self.ctx, p);
                if self.first.is_none() {
                    // Dynamic: each seed row is checked against these.
                    if !slots.iter().any(|&s| self.seed[s]) {
                        return None;
                    }
                    self.first = Some(slots.clone());
                } else if !slots.iter().any(|&s| mask[s]) {
                    // Not connected to what ran before it: a probe per row would
                    // scan the whole pattern for each.
                    return None;
                }
                let node = match ProbePlan::new(self.ctx, self.index, p, mask) {
                    Some(pp) => {
                        let pp = Arc::new(pp);
                        if self.first_plan.is_none() {
                            self.first_plan = Some(pp.clone());
                        }
                        Node::Probe(pp)
                    }
                    None => Node::Empty,
                };
                for s in slots {
                    mask[s] = true;
                }
                Some(node)
            }
            Plan::Join(a, b) => {
                let na = self.compile(a, mask, cset)?;
                let mut cb = cset.to_vec();
                for s in plan_slots(self.ctx, a) {
                    cb[s] = true;
                }
                let nb = self.compile(b, mask, &cb)?;
                Some(Node::Join(Box::new(na), Box::new(nb)))
            }
            Plan::LeftJoin(a, b, None) => {
                let na = self.compile(a, mask, cset)?;
                // `b` is seeded with the seed's bindings: only sound for the
                // variables `a` binds itself.
                let cert_a = certain_bound(self.ctx, a, n);
                for s in plan_slots(self.ctx, b) {
                    if cset[s] && !cert_a[s] {
                        return None;
                    }
                }
                let mut cb = cset.to_vec();
                for s in plan_slots(self.ctx, a) {
                    cb[s] = true;
                }
                let mut inner = mask.clone();
                let nb = self.compile(b, &mut inner, &cb)?;
                // What `b` binds is not certain after the OPTIONAL.
                Some(Node::Left(Box::new(na), Box::new(nb)))
            }
            _ => None,
        }
    }
}

fn eval<'q>(ctx: &'q Ctx<'q>, index: &'q GraphIndex, node: &Node, seed: &Row, out: &mut Vec<Row>) {
    match node {
        Node::Empty => {}
        Node::Probe(plan) => {
            let mut j = ProbeJoin::from_plan(ctx, index, plan, seed.clone());
            for r in &mut j {
                out.push(r);
                if out.len().is_multiple_of(1024) && crate::guard::rows_held(out.len()) {
                    break;
                }
            }
        }
        Node::Join(a, b) => {
            let mut mid = Vec::new();
            eval(ctx, index, a, seed, &mut mid);
            for r in &mid {
                if crate::guard::check() {
                    return;
                }
                eval(ctx, index, b, r, out);
            }
        }
        Node::Left(a, b) => {
            let mut mid = Vec::new();
            eval(ctx, index, a, seed, &mut mid);
            for r in mid {
                if crate::guard::check() {
                    return;
                }
                let before = out.len();
                eval(ctx, index, b, &r, out);
                if out.len() == before {
                    out.push(r);
                }
            }
        }
    }
}

struct SeededJoin<'q> {
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    right: &'q Plan,
    node: Node,
    first: Vec<usize>,
    left: std::vec::IntoIter<Row>,
    optional: bool,
    cond: Option<&'q FExpr>,
    cache: ExistsCache,
    whole: Option<Vec<Row>>,
    buf: std::vec::IntoIter<Row>,
    stopped: bool,
}

impl Iterator for SeededJoin<'_> {
    type Item = Row;

    fn next(&mut self) -> Option<Row> {
        loop {
            if let Some(r) = self.buf.next() {
                return Some(r);
            }
            if self.stopped {
                return None;
            }
            let l = self.left.next()?;
            if crate::guard::check() {
                self.stopped = true;
                return None;
            }
            let mut found: Vec<Row> = Vec::new();
            if self.first.iter().any(|&s| l[s].is_some()) {
                eval(self.ctx, self.index, &self.node, &l, &mut found);
            } else {
                let (ctx, index, nf, right) = (self.ctx, self.index, self.nf, self.right);
                let whole = self.whole.get_or_insert_with(|| {
                    crate::guard::collect_held(eval_plan_iter(ctx, index, nf, right))
                });
                found.extend(whole.iter().filter_map(|w| merge_rows(&l, w)));
            }
            if let Some(f) = self.cond {
                let (ctx, index) = (self.ctx, self.index);
                found.retain(|m| f.boolean(ctx, index, m, &mut self.cache));
            }
            if found.is_empty() && self.optional {
                found.push(l);
            }
            if crate::guard::rows_held(found.len()) {
                self.stopped = true;
            }
            self.buf = found.into_iter();
        }
    }
}

/// `l JOIN r` (or `l OPTIONAL r`) with `r` seeded by the rows of `l`, when `l`
/// is small next to what `r` reads. `Err` hands back the rows already pulled
/// from `l` (or `None` if none were) for the join the caller falls back to.
#[allow(clippy::too_many_arguments)]
pub(super) fn join<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    r: &'q Plan,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> Result<RowIter<'q>, Option<RowIter<'q>>> {
    let mut pats = Vec::new();
    if ctx.rete.index64().is_some() || !leaves(r, &mut pats) {
        return Err(None);
    }
    // What evaluating `r` whole reads, and how many seeds may probe instead.
    let Some(budget) =
        crate::bgp::bgp_total_estimate(ctx, index, &pats).and_then(crate::bgp::probe_row_budget)
    else {
        return Err(None);
    };
    let n = ctx.slots.len();
    let seed = possible_bound(ctx, l, n);
    let mut comp = Compiler {
        ctx,
        index,
        seed,
        first: None,
        first_plan: None,
    };
    let mut mask = certain_bound(ctx, l, n);
    let cset = comp.seed.clone();
    let Some(node) = comp.compile(r, &mut mask, &cset) else {
        return Err(None);
    };
    let first = comp.first.take().unwrap_or_default();
    let cap = budget.min(if index.is_remote() {
        SEED_MAX_ROWS_REMOTE
    } else {
        SEED_MAX_ROWS
    });
    let mut it = eval_plan_iter(ctx, index, nf, l);
    let mut head: Vec<Row> = Vec::new();
    loop {
        if head.len() > cap {
            return Err(Some(Box::new(head.into_iter().chain(it))));
        }
        match it.next() {
            Some(row) => head.push(row),
            None => break,
        }
    }
    let unconnected = head
        .iter()
        .filter(|row| !first.iter().any(|&s| row[s].is_some()))
        .count();
    if unconnected > MAX_UNCONNECTED {
        return Err(Some(Box::new(head.into_iter())));
    }
    let left: RowIter<'q> = Box::new(head.into_iter());
    let left = match &comp.first_plan {
        Some(fp) => crate::bgp::plan_windowed(ctx, index, fp, left),
        None => left,
    };
    let rows: Vec<Row> = crate::guard::collect_held(left);
    Ok(Box::new(SeededJoin {
        ctx,
        index,
        nf,
        right: r,
        node,
        first,
        left: rows.into_iter(),
        optional,
        cond,
        cache: ExistsCache::new(),
        whole: None,
        buf: Vec::new().into_iter(),
        stopped: false,
    }))
}
