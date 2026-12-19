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
//! The usual case is cheaper: the group is one `FILTER` over patterns, and only
//! the `FILTER` reads past them. The patterns are then evaluated once, as they
//! always were, and their solutions grouped by the values the rows share with
//! them (`?g` in "the largest `?v` of each `?g`"; nothing in the query above).
//! A row runs the expression over its group until one solution passes, starting
//! from the one that passed for the row before: with `?w > ?v` that is a large
//! `?w`, which passes for nearly every row. A pattern too large to load is
//! looked up with each row's values instead, by the rule of a plain `EXISTS`.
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

/// Solutions kept of a large pattern looked up per set of values: past this
/// many rows the sets start over.
const HELD_MAX: usize = 1 << 20;

/// An `EXISTS` group with an expression that reads past its own patterns.
pub(super) struct Correlated {
    /// The slots such expressions read.
    open: Vec<usize>,
    /// Every slot the group names: its answer for a row depends on these alone.
    named: Vec<usize>,
    seen: HashMap<Vec<Option<Val>>, bool>,
    /// The group is one `FILTER` over patterns that read nothing of the row.
    under: Option<Under>,
}

/// The patterns under a group's `FILTER`, when no expression of theirs reads
/// the row: their solutions for a row depend on the row's values in their own
/// variables alone.
struct Under {
    /// The slots the patterns name.
    slots: Vec<usize>,
    /// Decided by the first row asked about.
    how: Option<How>,
    /// For an `EXISTS` inside the `FILTER` itself.
    cache: ExistsCache,
}

enum How {
    Loaded(Loaded),
    Probed(Probed),
}

/// The patterns evaluated once, their solutions grouped by the values the rows
/// have for them.
struct Loaded {
    rows: Vec<Row>,
    /// The slots of the patterns the first row binds: what the groups are by.
    on: Vec<usize>,
    /// The solutions bound on all of `on`, by their values there, and the one
    /// the `FILTER` last passed on.
    groups: HashMap<Vec<Val>, (Vec<usize>, usize)>,
    /// The solutions that leave one of `on` unbound: candidates for every row.
    loose: Vec<usize>,
}

/// Solutions kept, and the one the `FILTER` last passed on.
type Kept = (Arc<Vec<Row>>, usize);

