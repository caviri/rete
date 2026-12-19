//! `EXISTS` whose group reads the row it is asked about in an expression.
//!
//! An `EXISTS` group is evaluated once and its solutions kept: a row passes
//! when one of them is compatible with it (see `ExistsEntry`). That is the
//! answer SPARQL defines (§18.6: the group with the row's values put in for its
//! variables) as long as the group meets the row's variables in its patterns
//! only. An expression is different:
//!
//! ```sparql
//! SELECT ?x WHERE { ?x :v ?v FILTER NOT EXISTS { ?o :v ?w FILTER(?w > ?v) } }
//! ```
//!
//! The group never binds `?v`. Evaluated alone, `?w > ?v` is an error in every
//! one of its rows, the group has no solution at all, and `NOT EXISTS` kept
//! every `?x` whatever its `?v` (#551).
//!
//! [`Correlated`] finds such a group: an expression of it (a `FILTER`, a `BIND`,
//! an `OPTIONAL`'s condition, and every `EXISTS` nested in one) names a
//! variable that the patterns the expression ranges over do not always bind.
//! For a row that holds one of those variables the group is evaluated for that
//! row: below each such expression the row's values are joined in as a one-row
//! `VALUES`, so the expression sees them, and the patterns under it are looked
//! up with them (a `VALUES` joined to a basic graph pattern is a probe). The
//! first solution compatible with the row decides.
//!
//! The usual case is cheaper. In the query above the patterns under the `FILTER`
//! do not depend on the row at all: their solutions are evaluated once, and each
//! row runs the expression over them until one passes.
//!
//! Every other group, and every row that holds none of those variables, takes
//! the path it always took.

use std::collections::HashMap;
use std::sync::Arc;

use super::eval::{
    certain_bound, collect_expr_slots, collect_plan_slots, eval_plan_in, eval_plan_iter,
};
use super::*;
use crate::index::GraphIndex;
use crate::row::{compatible_rows, Ctx, Row, Slots, Val};

/// Answers kept, by the row's values in the group's variables. A query whose
/// rows all differ there gains nothing from more.
const SEEN_MAX: usize = 1 << 16;

/// An `EXISTS` group with an expression that reads past its own patterns.
pub(super) struct Correlated {
    /// The slots such expressions read.
    open: Vec<usize>,
    /// Every slot the group names: its answer for a row depends on these alone.
    named: Vec<usize>,
    seen: HashMap<Vec<Option<Val>>, bool>,
    /// The group is one `FILTER` over patterns that read nothing of the row.
    whole: Option<Whole>,
}

/// The patterns under a group's `FILTER`, when no expression of theirs reads
/// the row: evaluated once, for every row that binds none of their variables.
struct Whole {
    /// The slots the patterns name.
    slots: Vec<usize>,
    sols: Option<Arc<Vec<Row>>>,
    /// For an `EXISTS` inside the `FILTER` itself.
    cache: ExistsCache,
}

impl Correlated {
    /// `None` for a group whose expressions read only what its patterns bind.
    pub(super) fn new(ctx: &Ctx, plan: &Plan) -> Option<Self> {
        let mut open = vec![false; ctx.slots.len()];
        mark_open(ctx, plan, &mut open);
        let open: Vec<usize> = (0..open.len()).filter(|&i| open[i]).collect();
        if open.is_empty() {
            return None;
        }
        let mut names = Slots::new();
        collect_plan_slots(plan, &mut names);
        let whole = match plan {
            Plan::Filter(_, inner) => {
                let mut below = vec![false; ctx.slots.len()];
                mark_open(ctx, inner, &mut below);
                (!below.contains(&true)).then(|| {
                    let mut names = Slots::new();
                    collect_plan_slots(inner, &mut names);
                    Whole {
                        slots: slots_of(ctx, &names),
                        sols: None,
                        cache: ExistsCache::new(),
                    }
                })
            }
            _ => None,
        };
        Some(Self {
            open,
            named: slots_of(ctx, &names),
            seen: HashMap::new(),
            whole,
        })
    }

    /// Does `b` hold a value an expression of the group reads?
    pub(super) fn reads(&self, b: &Row) -> bool {
        self.open.iter().any(|&i| b[i].is_some())
    }