/// A large basic graph pattern, looked up with each set of values the rows
/// have for it (the rule of [`crate::bgp::CorrelatedProbe`]).
struct Probed {
    /// By the row's values in the patterns' slots: the solutions compatible
    /// with them.
    sols: HashMap<Vec<Option<Val>>, Kept>,
    /// Rows in `sols`, an entry counting as one.
    held: usize,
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
        let under = match plan {
            Plan::Filter(_, inner) => {
                let mut below = vec![false; ctx.slots.len()];
                mark_open(ctx, inner, &mut below);
                (!below.contains(&true)).then(|| {
                    let mut names = Slots::new();
                    collect_plan_slots(inner, &mut names);
                    Under {
                        slots: slots_of(ctx, &names),
                        how: None,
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
            under,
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
        let found = match (plan, self.under.as_mut()) {
            (Plan::Filter(e, inner), Some(u)) => u.passes(ctx, index, e, inner, b),
            _ => {
                // A value joined in goes through its term and back to the same
                // value (a sealed literal the key opens too: its text is
                // looked up as the value the file seals).
                let bound = bind(ctx, plan, b);
                // Pulled until the first compatible row: no demand bound to
                // plan by, and not the full read a bulk fetch would be right for.
                let hint = ctx.limit_hint.replace(None);
                let exhaustive = ctx.exhaustive.replace(false);
                let found =
                    eval_plan_iter(ctx, index, None, &bound).any(|s| compatible_rows(b, &s));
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

impl Under {
    /// Does the `FILTER` `e` pass on a solution of `inner` compatible with `b`?
    fn passes(&mut self, ctx: &Ctx, index: &GraphIndex, e: &FExpr, inner: &Plan, b: &Row) -> bool {
        let slots = &self.slots;
        let how = self.how.get_or_insert_with(|| {
            // A basic graph pattern is looked up per row when that is what a
            // plain EXISTS over it would do: large, and sharing a variable.
            let seed: Vec<bool> = b.iter().map(Option::is_some).collect();
            let probe = matches!(inner, Plan::Bgp(p)
                if crate::bgp::CorrelatedProbe::new(ctx, index, p, &seed).is_some());
            if probe {
                How::Probed(Probed {
                    sols: HashMap::new(),
                    held: 0,
                })
            } else {
                How::Loaded(Loaded::new(ctx, index, inner, slots, b))
            }
        });
        // A solution laid over the row is the row the expression is asked
        // about. It agrees with the row wherever both have a value: checked,
        // not assumed.
        let cache = &mut self.cache;
        let mut row = b.clone();
        let mut pass = |s: &Row| {
            // A stopped query (a limit, a cancel) ends here: its answer is
            // dropped whatever this returns.
            if crate::guard::check() {
                return true;
            }
            if !compatible_rows(b, s) {
                return false;
            }
            for &i in slots {
                row[i] = s[i].clone().or_else(|| b[i].clone());
            }
            e.boolean(ctx, index, &row, cache)
        };
        match how {
            How::Loaded(l) => l.any(slots, b, &mut pass),
            How::Probed(p) => p.any(ctx, index, inner, slots, b, &mut pass),
        }
    }
}

impl Loaded {
    fn new(ctx: &Ctx, index: &GraphIndex, inner: &Plan, slots: &[usize], b: &Row) -> Self {
        let rows = eval_plan_in(ctx, index, None, inner);
        let on: Vec<usize> = slots.iter().copied().filter(|&i| b[i].is_some()).collect();
        let mut groups: HashMap<Vec<Val>, (Vec<usize>, usize)> = HashMap::new();
        let mut loose = Vec::new();
        for (k, s) in rows.iter().enumerate() {
            if crate::guard::check() {
                break;
            }
            match on
                .iter()
                .map(|&i| s[i].clone())
                .collect::<Option<Vec<Val>>>()
            {
                Some(key) => groups.entry(key).or_default().0.push(k),
                None => loose.push(k),
            }
        }
        Self {
            rows,
            on,
            groups,
            loose,
        }
    }

    /// Does `pass` hold for a solution that can be compatible with `b`?
    fn any(&mut self, slots: &[usize], b: &Row, pass: &mut dyn FnMut(&Row) -> bool) -> bool {
        let rows = &self.rows;
        // A row that binds other slots of the patterns than the first row did
        // (an OPTIONAL outside the group): every solution is a candidate.
        if slots
            .iter()
            .any(|&i| b[i].is_some() != self.on.contains(&i))
        {
            return rows.iter().any(&mut *pass);
        }
        let key: Vec<Val> = self.on.iter().filter_map(|&i| b[i].clone()).collect();
        if let Some((group, at)) = self.groups.get_mut(&key) {
            let (n, start) = (group.len(), *at);
            let hit = (0..n)
                .map(|k| (start + k) % n)
                .find(|&k| pass(&rows[group[k]]));
            if let Some(k) = hit {
                *at = k;
                return true;
            }
        }
        self.loose.iter().any(|&k| pass(&rows[k]))
    }
}

impl Probed {
    /// Does `pass` hold for a solution of `inner` looked up with `b`'s values?
    fn any(
        &mut self,
        ctx: &Ctx,
        index: &GraphIndex,
        inner: &Plan,
        slots: &[usize],
        b: &Row,
        pass: &mut dyn FnMut(&Row) -> bool,
    ) -> bool {
        let key: Vec<Option<Val>> = slots.iter().map(|&i| b[i].clone()).collect();
        let (sols, start) = match self.sols.get(&key) {
            Some((sols, at)) => (sols.clone(), *at),
            None => {
                let bound = with_row(ctx, inner, None, inner.clone(), b);
                let rows = eval_plan_in(ctx, index, None, &bound);
                if self.held + rows.len() + 1 > HELD_MAX {
                    self.sols.clear();
                    self.held = 0;
                }
                self.held += rows.len() + 1;
                let sols = Arc::new(rows);
                self.sols.insert(key.clone(), (sols.clone(), 0));
                (sols, 0)
            }
        };
        let n = sols.len();
        let hit = (0..n).map(|k| (start + k) % n).find(|&k| pass(&sols[k]));
        if let (Some(k), Some(kept)) = (hit, self.sols.get_mut(&key)) {
            kept.1 = k;
        }
        hit.is_some()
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