    /// Has the group a solution for row `b`?
    pub(super) fn exists(&mut self, ctx: &Ctx, index: &GraphIndex, plan: &Plan, b: &Row) -> bool {
        let key: Vec<Option<Val>> = self.named.iter().map(|&i| b[i].clone()).collect();
        if let Some(&found) = self.seen.get(&key) {
            return found;
        }
        let found = match (plan, self.whole.as_mut()) {
            // The row binds no variable of the patterns: each of their
            // solutions is compatible with it, and the expression decides.
            (Plan::Filter(e, inner), Some(w)) if !w.slots.iter().any(|&i| b[i].is_some()) => {
                let sols = w
                    .sols
                    .get_or_insert_with(|| Arc::new(eval_plan_in(ctx, index, None, inner)))
                    .clone();
                let mut row = b.clone();
                sols.iter().any(|s| {
                    for &i in &w.slots {
                        row[i].clone_from(&s[i]);
                    }
                    e.boolean(ctx, index, &row, &mut w.cache)
                })
            }
            _ => {
                let bound = bind(ctx, plan, b);
                // A value joined in comes back as the term it reads as, which
                // for a sealed literal the key opens is not the id it has in
                // the row: a solution may hold either.
                let other: Vec<(usize, Val)> = self
                    .named
                    .iter()
                    .filter_map(|&i| {
                        let have = b[i].as_ref()?;
                        let read = ctx.resolver.canon_term(&ctx.resolver.str_of(have)?);
                        (read != *have).then_some((i, read))
                    })
                    .collect();
                let agrees = |s: &Row| {
                    if other.is_empty() {
                        return compatible_rows(b, s);
                    }
                    b.iter().zip(s).enumerate().all(|(i, pair)| match pair {
                        (Some(x), Some(y)) => {
                            x == y || other.iter().any(|(j, o)| *j == i && o == y)
                        }
                        _ => true,
                    })
                };
                // Pulled until the first compatible row: no demand bound to
                // plan by, and not the full read a bulk fetch would be right for.
                let hint = ctx.limit_hint.replace(None);
                let exhaustive = ctx.exhaustive.replace(false);
                let found = eval_plan_iter(ctx, index, None, &bound).any(|s| agrees(&s));
                ctx.limit_hint.set(hint);
                ctx.exhaustive.set(exhaustive);
                found
            }
        };
        if self.seen.len() >= SEEN_MAX {
            self.seen.clear();
        }
        self.seen.insert(key, found);
        found
    }
}

/// The query's slots of the variables in `names`.
fn slots_of(ctx: &Ctx, names: &Slots) -> Vec<usize> {
    (0..names.len())
        .filter_map(|i| ctx.slots.slot(names.name(i)))
        .collect()
}

/// The slots `e` names, an `EXISTS` in it with every variable of its group.
fn expr_slots(ctx: &Ctx, e: &FExpr) -> Vec<usize> {
    let mut names = Slots::new();
    collect_expr_slots(e, &mut names);
    slots_of(ctx, &names)
}

/// Mark the slots an expression of `plan` names without the patterns it
/// ranges over always binding them.
fn mark_open(ctx: &Ctx, plan: &Plan, open: &mut [bool]) {
    let n = open.len();
    match plan {
        Plan::Filter(e, inner) | Plan::Extend(_, e, inner) => {
            mark_open(ctx, inner, open);
            let have = certain_bound(ctx, inner, n);
            for i in expr_slots(ctx, e) {
                open[i] |= !have[i];
            }
        }
        Plan::LeftJoin(l, r, cond) => {
            mark_open(ctx, l, open);
            mark_open(ctx, r, open);
            if let Some(e) = cond {
                let (left, right) = (certain_bound(ctx, l, n), certain_bound(ctx, r, n));
                for i in expr_slots(ctx, e) {
                    open[i] |= !left[i] && !right[i];
                }
            }
        }
        Plan::Join(l, r) | Plan::Union(l, r) | Plan::Minus(l, r) => {
            mark_open(ctx, l, open);
            mark_open(ctx, r, open);
        }
        Plan::Graph(_, inner) => mark_open(ctx, inner, open),
        // No expression of their own. A sub-select and a SERVICE block are
        // scopes of their own: what they do not project is not the row's.
        Plan::Bgp(_)
        | Plan::Path(..)
        | Plan::Values(..)
        | Plan::DistinctUnion { .. }
        | Plan::Subquery(_)
        | Plan::TextQuery(_)
        | Plan::VectorQuery(_)
        | Plan::SpatialQuery(_)
        | Plan::Service { .. } => {}
    }
}

/// `plan` for row `b`: below each expression that reads a value of `b` its
/// patterns do not always bind, the row's values are joined in.
fn bind(ctx: &Ctx, plan: &Plan, b: &Row) -> Plan {
    let n = b.len();
    let reads = |e: &FExpr, have: &[bool]| {
        expr_slots(ctx, e)
            .into_iter()
            .any(|i| !have[i] && b[i].is_some())
    };
    let both = |l: &Plan, r: &Plan| (Box::new(bind(ctx, l, b)), Box::new(bind(ctx, r, b)));
    match plan {
        Plan::Filter(e, inner) => {
            let mut below = bind(ctx, inner, b);
            if reads(e, &certain_bound(ctx, inner, n)) {
                below = with_row(ctx, plan, None, below, b);
            }
            Plan::Filter(e.clone(), Box::new(below))
        }
        Plan::Extend(var, e, inner) => {
            let mut below = bind(ctx, inner, b);
            if reads(e, &certain_bound(ctx, inner, n)) {
                // Not the variable the BIND makes: it is unbound until then,
                // and the row's value for it is checked on the solution.
                below = with_row(ctx, plan, Some(var), below, b);
            }
            Plan::Extend(var.clone(), e.clone(), Box::new(below))
        }
        Plan::LeftJoin(l, r, cond) => {
            let (mut left, right) = both(l, r);
            if let Some(e) = cond {
                let mut have = certain_bound(ctx, l, n);
                for (h, r) in have.iter_mut().zip(certain_bound(ctx, r, n)) {
                    *h |= r;
                }
                if reads(e, &have) {
                    left = Box::new(with_row(ctx, plan, None, *left, b));
                }
            }
            Plan::LeftJoin(left, right, cond.clone())
        }
        Plan::Join(l, r) => {
            let (l, r) = both(l, r);
            Plan::Join(l, r)
        }
        Plan::Union(l, r) => {
            let (l, r) = both(l, r);
            Plan::Union(l, r)
        }
        Plan::Minus(l, r) => {
            let (l, r) = both(l, r);
            Plan::Minus(l, r)
        }
        Plan::Graph(target, inner) => Plan::Graph(target.clone(), Box::new(bind(ctx, inner, b))),
        Plan::Bgp(_)
        | Plan::Path(..)
        | Plan::Values(..)
        | Plan::DistinctUnion { .. }
        | Plan::Subquery(_)
        | Plan::TextQuery(_)
        | Plan::VectorQuery(_)
        | Plan::SpatialQuery(_)
        | Plan::Service { .. } => plan.clone(),
    }
}

/// `below` joined with the values `b` holds for the variables `node` names
/// (all of them, not only the ones its expression reads: a pattern under it is
/// then looked up by them, and a solution that disagrees with the row on one
/// would not have counted anyway).
fn with_row(ctx: &Ctx, node: &Plan, skip: Option<&str>, below: Plan, b: &Row) -> Plan {
    let mut names = Slots::new();
    collect_plan_slots(node, &mut names);
    let (mut vars, mut row) = (Vec::new(), Vec::new());
    for i in 0..names.len() {
        let name = names.name(i);
        if skip == Some(name) {
            continue;
        }
        let Some(val) = ctx.slots.slot(name).and_then(|slot| b[slot].as_ref()) else {
            continue;
        };
        if let Some(term) = ctx.resolver.str_of(val) {
            vars.push(name.to_string());
            row.push(Some(term.to_string()));
        }
    }
    Plan::Join(Box::new(Plan::Values(vars, vec![row])), Box::new(below))
}
