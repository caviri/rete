//! Plan evaluation: turn a lowered [`Select`]/[`Plan`] into solution rows.
//!
//! Evaluation is a lazy pull pipeline (volcano model): every algebra node in
//! [`eval_plan_iter`] yields an iterator of integer slot [`Row`]s, so `LIMIT`,
//! `ASK` and `DISTINCT â€¦ LIMIT` propagate demand all the way down to the index
//! scan and stop early. Blocking points are only what the semantics force:
//! aggregation, ORDER BY (top-k when a LIMIT bounds it), and the *build* side
//! of hash joins / MINUS â€” their probe sides stream. Terms are resolved to
//! strings only at the projection boundary (late materialization). Aggregates,
//! expressions and property paths live in the sibling `aggregate`/`expr`/`path`
//! modules.

use super::aggregate::aggregate;
use super::expr::SortKey;
use super::path::{eval_path, matches_zero_length};
use super::*;
use crate::bgp::{
    bgp_exists, collect_pattern_slots, eval_bgp_rows, row_to_binding, BgpSolutions, Binding,
    PatternTerm, ProbeJoin, ProbePlan, TriplePattern,
};
use crate::file::Rete;
use crate::index::{GraphIndex, GraphIndexBuilder};
use crate::row::{bound_mask, merge_rows, Ctx, Row, Slots, Val};
use spargebra::term::{NamedNodePattern, TermPattern, TriplePattern as SpTriplePattern};

/// A lazily-evaluated stream of solution rows.
pub(super) type RowIter<'q> = Box<dyn Iterator<Item = Row> + 'q>;

/// The largest `limit_hint` for which joins switch from hash joins (scan every
/// pattern once) to index-nested-loop probing (probe per row). Above this, the
/// per-row probes would likely cost more than the one-pass scans they avoid.
const INLJ_MAX_HINT: usize = 4096;

/// The demand bound, when small enough to make index probing the better join
/// strategy.
fn inlj_hint(ctx: &Ctx) -> Option<usize> {
    ctx.limit_hint.get().filter(|&h| h <= INLJ_MAX_HINT)
}

/// Does the left plan certainly bind at least one variable that occurs in the
/// right BGP's patterns? Without a shared certain binding, per-row probing
/// degenerates to re-evaluating the whole BGP for every left row — strictly
/// worse than the hash join.
pub(super) fn shares_certain_var(ctx: &Ctx, patterns: &[TriplePattern], lcert: &[bool]) -> bool {
    patterns
        .iter()
        .flat_map(|p| [&p.s, &p.p, &p.o])
        .any(|t| match t {
            PatternTerm::Var(v) => ctx.slots.slot(v).is_some_and(|s| lcert[s]),
            PatternTerm::Const(_) => false,
        })
}

/// Build the per-query evaluation context: walk the whole query (plan,
/// EXISTS sub-plans, BIND targets, aggregates, projection) once and assign
/// every variable a slot.
pub(super) fn query_ctx<'a>(rete: &'a Rete, sel: &Select) -> Ctx<'a> {
    // Before anything resolves a constant: fault every dictionary chunk the
    // query's constants route to in one batch (lazy and ranged opens only).
    super::prefetch::prefetch_constants(rete, sel);
    let mut slots = Slots::new();
    collect_plan_slots(&sel.plan, &mut slots);
    for (var, e) in &sel.extends {
        collect_expr_slots(e, &mut slots);
        slots.add(var);
    }
    if let Some(g) = &sel.group {
        // Synthetic aggregate-over-expression columns: their expression's inputs
        // and the synthetic var itself both need slots (the var is also the Agg's
        // source var below, but add it explicitly so the dependency is local).
        for (var, e) in &g.pre {
            collect_expr_slots(e, &mut slots);
            slots.add(var);
        }
        for v in &g.by {
            slots.add(v);
        }
        for (res_var, agg) in &g.aggs {
            slots.add(res_var);
            match agg {
                Agg::CountStar { .. } => {}
                Agg::Count(v, _)
                | Agg::Sum(v)
                | Agg::Avg(v)
                | Agg::Min(v)
                | Agg::Max(v)
                | Agg::Sample(v)
                | Agg::GroupConcat(v, _, _) => {
                    slots.add(v);
                }
            }
        }
    }
    for h in &sel.having {
        collect_expr_slots(h, &mut slots);
    }
    for (e, _) in &sel.order {
        collect_expr_slots(e, &mut slots);
    }
    for v in &sel.project {
        slots.add(v);
    }
    Ctx::new(rete, slots)
}

pub(super) fn collect_plan_slots(plan: &Plan, slots: &mut Slots) {
    match plan {
        Plan::Bgp(patterns) => collect_pattern_slots(patterns, slots),
        Plan::Join(l, r) | Plan::Union(l, r) | Plan::Minus(l, r) => {
            collect_plan_slots(l, slots);
            collect_plan_slots(r, slots);
        }
        Plan::LeftJoin(l, r, cond) => {
            collect_plan_slots(l, slots);
            collect_plan_slots(r, slots);
            if let Some(e) = cond {
                collect_expr_slots(e, slots);
            }
        }
        Plan::Filter(e, inner) => {
            collect_expr_slots(e, slots);
            collect_plan_slots(inner, slots);
        }
        Plan::Extend(var, e, inner) => {
            slots.add(var);
            collect_expr_slots(e, slots);
            collect_plan_slots(inner, slots);
        }
        // Only the subquery's projected variables are visible to the outer
        // scope (SELECT * exposes everything the sub binds).
        Plan::Subquery(sub) => {
            if sub.project.is_empty() {
                collect_plan_slots(&sub.plan, slots);
                for (v, _) in &sub.extends {
                    slots.add(v);
                }
                if let Some(g) = &sub.group {
                    for v in &g.by {
                        slots.add(v);
                    }
                    for (rv, _) in &g.aggs {
                        slots.add(rv);
                    }
                }
            } else {
                for v in &sub.project {
                    slots.add(v);
                }
            }
        }
        Plan::Path(s, _, o) => {
            for t in [s, o] {
                if let PatternTerm::Var(v) = t {
                    slots.add(v);
                }
            }
        }
        Plan::Values(vars, _) => {
            for v in vars {
                slots.add(v);
            }
        }
        // A SERVICE block's solutions can bind any variable its pattern
        // mentions (`vars` over-approximates; unreturned ones stay unbound).
        Plan::Service { vars, .. } => {
            for v in vars {
                slots.add(v);
            }
        }
        Plan::TextQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                slots.add(v);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                slots.add(v);
            }
        }
        Plan::VectorQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                slots.add(v);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                slots.add(v);
            }
        }
        Plan::SpatialQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                slots.add(v);
            }
            for v in spec.geom_var.iter().chain(&spec.dist_var) {
                slots.add(v);
            }
        }
        Plan::Graph(target, inner) => {
            if let GraphTarget::Var(v) = target {
                slots.add(v);
            }
            collect_plan_slots(inner, slots);
        }
        // Only the output variables: a source's anonymous variables are never
        // bound, so they need no slot.
        Plan::DistinctUnion { vars, .. } => {
            for v in vars {
                slots.add(v);
            }
        }
    }
}

pub(super) fn collect_expr_slots(e: &FExpr, slots: &mut Slots) {
    match e {
        FExpr::Var(v) | FExpr::Bound(v) => {
            slots.add(v);
        }
        FExpr::Const(_) => {}
        FExpr::Arith(_, l, r)
        | FExpr::Compare(_, l, r)
        | FExpr::And(l, r)
        | FExpr::Or(l, r)
        | FExpr::SameTerm(l, r) => {
            collect_expr_slots(l, slots);
            collect_expr_slots(r, slots);
        }
        FExpr::Not(inner) => collect_expr_slots(inner, slots),
        FExpr::If(c, t, e) => {
            collect_expr_slots(c, slots);
            collect_expr_slots(t, slots);
            collect_expr_slots(e, slots);
        }
        FExpr::In(e, list) => {
            collect_expr_slots(e, slots);
            for x in list {
                collect_expr_slots(x, slots);
            }
        }
        FExpr::Func(_, args) | FExpr::Coalesce(args) => {
            for a in args {
                collect_expr_slots(a, slots);
            }
        }
        FExpr::Exists(plan) => collect_plan_slots(plan, slots),
    }
}

// --- static binding analysis -------------------------------------------------
//
// Streaming joins need their hash key before any left row arrives, so the key
// is the slots a plan *always* binds (`certain`) rather than the slots its
// materialized rows happen to bind. A maybe-bound shared slot simply isn't part
// of the bucket key â€” `merge_rows`/`minus_compatible` still verify it per
// candidate, so the result is unchanged; the bucket is just less selective for
// those (rare, OPTIONAL/UNION-shaped) rows.

/// Slots bound in **every** row the plan can yield.
pub(super) fn certain_bound(ctx: &Ctx, plan: &Plan, n: usize) -> Vec<bool> {
    let mut m = vec![false; n];
    mark_certain(ctx, plan, &mut m);
    m
}

fn mark_certain(ctx: &Ctx, plan: &Plan, m: &mut [bool]) {
    let mark_var = |v: &str, m: &mut [bool]| {
        if let Some(i) = ctx.slots.slot(v) {
            m[i] = true;
        }
    };
    match plan {
        Plan::Bgp(patterns) => {
            for p in patterns {
                for t in [&p.s, &p.p, &p.o] {
                    if let PatternTerm::Var(v) = t {
                        mark_var(v, m);
                    }
                }
            }
        }
        Plan::Path(s, _, o) => {
            for t in [s, o] {
                if let PatternTerm::Var(v) = t {
                    mark_var(v, m);
                }
            }
        }
        Plan::Values(vars, rows) => {
            for (vi, v) in vars.iter().enumerate() {
                if rows
                    .iter()
                    .all(|row| row.get(vi).is_some_and(Option::is_some))
                {
                    mark_var(v, m);
                }
            }
        }
        Plan::Filter(_, inner) => mark_certain(ctx, inner, m),
        // A BIND may error (leaving its var unbound), so it is *certain* only
        // when its expression cannot: `TRIPLE(…)` of terms the inner plan always
        // binds, which is how a quoted-triple pattern is joined with the plain
        // patterns that bind its parts (see `lower_bgp_built`). Otherwise only
        // the inner's certain slots carry through.
        Plan::Extend(v, expr, inner) => {
            mark_certain(ctx, inner, m);
            let inner_certain = certain_bound(ctx, inner, m.len());
            if cannot_fail(ctx, expr, &inner_certain) {
                if let Some(i) = ctx.slots.slot(v) {
                    m[i] = true;
                }
            }
        }
        // A subquery's projected (and aggregate/BIND result) variables are
        // reliably bound in each solution it yields.
        Plan::Subquery(sub) => {
            if sub.project.is_empty() {
                mark_certain(ctx, &sub.plan, m);
            } else {
                for v in &sub.project {
                    mark_var(v, m);
                }
            }
            for (v, _) in &sub.extends {
                mark_var(v, m);
            }
            if let Some(g) = &sub.group {
                for (rv, _) in &g.aggs {
                    mark_var(rv, m);
                }
                for v in &g.by {
                    mark_var(v, m);
                }
            }
        }
        Plan::Union(l, r) => {
            // Certain only when certain in *both* branches.
            let a = certain_bound(ctx, l, m.len());
            let b = certain_bound(ctx, r, m.len());
            for (i, slot) in m.iter_mut().enumerate() {
                *slot |= a[i] && b[i];
            }
        }
        Plan::Join(l, r) => {
            mark_certain(ctx, l, m);
            mark_certain(ctx, r, m);
        }
        Plan::LeftJoin(l, _, _) | Plan::Minus(l, _) => mark_certain(ctx, l, m),
        // A remote endpoint may leave any variable unbound (OPTIONAL inside the
        // block, a SILENT failure's empty solution) — nothing is certain.
        // The subject, score and literal are bound in every hit.
        Plan::TextQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                mark_var(v, m);
            }
        }
        Plan::VectorQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                mark_var(v, m);
            }
        }
        Plan::SpatialQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.geom_var.iter().chain(&spec.dist_var) {
                mark_var(v, m);
            }
        }
        Plan::Service { .. } => {}
        Plan::Graph(target, inner) => {
            if let GraphTarget::Var(v) = target {
                mark_var(v, m);
            }
            mark_certain(ctx, inner, m);
        }
        Plan::DistinctUnion { vars, .. } => {
            for v in vars {
                mark_var(v, m);
            }
        }
    }
}

/// Whether evaluating `expr` over a row that binds (at least) the `certain`
/// slots always yields a value: a constant, a variable certainly bound, or
/// `TRIPLE(…)` of such, which only joins three terms into a token.
fn cannot_fail(ctx: &Ctx, expr: &FExpr, certain: &[bool]) -> bool {
    match expr {
        FExpr::Const(_) => true,
        FExpr::Var(v) => ctx.slots.slot(v).is_some_and(|i| certain[i]),
        FExpr::Func(Builtin::QuotedToken, args) => {
            args.len() == 3 && args.iter().all(|a| cannot_fail(ctx, a, certain))
        }
        _ => false,
    }
}

/// Slots bound in **some** row the plan could yield (over-approximation: every
/// variable the plan mentions).
pub(super) fn possible_bound(ctx: &Ctx, plan: &Plan, n: usize) -> Vec<bool> {
    let mut m = vec![false; n];
    mark_possible(ctx, plan, &mut m);
    m
}

fn mark_possible(ctx: &Ctx, plan: &Plan, m: &mut [bool]) {
    let mark_var = |v: &str, m: &mut [bool]| {
        if let Some(i) = ctx.slots.slot(v) {
            m[i] = true;
        }
    };
    match plan {
        Plan::Bgp(patterns) => {
            for p in patterns {
                for t in [&p.s, &p.p, &p.o] {
                    if let PatternTerm::Var(v) = t {
                        mark_var(v, m);
                    }
                }
            }
        }
        Plan::Path(s, _, o) => {
            for t in [s, o] {
                if let PatternTerm::Var(v) = t {
                    mark_var(v, m);
                }
            }
        }
        Plan::Values(vars, _) => {
            for v in vars {
                mark_var(v, m);
            }
        }
        Plan::Filter(_, inner) => mark_possible(ctx, inner, m),
        Plan::Extend(var, _, inner) => {
            mark_var(var, m);
            mark_possible(ctx, inner, m);
        }
        Plan::Subquery(sub) => {
            if sub.project.is_empty() {
                mark_possible(ctx, &sub.plan, m);
            } else {
                for v in &sub.project {
                    mark_var(v, m);
                }
            }
            for (v, _) in &sub.extends {
                mark_var(v, m);
            }
            if let Some(g) = &sub.group {
                for (rv, _) in &g.aggs {
                    mark_var(rv, m);
                }
                for v in &g.by {
                    mark_var(v, m);
                }
            }
        }
        Plan::Union(l, r) | Plan::Join(l, r) | Plan::LeftJoin(l, r, _) => {
            mark_possible(ctx, l, m);
            mark_possible(ctx, r, m);
        }
        Plan::Minus(l, _) => mark_possible(ctx, l, m),
        Plan::TextQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                mark_var(v, m);
            }
        }
        Plan::VectorQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.score.iter().chain(&spec.literal) {
                mark_var(v, m);
            }
        }
        Plan::SpatialQuery(spec) => {
            if let PatternTerm::Var(v) = &spec.subject {
                mark_var(v, m);
            }
            for v in spec.geom_var.iter().chain(&spec.dist_var) {
                mark_var(v, m);
            }
        }
        Plan::Service { vars, .. } | Plan::DistinctUnion { vars, .. } => {
            for v in vars {
                mark_var(v, m);
            }
        }
        Plan::Graph(target, inner) => {
            if let GraphTarget::Var(v) = target {
                mark_var(v, m);
            }
            mark_possible(ctx, inner, m);
        }
    }
}

/// Evaluate an `ASK`: does the query have any solution? Streams and stops at the
/// first solution for the common shapes; defers to the full evaluator only where
/// a solution's existence depends on aggregation/HAVING/post-aggregate aliases.
pub(super) fn ask_solution(rete: &Rete, sel: &Select) -> bool {
    let ctx = query_ctx(rete, sel);
    // A grouped query always yields at least one group (so ASK over it hinges on
    // HAVING); BIND aliases may be referenced by HAVING. These need the full
    // aggregate path â€” fall back to materializing.
    if sel.group.is_some() || !sel.having.is_empty() || !sel.extends.is_empty() {
        return !raw_solutions_in(&ctx, sel).is_empty();
    }
    // ASK pulls exactly one solution â€” let joins probe instead of scan.
    ctx.limit_hint.set(Some(1));
    let mut merged = None;
    let active = active_index(rete, sel, &mut merged);
    plan_exists(&ctx, active, sel.from_named.as_deref(), &sel.plan)
}

/// Does `plan` have at least one solution against `index`? The single-pattern
/// BGP keeps its dedicated index probe; everything else pulls one row from the
/// lazy pipeline and stops.
fn plan_exists(ctx: &Ctx, index: &GraphIndex, nf: Option<&[String]>, plan: &Plan) -> bool {
    match plan {
        // The single-pattern probe is a direct index lookup; multi-pattern
        // BGPs go through the pipeline, which probes under ASK's demand bound.
        Plan::Bgp(patterns) if patterns.len() <= 1 => bgp_exists(ctx, index, patterns),
        Plan::Union(l, r) => plan_exists(ctx, index, nf, l) || plan_exists(ctx, index, nf, r),
        Plan::Values(_, rows) => !rows.is_empty(),
        _ => eval_plan_iter(ctx, index, nf, plan).next().is_some(),
    }
}

/// Raw solutions for a lowered pattern: plan + GROUP BY + aggregate aliases,
/// before projection/DISTINCT/slice (which are SELECT-specific). Returns the
/// evaluation context alongside the rows so callers can resolve terms.
pub(super) fn raw_solutions<'a>(rete: &'a Rete, sel: &Select) -> (Ctx<'a>, Vec<Row>) {
    let ctx = query_ctx(rete, sel);
    // ORDER BY, OFFSET and LIMIT sort and cut the *solutions*, before a
    // CONSTRUCT template or a DESCRIBE reads them. The SELECT pipeline does
    // exactly that (and stops the scan at the cut); without them the plan is
    // collected as it comes.
    let rows = if sel.limit.is_some() || sel.offset > 0 || !sel.order.is_empty() {
        select_rows(&ctx, sel)
    } else {
        raw_solutions_in(&ctx, sel)
    };
    (ctx, rows)
}

fn raw_solutions_in(ctx: &Ctx, sel: &Select) -> Vec<Row> {
    // Everything below collects/aggregates the plan iterator to exhaustion
    // (CONSTRUCT/DESCRIBE, grouped ASK) — lazy walks may fetch in bulk.
    ctx.exhaustive.set(true);
    // The active default graph: `FROM` makes it the union of named graphs.
    let mut merged = None;
    let active = active_index(ctx.rete, sel, &mut merged);
    let nf = sel.from_named.as_deref();

    let mut raw = match &sel.group {
        // Grouping runs directly on the integer rows â€” only group keys and the
        // values an aggregate needs are ever resolved.
        Some(g) => aggregate(ctx, active, eval_plan_iter(ctx, active, nf, &sel.plan), g),
        None => crate::guard::collect_held(eval_plan_iter(ctx, active, nf, &sel.plan)),
    };
    let mut cache = ExistsCache::new();
    for row in raw.iter_mut() {
        apply_extends_row(ctx, active, row, &sel.extends, &mut cache);
    }
    // HAVING runs on the aggregated (and aliased) rows.
    if !sel.having.is_empty() {
        let mut cache = ExistsCache::new();
        raw.retain(|b| {
            sel.having
                .iter()
                .all(|f| f.boolean(ctx, active, b, &mut cache))
        });
    }
    raw
}

/// Is `sub` a sub-select that only projects (and renames): no aggregate,
/// DISTINCT, ORDER BY, slice or dataset clause, so its solutions are its
/// pattern's, row for row, and a slice of the pattern is a slice of it?
pub(super) fn only_projects(sub: &Select) -> bool {
    sub.group.is_none()
        && !sub.distinct
        && sub.order.is_empty()
        && sub.having.is_empty()
        && sub.limit.is_none()
        && sub.offset == 0
        && sub.from.is_empty()
        && sub.from_named.is_none()
        && !sub.union_default
        && sub.extends.iter().all(|(_, e)| !expr_has_exists(e))
}

/// Apply BIND/alias assignments to one row (columns only â€” never drops rows).
/// An EXISTS in one is decided against `active` ([`FExpr::value_in`]).
fn apply_extends_row(
    ctx: &Ctx,
    active: &GraphIndex,
    row: &mut Row,
    extends: &[(String, FExpr)],
    cache: &mut ExistsCache,
) {
    for (var, expr) in extends.iter().rev() {
        if let Some(slot) = ctx.slots.slot(var) {
            if let Some(v) = expr.val_in(ctx, active, row, cache) {
                row[slot] = Some(v);
            }
        }
    }
}

/// The query's active default graph. No `FROM` → the file's default index. A
/// single `FROM <g>` borrows that graph's index as-is — no copy, so selecting
/// one large named graph costs nothing (rebuilding it into a fresh index is a
/// whole-graph materialization: an OOM at billion-triple scale). Only a
/// multi-graph `FROM` still merges triples into a temporary index, which
/// `merged` keeps alive for the borrow.
///
/// The opt-in union-default-graph mode ([`Select::union_default`]) applies only
/// when the query brings no `FROM` of its own: the active default graph becomes
/// the RDF merge of the file's default graph and every named graph. The common
/// converted-file shape — empty default graph, exactly one named graph — stays
/// a zero-copy borrow of that graph's index.
fn active_index<'a>(
    rete: &'a Rete,
    sel: &Select,
    merged: &'a mut Option<GraphIndex>,
) -> &'a GraphIndex {
    if let Some(gi) = borrowed_index(rete, &sel.from, sel.union_default) {
        return gi;
    }
    &*merged.insert(merged_index(rete, &sel.from, sel.union_default))
}

/// The active default graph when it is one of the file's own indexes, borrowed
/// as it is: `None` when it has to be built ([`merged_index`]). Shared with the
/// id-level edge projection ([`crate::edges`]), which scopes its scan the same
/// way a query does.
pub(crate) fn borrowed_index<'a>(
    rete: &'a Rete,
    from: &[String],
    union_default: bool,
) -> Option<&'a GraphIndex> {
    match from {
        [] if union_default => {
            // Counted, not listed: listing resolves every graph name.
            let named = rete.named_graph_count();
            if named == 0 {
                return Some(rete.default_index()); // no named graphs — union is the default graph
            }
            // Emptiness read off the SPO tile *directory* (already resident on
            // a lazy open) — no tile fetch, no materialization.
            if named == 1 && rete.default_index().stores_nothing() {
                if let Some((_, gi)) = rete.named_graph_at(0) {
                    return Some(gi);
                }
            }
            None
        }
        [] => Some(rete.default_index()),
        [g] => rete.graph_index(g),
        _ => None,
    }
}

/// The active default graph when [`borrowed_index`] has none: a quad index with
/// graph-last orders is streamed, anything else is merged into a new index.
pub(crate) fn merged_index(rete: &Rete, from: &[String], union_default: bool) -> GraphIndex {
    match from {
        [] if union_default => {
            // A quad index with graph-last orders is streamed, never merged.
            if let Some(u) = rete.union_default_index() {
                return u;
            }
            // Any other layout has no order to stream the union in: its
            // graphs are merged into one index, which reads them all.
            super::diag::union_materialized();
            merge_union_default(rete)
        }
        // A missing graph contributes nothing: an empty merge.
        _ => merge_graphs(rete, from),
    }
}

/// Build the RDF merge (union of triples) of the given named graphs as a single
/// index. All graphs share the dataset dictionary, so integer triples combine
/// directly. Missing graphs contribute nothing.
fn merge_graphs(rete: &Rete, graphs: &[String]) -> GraphIndex {
    let mut b = GraphIndexBuilder::new();
    for g in graphs {
        if let Some(gi) = rete.graph_index(g) {
            for t in gi.match_pattern((None, None, None)) {
                b.push(t);
            }
        }
    }
    b.build()
}

/// The union default graph: the RDF merge (set union — the index build dedups)
/// of the file's default graph and **every** named graph. Unlike `FROM`, the
/// file's own default graph is included: turning the toggle on must never make
/// default-graph triples vanish. On a lazily-opened file this materializes each
/// graph's index, so it is strictly an opt-in.
fn merge_union_default(rete: &Rete) -> GraphIndex {
    let mut b = GraphIndexBuilder::new();
    for t in rete.default_index().match_pattern((None, None, None)) {
        b.push(t);
    }
    // By ordinal, a small quad-index graph through a dropped view: the merge
    // already holds every triple, it need not hold an index per graph too.
    for i in 0..rete.named_graph_count() {
        let owned = rete.named_graph_transient(i);
        let gi = match &owned {
            Some(view) => view,
            None => match rete.named_graph_at(i) {
                Some((_, gi)) => gi,
                None => continue,
            },
        };
        for t in gi.match_pattern((None, None, None)) {
            b.push(t);
        }
    }
    b.build()
}

/// How many bytes of tiles a one-block query (`sel.plan` a single BGP) would
/// at least scan on its active graph, from the tile directory alone (see
/// [`crate::bgp::bgp_min_scan_bytes`]) — 0 when a constant is not in the file,
/// so nothing can match. `None` when there is no estimate to give: the plan is
/// not one BGP, or the dataset is a merge of several `FROM` graphs, which is
/// not built just to estimate.
pub(super) fn scan_estimate(rete: &Rete, sel: &Select) -> Option<u64> {
    let Plan::Bgp(patterns) = &sel.plan else {
        return None;
    };
    let index = match &sel.from[..] {
        [] if sel.union_default && rete.named_graph_count() > 0 => return None,
        [] => rete.default_index(),
        [g] => rete.graph_index(g)?,
        _ => return None,
    };
    let ctx = query_ctx(rete, sel);
    Some(crate::bgp::bgp_min_scan_bytes(&ctx, index, patterns).unwrap_or(0))
}

/// Instantiate a CONSTRUCT template against solutions (triples with any unbound
/// variable are dropped; the result is deduplicated).
pub(super) fn instantiate(
    ctx: &Ctx,
    template: &[SpTriplePattern],
    sols: &[Row],
) -> Vec<(String, String, String)> {
    let mut set = std::collections::BTreeSet::new();
    for b in sols {
        for tp in template {
            if let (Some(s), Some(p), Some(o)) = (
                inst_term(ctx, &tp.subject, b),
                inst_named(ctx, &tp.predicate, b),
                inst_term(ctx, &tp.object, b),
            ) {
                set.insert((s, p, o));
            }
        }
    }
    set.into_iter().collect()
}

fn row_var(ctx: &Ctx, name: &str, b: &Row) -> Option<String> {
    let slot = ctx.slots.slot(name)?;
    b[slot]
        .as_ref()
        .and_then(|v| ctx.resolver.str_of(v))
        .map(|t| t.to_string())
}

fn inst_term(ctx: &Ctx, t: &TermPattern, b: &Row) -> Option<String> {
    match t {
        TermPattern::NamedNode(n) => Some(n.to_string()),
        TermPattern::Literal(l) => Some(super::sparql12::dir_token(&l.to_string()).into_owned()),
        TermPattern::BlankNode(bn) => Some(bn.to_string()),
        TermPattern::Variable(v) => row_var(ctx, v.as_str(), b),
        // RDF-star: a quoted triple in a CONSTRUCT template instantiates
        // recursively (inner variables resolved from the row), yielding the
        // canonical `<< s p o >>` token — the same surface the ingest tokenizer
        // and oxrdf's Triple Display produce.
        TermPattern::Triple(tp) => {
            let s = inst_term(ctx, &tp.subject, b)?;
            let p = inst_named(ctx, &tp.predicate, b)?;
            let o = inst_term(ctx, &tp.object, b)?;
            Some(format!("<<{s} {p} {o}>>"))
        }
    }
}

fn inst_named(ctx: &Ctx, n: &NamedNodePattern, b: &Row) -> Option<String> {
    match n {
        NamedNodePattern::NamedNode(nn) => Some(nn.to_string()),
        NamedNodePattern::Variable(v) => row_var(ctx, v.as_str(), b),
    }
}

/// Run a lowered SELECT as a lazy modifier pipeline over the plan iterator:
/// extends â†’ HAVING â†’ ORDER BY (top-k under LIMIT) â†’ projection â†’ DISTINCT â†’
/// slice â†’ late materialization. Only ORDER BY and aggregation block; every
/// other stage streams, so the slice's demand reaches the index scan.
pub(super) fn run_select(rete: &Rete, sel: &Select) -> (Vec<String>, Vec<Binding>) {
    let ctx = query_ctx(rete, sel);
    // Rows that nothing blocks on (no aggregate, ORDER BY or HAVING) reach the
    // projection as the plan yields them: the dictionary batches that
    // canonicalize a variable predicate can fetch their terms too.
    if sel.order.is_empty()
        && sel.group.is_none()
        && sel.having.is_empty()
        && is_bare_scan(&sel.plan)
    {
        let mut slots = vec![false; ctx.slots.len()];
        if sel.project.is_empty() {
            slots.iter_mut().for_each(|s| *s = true);
        } else {
            for v in &sel.project {
                if let Some(i) = ctx.slots.slot(v) {
                    slots[i] = true;
                }
            }
        }
        let rows = sel
            .limit
            .map_or(usize::MAX, |l| l.saturating_add(sel.offset));
        *ctx.decode_ahead.borrow_mut() = Some((rows, slots));
    }
    let raw = select_rows(&ctx, sel);
    (sel.project.clone(), resolve_rows(&ctx, sel, raw))
}

/// A SELECT run to the id level: the projected variables, and every solution
/// row as dictionary ids (and computed strings) with nothing decoded yet.
/// ORDER BY has decoded its sort keys unless they sort as ids (a plain variable of an order-exact group of a 0x08 file), and nothing else has been decoded.
/// Decoding is [`crate::sparql::SelectRows::page`].
/// With a `sink`, the rows are also handed over as they surface
/// ([`super::RowSink`]).
pub(super) fn run_select_ids(
    rete: &Rete,
    sel: &Select,
    sink: Option<&mut dyn super::RowSink>,
) -> super::SelectRows {
    let ctx = query_ctx(rete, sel);
    // No decode-ahead: it exists for a LIMIT-bounded scan, and here nothing is
    // decoded until a page is asked for.
    let raw = select_rows_sink(&ctx, sel, sink);
    // The columns: the projection, or for `SELECT *` every variable some row
    // binds, in name order (the order of the JSON envelope of `SELECT *`).
    let (vars, cols): (Vec<String>, Vec<Option<usize>>) = if sel.project.is_empty() {
        let mut bound = vec![false; ctx.slots.len()];
        for r in &raw {
            for (i, v) in r.iter().enumerate() {
                bound[i] |= v.is_some();
            }
        }
        let mut named: Vec<(String, usize)> = (0..bound.len())
            .filter(|&i| bound[i])
            .map(|i| (ctx.slots.name(i).to_string(), i))
            .collect();
        named.sort();
        named.into_iter().map(|(n, i)| (n, Some(i))).unzip()
    } else {
        (
            sel.project.clone(),
            sel.project.iter().map(|v| ctx.slots.slot(v)).collect(),
        )
    };
    let rows = raw
        .into_iter()
        .map(|r| {
            cols.iter()
                .map(|c| c.and_then(|i| r[i].clone()))
                .collect::<Vec<Option<Val>>>()
        })
        .collect();
    super::SelectRows::new(vars, rows)
}

/// [`run_select`] up to, not including, term resolution: the projected,
/// sliced rows in `ctx`'s slot space. A subquery lands these in the outer
/// query directly — dictionary ids stay ids — instead of resolving every
/// value to a string and canonicalizing it back.
fn select_rows(ctx: &Ctx, sel: &Select) -> Vec<Row> {
    select_rows_sink(ctx, sel, None)
}

/// [`select_rows`], handing the rows to `sink` as they surface.
fn select_rows_sink(ctx: &Ctx, sel: &Select, sink: Option<&mut dyn super::RowSink>) -> Vec<Row> {
    let mut merged = None;
    let active = active_index(ctx.rete, sel, &mut merged);
    select_rows_on_sink(ctx, sel, active, sel.from_named.as_deref(), sink)
}

/// [`select_rows`] against a given active graph: the query's own dataset for a
/// top-level SELECT, and the **enclosing** active graph for a subquery. A
/// subquery has no dataset clause of its own (the grammar allows none), so it
/// sees whatever graph the surrounding pattern sees: inside `GRAPH <g> { … }`
/// that is `<g>`, under `FROM` the merge, under the union-default toggle the
/// union. Evaluating it on the file's default graph instead made
/// `GRAPH <g> { { SELECT … } }` read the wrong graph.
fn select_rows_on(ctx: &Ctx, sel: &Select, active: &GraphIndex, nf: Option<&[String]>) -> Vec<Row> {
    select_rows_on_sink(ctx, sel, active, nf, None)
}

/// [`select_rows_on`], handing the rows to `sink` as they surface.
fn select_rows_on_sink(
    ctx: &Ctx,
    sel: &Select,
    active: &GraphIndex,
    nf: Option<&[String]>,
    sink: Option<&mut dyn super::RowSink>,
) -> Vec<Row> {
    // A pure LIMIT/OFFSET (no ORDER BY/DISTINCT/aggregate/HAVING, which all
    // consume their input fully) bounds how many rows the pipeline will pull â€”
    // joins below may switch to index probing. BIND only adds columns.
    if sel.order.is_empty() && !sel.distinct && sel.group.is_none() && sel.having.is_empty() {
        ctx.limit_hint
            .set(sel.limit.map(|l| l.saturating_add(sel.offset)));
    }
    // The inverse guarantee: the modifier pipeline drains the plan iterator
    // COMPLETELY when there is no LIMIT, or when the LIMIT sits behind a
    // blocking stage — aggregation consumes everything, and ORDER BY (top-k
    // included) must see every row before the slice. NOT implied by
    // `limit_hint == None`: DISTINCT … LIMIT streams and stops early. Lazy
    // named-graph walks read in bulk under this flag, so it must never be a
    // guess.
    ctx.exhaustive
        .set(sel.limit.is_none() || sel.group.is_some() || !sel.order.is_empty());
    // A grouped query whose driving scan can be cut into slices is folded on
    // several threads (`par_agg`); what comes back is the group rows.
    let grouped = (ctx.rete.index64().is_none())
        .then(|| {
            sel.group
                .as_ref()
                .and_then(|g| super::par_agg::aggregate_shards(ctx, sel, active, nf, g))
        })
        .flatten();
    match grouped {
        Some(rows) => finish_select_rows(ctx, active, sel, Box::new(rows.into_iter()), true, sink),
        None => {
            let source = eval_plan_iter(ctx, active, nf, &sel.plan);
            finish_select_rows(ctx, active, sel, source, false, sink)
        }
    }
}

/// Apply a SELECT's solution modifiers â€” aggregation, BIND, HAVING, ORDER BY,
/// projection, DISTINCT, OFFSET/LIMIT â€” to already-evaluated plan rows, then
/// resolve the survivors. Split from [`run_select`] so the community-split
/// evaluator can feed it the *union* of per-community plan rows: modifiers
/// must run once, globally, for exact semantics.
fn finish_select<'a, 'q>(
    ctx: &'q Ctx<'a>,
    active: &'q GraphIndex,
    sel: &'q Select,
    source: RowIter<'q>,
) -> (Vec<String>, Vec<Binding>) {
    let raw = finish_select_rows(ctx, active, sel, source, false, None);
    (sel.project.clone(), resolve_rows(ctx, sel, raw))
}

/// [`finish_select`]'s modifier pipeline, ending at the sliced rows.
/// `grouped`: `source` is already the group rows (the aggregation ran on
/// several threads). `sink`: hand the rows over as they surface too.
fn finish_select_rows<'a, 'q>(
    ctx: &'q Ctx<'a>,
    active: &'q GraphIndex,
    sel: &'q Select,
    source: RowIter<'q>,
    grouped: bool,
    sink: Option<&mut dyn super::RowSink>,
) -> Vec<Row> {
    // Source rows: aggregation is blocking; everything else streams.
    let mut source: RowIter<'q> = match &sel.group {
        Some(g) if !grouped => Box::new(aggregate(ctx, active, source, g).into_iter()),
        _ => source,
    };

    // BIND/aliases add columns per row â€” streaming.
    if !sel.extends.is_empty() {
        let extends = &sel.extends;
        let mut cache = ExistsCache::new();
        source = Box::new(source.map(move |mut row| {
            apply_extends_row(ctx, active, &mut row, extends, &mut cache);
            row
        }));
    }

    // HAVING filters aggregated rows â€” streaming.
    if !sel.having.is_empty() {
        let having = &sel.having;
        let mut cache = ExistsCache::new();
        source = Box::new(
            source.filter(move |b| having.iter().all(|f| f.boolean(ctx, active, b, &mut cache))),
        );
    }

    // ORDER BY blocks, but with a LIMIT (and no DISTINCT, which would dedup
    // *after* the cut) only the top `offset + limit` rows are kept â€” O(nÂ·k)
    // bounded insertion instead of a full sort.
    if !sel.order.is_empty() {
        let sorted = match (sel.limit, sel.distinct) {
            (Some(limit), false) => top_k(
                ctx,
                active,
                source,
                &sel.order,
                sel.offset.saturating_add(limit),
            ),
            _ => sort_all(ctx, active, source, &sel.order),
        };
        source = Box::new(sorted.into_iter());
    }

    // Project to the requested slots (SELECT * keeps everything). Only DISTINCT
    // needs the materialized projected row (its identity is the projection);
    // otherwise the final conversion below reads the projected slots straight
    // off the raw row â€” no per-row clone.
    let proj_slots: Vec<usize> = sel
        .project
        .iter()
        .filter_map(|v| ctx.slots.slot(v))
        .collect();
    if !sel.project.is_empty() && sel.distinct {
        let ps = proj_slots.clone();
        source = Box::new(source.map(move |b| {
            let mut p = ctx.slots.empty_row();
            for &slot in &ps {
                p[slot] = b[slot].clone();
            }
            p
        }));
    }

    // DISTINCT dedups on the integer rows â€” streaming, so DISTINCT â€¦ LIMIT
    // stops the scan as soon as enough distinct rows have surfaced.
    if sel.distinct {
        let mut seen: std::collections::HashSet<Row> = std::collections::HashSet::new();
        source = Box::new(source.filter(move |row| {
            // A stopped query keeps nothing more (it may still be handed rows
            // already held, which would otherwise all land in the set).
            if crate::guard::stopped() {
                return false;
            }
            let new = seen.insert(row.clone());
            if new && seen.len().is_multiple_of(1024) && crate::guard::rows_held(seen.len()) {
                return false;
            }
            new
        }));
    }

    // Slice to the bounded result page first, then coalesce the dictionary
    // chunk faults for just those rows before resolving them — one batch of
    // (coalesced) range reads instead of one fetch per distinct output term,
    // which over a remote file is the difference between a few requests and
    // hundreds. Then resolve only the surviving rows' projected values.
    let sliced = source
        .skip(sel.offset)
        .take(sel.limit.unwrap_or(usize::MAX));
    match sink {
        // Aggregation and ORDER BY surface no row before they have seen them
        // all: there is nothing to hand over early.
        Some(sink) if sel.group.is_none() && sel.order.is_empty() => {
            stream_rows(ctx, sel, sliced, sink)
        }
        _ => crate::guard::collect_held(sliced),
    }
}

/// Past the rows a [`super::RowSink`] wants decoded, how many rows surface
/// between two questions to it (`due` reads the caller's clock).
const STREAM_COUNT_EVERY: usize = 256;

/// Collect the sliced rows as [`finish_select_rows`] does, handing them to
/// `sink` as they surface: the first `sink.wanted()` decoded, in batches that
/// at least double (1, 2, 4, … rows; a batch is one round of dictionary
/// reads, so a fast scan costs a handful of rounds) or that the sink says are
/// due (its clock: a slow scan shows each row when it comes), then the count
/// alone. The rows are the same, in the same order, as without a sink.
fn stream_rows(
    ctx: &Ctx,
    sel: &Select,
    rows: impl Iterator<Item = Row>,
    sink: &mut dyn super::RowSink,
) -> Vec<Row> {
    let wanted = sink.wanted();
    let mut out: Vec<Row> = Vec::new();
    // Rows handed over decoded, and for `SELECT *` the slots bound in them
    // (the batch's variables).
    let mut sent = 0;
    let mut bound = vec![false; ctx.slots.len()];
    for row in rows {
        out.push(row);
        let n = out.len();
        // The rows held here count against the row limit like any collected
        // relation ([`crate::guard::collect_held`]): this loop is the streamed
        // path's collect, and without the count a streamed query was the one
        // way past `max_rows_held`.
        if n.is_multiple_of(1024) && crate::guard::rows_held(n) {
            break;
        }
        let flush = if n <= wanted {
            n >= 2 * sent || sink.due()
        } else {
            n.is_multiple_of(STREAM_COUNT_EVERY) && sink.due()
        };
        if !flush {
            continue;
        }
        let end = n.min(wanted);
        let batch = out[sent..end].to_vec();
        for r in &batch {
            for (i, v) in r.iter().enumerate() {
                bound[i] |= v.is_some();
            }
        }
        let vars: Vec<String> = if sel.project.is_empty() {
            let mut named: Vec<String> = (0..bound.len())
                .filter(|&i| bound[i])
                .map(|i| ctx.slots.name(i).to_string())
                .collect();
            named.sort();
            named
        } else {
            sel.project.clone()
        };
        let decoded = if batch.is_empty() {
            Vec::new()
        } else {
            resolve_rows(ctx, sel, batch)
        };
        sink.rows(&vars, decoded, n);
        sent = end;
    }
    let _ = crate::guard::rows_held(out.len());
    out
}

/// Resolve a SELECT's sliced rows to named-term bindings: the projected
/// variables (every bound slot for `SELECT *`), with the dictionary chunks the
/// page needs faulted in one batch first.
fn resolve_rows(ctx: &Ctx, sel: &Select, raw: Vec<Row>) -> Vec<Binding> {
    let proj_slots: Vec<usize> = sel
        .project
        .iter()
        .filter_map(|v| ctx.slots.slot(v))
        .collect();
    if sel.project.is_empty() {
        ctx.resolver
            .prefetch(raw.iter().flat_map(|r| r.iter().filter_map(|v| v.as_ref())));
    } else {
        ctx.resolver.prefetch(
            raw.iter()
                .flat_map(|r| proj_slots.iter().filter_map(|&slot| r[slot].as_ref())),
        );
    }
    raw.into_iter()
        .map(|row| {
            if sel.project.is_empty() {
                row_to_binding(ctx, &row)
            } else {
                let mut b = Binding::new();
                for (v, &slot) in sel.project.iter().zip(&proj_slots) {
                    if let Some(val) = &row[slot] {
                        if let Some(t) = ctx.resolver.str_once(val) {
                            b.insert(v.clone(), t);
                        }
                    }
                }
                b
            }
        })
        .collect()
}

/// One community's subject membership: the VALUES rows that restrict a star's
/// subject variable to this community's members.
struct CommunityMembers {
    community: usize,
    subjects: usize,
    members: Vec<Vec<Option<String>>>,
}

/// Bookkeeping for a split evaluation: rows contributed per community across
/// every split star, and whether anything actually split.
#[derive(Default)]
struct SplitStats {
    rows_by_community: std::collections::BTreeMap<usize, usize>,
    split_any: bool,
}

/// Slots bound in **every** row â€” the safe hash-key candidates for row-level
/// joins ([`bound_mask`] is "bound in at least one").
fn all_bound_mask(rows: &[Row], n: usize) -> Vec<bool> {
    let mut m = vec![!rows.is_empty(); n];
    for r in rows {
        for (i, slot) in m.iter_mut().enumerate() {
            *slot &= r[i].is_some();
        }
    }
    m
}

/// Row-level hash join over already-materialized sides â€” the same semantics
/// as the engine's streaming `JoinIter`. Right rows are bucketed by the slots
/// bound in every row of both sides; `merge_rows` re-validates every shared
/// slot, so the key is only a pruning device. `optional = true` is a left
/// join: an unmatched left row is emitted unchanged, and `cond` (the
/// OPTIONAL's filter) decides which merges count as matches.
fn join_rows(
    ctx: &Ctx,
    active: &GraphIndex,
    left: Vec<Row>,
    right: Vec<Row>,
    optional: bool,
    cond: Option<&FExpr>,
) -> Vec<Row> {
    use std::collections::HashMap;
    if right.is_empty() {
        return if optional { left } else { Vec::new() };
    }
    let n = ctx.slots.len();
    let lmask = all_bound_mask(&left, n);
    let rmask = all_bound_mask(&right, n);
    let key: Vec<usize> = (0..n).filter(|&i| lmask[i] && rmask[i]).collect();
    let mut buckets: HashMap<Vec<Val>, Vec<usize>> = HashMap::new();
    let mut partial: Vec<usize> = Vec::new();
    for (i, row) in right.iter().enumerate() {
        if crate::guard::check() {
            break;
        }
        match key
            .iter()
            .map(|&s| row[s].clone())
            .collect::<Option<Vec<Val>>>()
        {
            Some(k) => buckets.entry(k).or_default().push(i),
            None => partial.push(i),
        }
    }
    let mut cache = ExistsCache::new();
    let mut out = Vec::new();
    for lb in left {
        let candidates: Vec<usize> = match key
            .iter()
            .map(|&s| lb[s].clone())
            .collect::<Option<Vec<Val>>>()
        {
            Some(k) => buckets
                .get(&k)
                .into_iter()
                .flatten()
                .chain(partial.iter())
                .copied()
                .collect(),
            None => (0..right.len()).collect(),
        };
        let mut matched = false;
        for i in candidates {
            if let Some(m) = merge_rows(&lb, &right[i]) {
                if cond.is_none_or(|f| f.boolean(ctx, active, &m, &mut cache)) {
                    matched = true;
                    out.push(m);
                }
            }
        }
        if optional && !matched {
            out.push(lb);
        }
    }
    out
}

/// Row-level `MINUS` over materialized sides, mirroring [`minus_iter`]'s
/// semantics: a left row is eliminated iff some right row shares at least one
/// bound slot and agrees on every shared slot.
fn minus_rows(ctx: &Ctx, left: Vec<Row>, right: Vec<Row>) -> Vec<Row> {
    use std::collections::HashMap;
    if right.is_empty() {
        return left;
    }
    let n = ctx.slots.len();
    let lmask = all_bound_mask(&left, n);
    let rmask = bound_mask(&right, n);
    let key: Vec<usize> = (0..n).filter(|&i| lmask[i] && rmask[i]).collect();
    let mut buckets: HashMap<Vec<Val>, Vec<usize>> = HashMap::new();
    let mut partial: Vec<usize> = Vec::new();
    for (i, row) in right.iter().enumerate() {
        if crate::guard::check() {
            break;
        }
        match key
            .iter()
            .map(|&s| row[s].clone())
            .collect::<Option<Vec<Val>>>()
        {
            Some(k) => buckets.entry(k).or_default().push(i),
            None => partial.push(i),
        }
    }
    left.into_iter()
        .filter(|lb| {
            let eliminated = match key
                .iter()
                .map(|&s| lb[s].clone())
                .collect::<Option<Vec<Val>>>()
            {
                Some(k) => {
                    buckets
                        .get(&k)
                        .is_some_and(|c| c.iter().any(|&i| minus_compatible(lb, &right[i])))
                        || partial.iter().any(|&i| minus_compatible(lb, &right[i]))
                }
                None => right.iter().any(|rb| minus_compatible(lb, rb)),
            };
            !eliminated
        })
        .collect()
}

/// Recursive split evaluation: **split where sound, evaluate globally where
/// not â€” always exact.**
///
/// The one place a community partition genuinely applies is a *subject star*:
/// a group of triple patterns sharing one variable subject. Tiles partition
/// triples by their subject's community, so a star's solutions partition by
/// the subject's community and pushing each community's members in as a
/// VALUES binding enumerates them all, exactly once, with index probes. A BGP
/// is decomposed into its stars (plus a constant-subject residue), each star
/// is split-evaluated, and the stars are recombined with a global hash join â€”
/// so multi-hop joins work and cross-community rows survive. FILTER / UNION /
/// OPTIONAL / MINUS recurse; anything with no subject partition (paths,
/// VALUES, GRAPH) evaluates globally inside the recursion, which is exact by
/// definition.
fn eval_split(
    ctx: &Ctx,
    active: &GraphIndex,
    plan: &Plan,
    parts: &[CommunityMembers],
    stats: &mut SplitStats,
) -> Vec<Row> {
    match plan {
        Plan::Bgp(pats) => {
            let mut groups: std::collections::BTreeMap<&str, Vec<TriplePattern>> =
                std::collections::BTreeMap::new();
            let mut residue: Vec<TriplePattern> = Vec::new();
            for p in pats {
                match &p.s {
                    PatternTerm::Var(v) => groups.entry(v.as_str()).or_default().push(p.clone()),
                    PatternTerm::Const(_) => residue.push(p.clone()),
                }
            }
            if groups.is_empty() {
                return eval_plan_in(ctx, active, None, plan);
            }
            stats.split_any = true;
            let mut pieces: Vec<Vec<Row>> = Vec::new();
            for (var, star) in &groups {
                let star_plan = Plan::Bgp(star.clone());
                let mut rows: Vec<Row> = Vec::new();
                for part in parts {
                    // VALUES pushdown probes the star per member, so only this
                    // community's solutions come back and the total work stays
                    // one pass over the star â€” not one pass per community.
                    let plan_c = Plan::Join(
                        Box::new(Plan::Values(vec![var.to_string()], part.members.clone())),
                        Box::new(star_plan.clone()),
                    );
                    let before = rows.len();
                    rows.extend(eval_plan_iter(ctx, active, None, &plan_c));
                    *stats.rows_by_community.entry(part.community).or_default() +=
                        rows.len() - before;
                }
                pieces.push(rows);
            }
            if !residue.is_empty() {
                pieces.push(eval_plan_in(ctx, active, None, &Plan::Bgp(residue)));
            }
            // Recombine the stars: global hash joins, smallest side first.
            pieces.sort_by_key(Vec::len);
            let mut acc = pieces.remove(0);
            for piece in pieces {
                acc = join_rows(ctx, active, acc, piece, false, None);
            }
            acc
        }
        Plan::Filter(e, inner) => {
            let rows = eval_split(ctx, active, inner, parts, stats);
            let mut cache = ExistsCache::new();
            rows.into_iter()
                .filter(|b| e.boolean(ctx, active, b, &mut cache))
                .collect()
        }
        Plan::Union(l, r) => {
            let mut rows = eval_split(ctx, active, l, parts, stats);
            rows.extend(eval_split(ctx, active, r, parts, stats));
            rows
        }
        Plan::Join(l, r) => {
            let lrows = eval_split(ctx, active, l, parts, stats);
            let rrows = eval_split(ctx, active, r, parts, stats);
            join_rows(ctx, active, lrows, rrows, false, None)
        }
        Plan::LeftJoin(l, r, cond) => {
            let lrows = eval_split(ctx, active, l, parts, stats);
            let rrows = eval_split(ctx, active, r, parts, stats);
            join_rows(ctx, active, lrows, rrows, true, cond.as_ref())
        }
        Plan::Minus(l, r) => {
            let lrows = eval_split(ctx, active, l, parts, stats);
            let rrows = eval_split(ctx, active, r, parts, stats);
            minus_rows(ctx, lrows, rrows)
        }
        // Paths, inline VALUES, GRAPH: no subject partition applies â€” these
        // evaluate globally inside the recursion (exact; the splittable parts
        // of the query still split around them).
        _ => eval_plan_in(ctx, active, None, plan),
    }
}

/// Evaluate a SELECT **per pyramid community where the partition is sound**,
/// recombine globally, and apply the solution modifiers once on the merged
/// rows â€” identical answers to [`run_select`], with per-community
/// contribution counts. See [`eval_split`] for the decomposition; refuses
/// only when *nothing* in the query splits (no BGP with a variable subject),
/// since the strategy would add nothing over a whole-index run.
pub(super) fn run_select_communities(
    rete: &Rete,
    sel: &Select,
    round: Option<usize>,
) -> Result<CommunitySelect, SparqlError> {
    if !sel.from.is_empty() || sel.from_named.is_some() {
        return Err(SparqlError::Unsupported(
            "community-split evaluation works on the default graph only (no FROM / FROM NAMED)",
        ));
    }

    // Partition subjects by pyramid community â€” the same dendrogram + round
    // policy the file build uses.
    let dict = rete.dictionary();
    let ids = rete.match_ids((None, None, None));
    let g = crate::pyramid::project_graph(dict, &ids);
    let dend = crate::pyramid::build_dendrogram(&g);
    let round = round.unwrap_or_else(|| {
        crate::tiling::choose_round_for_budget(dict, &ids, &dend, crate::file::DEFAULT_TILE_BUDGET)
    });
    let tiles = crate::tiling::tile_by_community(dict, &ids, &dend, round);
    let parts: Vec<CommunityMembers> = tiles
        .iter()
        .map(|tile| {
            let subjects: std::collections::BTreeSet<u32> =
                tile.triples.iter().map(|&(s, _, _)| s).collect();
            let members: Vec<Vec<Option<String>>> = subjects
                .iter()
                .filter_map(|&s| dict.subject_term(s))
                .map(|t| vec![Some(t)])
                .collect();
            CommunityMembers {
                community: tile.community,
                subjects: members.len(),
                members,
            }
        })
        .collect();

    let ctx = query_ctx(rete, sel);
    let active = rete.default_index();
    let mut stats = SplitStats::default();
    let all = eval_split(&ctx, active, &sel.plan, &parts, &mut stats);
    if !stats.split_any {
        return Err(SparqlError::Unsupported(
            "nothing to split: the query has no basic graph pattern with a variable subject â€” \
             run it with the whole-index strategy",
        ));
    }
    let partials: Vec<CommunityPartial> = parts
        .iter()
        .map(|p| CommunityPartial {
            community: p.community,
            subjects: p.subjects,
            rows: stats
                .rows_by_community
                .get(&p.community)
                .copied()
                .unwrap_or(0),
        })
        .collect();
    let (vars, rows) = finish_select(&ctx, active, sel, Box::new(all.into_iter()));
    Ok((vars, rows, partials))
}

/// Compare two decorated rows by the ORDER BY spec, with the arrival sequence
/// as the final tiebreak (= a stable sort's order).
fn cmp_keyed(
    ctx: &Ctx,
    order: &[(FExpr, bool)],
    a: &(Vec<SortKey>, usize, Row),
    b: &(Vec<SortKey>, usize, Row),
) -> std::cmp::Ordering {
    for (i, (_, desc)) in order.iter().enumerate() {
        let ord = a.0[i].cmp(&b.0[i], ctx);
        let ord = if *desc { ord.reverse() } else { ord };
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    a.1.cmp(&b.1)
}

/// Decorateâ€“sortâ€“undecorate: resolve each row's sort keys *once* (numeric value
/// pre-parsed) instead of re-evaluating them on every comparison.
/// One ORDER BY key of a row. A plain variable bound to a dictionary id the
/// file's term order covers is not decoded ([`SortKey::of_val`]); everything
/// else is evaluated and classified once, as it always was (an EXISTS against
/// `active`).
fn sort_key(
    ctx: &Ctx,
    active: &GraphIndex,
    e: &FExpr,
    row: &Row,
    cache: &mut ExistsCache,
) -> SortKey {
    match e.val_in(ctx, active, row, cache) {
        Some(val) => SortKey::of_val(ctx, &val),
        None => SortKey::Unbound,
    }
}

fn sort_all(ctx: &Ctx, active: &GraphIndex, rows: RowIter, order: &[(FExpr, bool)]) -> Vec<Row> {
    // (`sort_key` below: ids the dictionary order covers are not decoded.)
    let mut cache = ExistsCache::new();
    let mut keyed: Vec<(Vec<SortKey>, usize, Row)> =
        crate::guard::collect_held(rows.enumerate().map(|(seq, b)| {
            let keys = order
                .iter()
                .map(|(e, _)| sort_key(ctx, active, e, &b, &mut cache))
                .collect();
            (keys, seq, b)
        }));
    keyed.sort_by(|a, b| cmp_keyed(ctx, order, a, b));
    keyed.into_iter().map(|(_, _, b)| b).collect()
}

/// The first `k` rows of the stable sort order, via bounded insertion â€” O(nÂ·k)
/// worst case with k = LIMIT + OFFSET (small), instead of sorting all n rows.
fn top_k(
    ctx: &Ctx,
    active: &GraphIndex,
    rows: RowIter,
    order: &[(FExpr, bool)],
    k: usize,
) -> Vec<Row> {
    if k == 0 {
        return Vec::new();
    }
    let mut cache = ExistsCache::new();
    let mut top: Vec<(Vec<SortKey>, usize, Row)> = Vec::with_capacity(k + 1);
    for (seq, b) in rows.enumerate() {
        let keys: Vec<SortKey> = order
            .iter()
            .map(|(e, _)| sort_key(ctx, active, e, &b, &mut cache))
            .collect();
        let entry = (keys, seq, b);
        if top.len() >= k && cmp_keyed(ctx, order, &entry, &top[k - 1]) != std::cmp::Ordering::Less
        {
            continue;
        }
        let pos = top
            .partition_point(|e| cmp_keyed(ctx, order, e, &entry) != std::cmp::Ordering::Greater);
        top.insert(pos, entry);
        top.truncate(k);
    }
    top.into_iter().map(|(_, _, b)| b).collect()
}

/// Inline `VALUES` rows as slot rows (tokens canonicalized to dictionary ids
/// where they exist, so they join exactly like scanned values).
fn values_rows(ctx: &Ctx, vars: &[String], rows: &[Vec<Option<String>>]) -> Vec<Row> {
    let slots: Vec<Option<usize>> = vars.iter().map(|v| ctx.slots.slot(v)).collect();
    rows.iter()
        .map(|row| {
            let mut r = ctx.slots.empty_row();
            for (slot, val) in slots.iter().zip(row.iter()) {
                if let (Some(i), Some(t)) = (slot, val) {
                    r[*i] = Some(ctx.resolver.canon_term(t));
                }
            }
            r
        })
        .collect()
}

/// Evaluate a plan eagerly to a row vector (used by EXISTS, whose solutions are
/// cached and probed repeatedly). The demand bound is suspended â€” this consumes
/// everything, so hash joins beat per-row probing here.
pub(crate) fn eval_plan_in(
    ctx: &Ctx,
    index: &GraphIndex,
    named_filter: Option<&[String]>,
    plan: &Plan,
) -> Vec<Row> {
    let saved = ctx.limit_hint.replace(None);
    // `collect` IS full consumption — the exhaustive guarantee holds here by
    // construction, whatever the surrounding query's shape.
    let saved_exhaustive = ctx.exhaustive.replace(true);
    let rows = crate::guard::collect_held(eval_plan_iter(ctx, index, named_filter, plan));
    ctx.limit_hint.set(saved);
    ctx.exhaustive.set(saved_exhaustive);
    rows
}

/// Lazily evaluate a plan against a specific graph `index` (the active graph).
/// `named_filter` (from `FROM NAMED`) restricts which graphs `GRAPH` may see.
pub(crate) fn eval_plan_iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    named_filter: Option<&'q [String]>,
    plan: &'q Plan,
) -> RowIter<'q> {
    // A named graph is visible unless FROM NAMED excludes it.
    let visible = move |name: &str| named_filter.is_none_or(|f| f.iter().any(|g| g == name));
    // A shard of a grouped query run on several threads (`par_agg`): a
    // sub-plan that could not be split belongs to shard 0 alone.
    let node = plan as *const Plan as usize;
    if ctx.shard.skips(node) {
        return Box::new(std::iter::empty());
    }
    match plan {
        Plan::Bgp(patterns) => {
            if let Some(part) = ctx.shard.part_for(node) {
                if let Some(rows) = crate::bgp::shard_bgp_rows(ctx, index, patterns, part) {
                    return rows;
                }
                // A pattern that cannot be sliced (too small, or two large
                // patterns merge-joined) runs whole in shard 0 alone.
                // (The measuring pass builds nothing for it either.)
                if ctx.shard.whole_in_first(part) || ctx.shard.measuring() {
                    return Box::new(std::iter::empty());
                }
            }
            // Under a small demand bound, probe the join pattern-by-pattern
            // through the index instead of scanning every pattern once.
            if ctx.rete.index64().is_none() && inlj_hint(ctx).is_some() && patterns.len() >= 2 {
                return match ProbeJoin::new(ctx, index, patterns) {
                    Some(pj) => Box::new(pj),
                    None => Box::new(std::iter::empty()),
                };
            }
            Box::new(BgpSolutions::new(ctx, index, patterns))
        }
        Plan::Path(subj, spec, obj) => Box::new(eval_path(ctx, index, subj, spec, obj).into_iter()),
        Plan::Values(vars, rows) => Box::new(values_rows(ctx, vars, rows).into_iter()),
        Plan::Filter(expr, inner) => {
            if let Some(rows) =
                super::spatial_query::filter_pushdown(ctx, index, named_filter, expr, inner)
            {
                return rows;
            }
            // A required CONTAINS over a text-indexed graph: bound the scan
            // through the TEXT_INDEX instead of streaming every literal (the
            // difference between seconds and never on a remote label scan).
            if let Some(rows) = text_contains_pushdown(ctx, index, named_filter, expr, inner) {
                return rows;
            }
            // `<< <s> <p> ?o >> <q> ?x`: the quoted triples that start with
            // `<s> <p>` are one run of ids, looked up once, instead of every
            // `<q>` triple read and filtered.
            if let Some(rows) = quoted_prefix_pushdown(ctx, index, named_filter, expr, inner) {
                return rows;
            }
            // `(?s, <bound_p>, ?v)` + `FILTER(?v > C)` / `>=` / `<` / `<=` / `=`:
            // prune `VALUES_LEAVES` value zone maps and stream only matching
            // `VALUES_DATA` blocks (`--typed-values`, `P_VALUES`).
            if let Some(rows) = typed_values_pushdown(ctx, index, named_filter, expr, inner) {
                return rows;
            }
            scan_filter(ctx, index, named_filter, expr, inner)
        }
        // A nested SELECT: evaluate it independently, then surface each of its
        // projected solutions as an outer row (only the projected vars are set).
        //
        // The subquery runs in its own slot space; its rows move across by
        // variable name, values untouched. Both sides share one dictionary and
        // hold canonical values, so this is exactly the string round trip it
        // replaces (resolve every value, canonicalize it back) without paying
        // for it: a five-million-row `{ SELECT ?s WHERE { ?s a :Software } }`
        // held every subject IRI as a string to do that.
        Plan::Subquery(sub) => {
            let sub_ctx = query_ctx(ctx.rete, sub);
            // A shard of a grouped query run on several threads: a sub-select
            // that only projects may hold the driving scan, so its context
            // evaluates the same shard and reports what it reached. The
            // measuring pass builds the pipeline and pulls nothing.
            let sliced = ctx.shard.active() && only_projects(sub);
            if sliced {
                sub_ctx.shard.adopt(&ctx.shard);
            }
            let raw = if ctx.shard.active() && ctx.shard.measuring() {
                if sliced {
                    drop(eval_plan_iter(&sub_ctx, index, named_filter, &sub.plan));
                }
                Vec::new()
            } else {
                select_rows_on(&sub_ctx, sub, index, named_filter)
            };
            if sliced {
                sub_ctx.shard.give_back(&ctx.shard);
            }
            let map: Vec<(usize, usize)> = if sub.project.is_empty() {
                (0..sub_ctx.slots.len())
                    .filter_map(|i| Some((i, ctx.slots.slot(sub_ctx.slots.name(i))?)))
                    .collect()
            } else {
                sub.project
                    .iter()
                    .filter_map(|v| Some((sub_ctx.slots.slot(v)?, ctx.slots.slot(v)?)))
                    .collect()
            };
            Box::new(raw.into_iter().map(move |r| {
                let mut row = ctx.slots.empty_row();
                for &(i, o) in &map {
                    if let Some(v) = &r[i] {
                        row[o] = Some(v.clone());
                    }
                }
                row
            }))
        }
        // SPARQL 1.1 federated query: ship the block's SPARQL text to the
        // endpoint through the host-injected client, land the returned
        // solutions in slots, and let the surrounding join machinery treat
        // them like any other operand. A failure under SILENT is one empty
        // solution (per spec); otherwise it is recorded out-of-band and the
        // top-level entry turns it into an error (the row pipeline itself is
        // infallible, mirroring the lazy-fetch contract).
        Plan::Service {
            silent,
            endpoint,
            query,
            ..
        } => {
            let result = match super::service_file::resolve(ctx, endpoint) {
                super::service_file::Target::File(remote) => {
                    super::service_file::run_block(&remote, endpoint, query)
                }
                super::service_file::Target::Failed(e) => Err(e),
                super::service_file::Target::Endpoint => match ctx.rete.service_client() {
                    Some(client) => client.query(endpoint, query),
                    None => Err(format!(
                        "{endpoint}: no SERVICE client attached to this file handle                          (the host must provide one; the CLI and browser clients do)"
                    )),
                },
            };
            match result {
                Ok(bindings) => Box::new(bindings_to_rows(ctx, bindings).into_iter()),
                Err(e) if *silent => {
                    // SERVICE SILENT failure = a single empty solution mapping.
                    let _ = e;
                    Box::new(std::iter::once(ctx.slots.empty_row()))
                }
                Err(e) => {
                    // The client's message names the endpoint (its contract) —
                    // recorded verbatim, no second prefix.
                    ctx.rete.record_service_error(&e);
                    Box::new(std::iter::empty())
                }
            }
        }
        // In-pattern BIND: set `var` from `expr` per row (unbound where it
        // errors; an EXISTS in it is decided against this graph).
        Plan::Extend(var, expr, inner) => {
            let slot = ctx.slots.slot(var);
            let mut cache = ExistsCache::new();
            Box::new(
                eval_plan_iter(ctx, index, named_filter, inner).map(move |mut row| {
                    if let Some(slot) = slot {
                        row[slot] = expr.val_in(ctx, index, &row, &mut cache);
                    }
                    row
                }),
            )
        }
        Plan::Union(l, r) => Box::new(
            eval_plan_iter(ctx, index, named_filter, l).chain(eval_plan_iter(
                ctx,
                index,
                named_filter,
                r,
            )),
        ),
        Plan::Minus(l, r) => {
            if ctx.shard.builds(node) {
                return shared_minus(ctx, index, named_filter, node, l, r);
            }
            minus_iter(ctx, index, named_filter, l, r)
        }
        Plan::DistinctUnion { vars, sources } => {
            super::distinct_union::iter(ctx, index, vars, sources)
        }
        Plan::TextQuery(spec) => super::text_query::iter(ctx, index, spec, None),
        Plan::VectorQuery(spec) => super::vector_query::iter(ctx, index, spec, None),
        Plan::SpatialQuery(spec) => super::spatial_query::iter(ctx, index, spec, None),
        Plan::Join(l, r) => {
            if ctx.shard.builds(node) {
                return shared_hash_join(ctx, index, named_filter, node, l, r, false, None);
            }
            // `l ⋈ text:query` with the subject bound by `l`: a membership test
            // against the index, not the whole hit list.
            if let Plan::TextQuery(spec) = &**r {
                if let Some(rows) = super::text_query::join_bound(ctx, index, named_filter, l, spec)
                {
                    return rows;
                }
            }
            if let Plan::VectorQuery(spec) = &**r {
                if let Some(rows) =
                    super::vector_query::join_bound(ctx, index, named_filter, l, spec)
                {
                    return rows;
                }
            }
            if let Plan::SpatialQuery(spec) = &**r {
                if let Some(rows) =
                    super::spatial_query::join_bound(ctx, index, named_filter, l, spec)
                {
                    return rows;
                }
            }
            // VALUES-driven pushdown: substitute few ground rows into the BGP
            // scan instead of scanning the whole pattern and hash-joining.
            if let Some(v) = values_pushdown(ctx, index, l, r) {
                return Box::new(v.into_iter());
            }
            // The bindings of one side pushed into each branch of a UNION on
            // the other, instead of evaluating every branch whole.
            if let Some(rows) = union_pushdown(ctx, index, named_filter, l, r) {
                return rows;
            }
            join_iter(ctx, index, named_filter, l, r, false, None)
        }
        Plan::LeftJoin(l, r, cond) => {
            if ctx.shard.builds(node) {
                return shared_hash_join(ctx, index, named_filter, node, l, r, true, cond.as_ref());
            }
            join_iter(ctx, index, named_filter, l, r, true, cond.as_ref())
        }
        // GRAPH switches the active graph index (subject to FROM NAMED).
        Plan::Graph(GraphTarget::Named(iri), inner) => match ctx.rete.graph_index(iri) {
            Some(gi) if visible(iri) => eval_plan_iter(ctx, gi, named_filter, inner),
            _ => Box::new(std::iter::empty()),
        },
        Plan::Graph(GraphTarget::Var(var), inner) => {
            // A quad-index file answers a graph-variable pattern with one
            // streaming pass over its tiles, not a view per graph.
            if named_filter.is_none() {
                if let Some(rows) = graph_var_scan(ctx, var, inner, ctx.shard.part_for(node)) {
                    return rows;
                }
            }
            // A shard of a grouped query run on several threads walks its
            // slice of the graphs: each graph's rows depend on no other graph.
            // Not over a network: the whole walk fetches the section in bulk
            // (it visits every graph), which slices would read piecemeal.
            if let Some(part) = ctx
                .shard
                .part_for(node)
                .filter(|_| !ctx.rete.reads_are_remote())
            {
                let (lo, hi) = ctx.shard.applied_rows(part, ctx.rete.named_graph_count());
                return graph_var_walk(ctx, named_filter, var, inner, lo..hi, false);
            }
            graph_var_walk(
                ctx,
                named_filter,
                var,
                inner,
                0..ctx.rete.named_graph_count(),
                true,
            )
        }
    }
}

/// `GRAPH ?var { patterns }` over a quad-index file, without a view per graph.
///
/// - One triple pattern: a single streaming pass over the best graph-leading
///   order's tiles ([`Rete::named_quad_scan`]), each match a row that binds
///   `?var` to its graph. Memory is one tile, whatever the graph count.
/// - Several patterns, one of them with a constant: the same pass over that
///   pattern only finds the graphs that can match, and each of those is
///   evaluated as the whole walk would evaluate it.
///
/// `None` when the shape or the file does not allow it (another layout, no
/// constant to scan on, a graph variable that also occurs inside the pattern):
/// the caller walks every graph instead. Only for a query without FROM NAMED.
fn graph_var_scan<'q>(
    ctx: &'q Ctx<'q>,
    var: &'q str,
    inner: &'q Plan,
    part: Option<crate::row::ShardPart>,
) -> Option<RowIter<'q>> {
    let slot = ctx.slots.slot(var)?;
    // The patterns every solution of the block has to match in its graph: the
    // block itself when it is a BGP, else the BGP its solutions all extend
    // (`{ ?i a :C ; :at ?t OPTIONAL { ?i :lat ?l } }`). A graph that holds no
    // match of one of them yields no row, so only the graphs that do are
    // walked; without this such a block was evaluated in every graph of the
    // file (5.5 minutes over 43 M graphs for 80 k matches).
    let whole = matches!(inner, Plan::Bgp(_));
    let patterns = required_bgp(inner)?;
    if patterns.is_empty() {
        return None;
    }
    if whole {
        if let Some(rows) = crate::bgp::quad_scan_rows(ctx, patterns, slot, part) {
            return Some(rows);
        }
        if patterns.len() < 2 {
            return None;
        }
    }
    // A shard of a grouped query run on several threads: the graphs holding a
    // match of the most constrained pattern are listed once for all shards
    // (in graph order, each once), and this shard walks its slice of them.
    // The same graphs, in the same order, as the walk below.
    if let Some(part) = part {
        // A star on one class-typed subject: the class's subjects are sliced
        // (`bgp::class_probe`), when the whole query would probe them.
        if whole {
            if let Some(rows) = crate::bgp::class_probe_rows(ctx, patterns, slot, Some(part)) {
                return Some(rows);
            }
        }
        let driver = crate::bgp::driver_pattern(ctx, patterns)?;
        let graphs = ctx.shard.shared(part.0, 0, || -> Option<Vec<usize>> {
            let scan = ctx.rete.named_quad_scan(driver)?;
            let mut gs: Vec<u32> = scan.map(|(g, _)| g).collect();
            gs.sort_unstable();
            gs.dedup();
            Some(
                gs.into_iter()
                    .filter_map(|g| ctx.rete.named_graph_ordinal_of_id(g))
                    .collect(),
            )
        });
        let all = (*graphs).as_ref()?;
        let (lo, hi) = ctx.shard.applied_rows(part, all.len());
        let mine: Vec<usize> = all[lo..hi].to_vec();
        return Some(graph_var_walk(
            ctx,
            None,
            var,
            inner,
            mine.into_iter(),
            false,
        ));
    }
    // A star on one class-typed subject: probe SPOG for the class's subjects
    // when that reads less than walking the graphs (`bgp::class_probe`).
    if whole {
        if let Some(rows) = crate::bgp::class_probe_rows(ctx, patterns, slot, None) {
            return Some(rows);
        }
    }
    // Several patterns: the graphs holding a match of the most constrained one.
    let driver = crate::bgp::driver_pattern(ctx, patterns)?;
    let scan = ctx.rete.named_quad_scan(driver)?;
    if !scan.graph_ordered() {
        // A graph-last order (`0x07`: SPOG, POSG, OSPG) yields its rows in
        // `(a, b, c, g)` order: the graphs are collected, sorted and
        // deduplicated, so the walk visits them in graph order as it does for
        // the graph-leading orders.
        let mut gs: Vec<u32> = scan.map(|(g, _)| g).collect();
        gs.sort_unstable();
        gs.dedup();
        let ordinals = gs
            .into_iter()
            .filter_map(|g| ctx.rete.named_graph_ordinal_of_id(g));
        return Some(graph_var_walk(ctx, None, var, inner, ordinals, false));
    }
    let mut last: Option<u32> = None;
    let ordinals = scan.filter_map(move |(g, _)| {
        if last == Some(g) {
            return None;
        }
        last = Some(g);
        // A graph the directory does not list cannot hold a quad: skipped.
        ctx.rete.named_graph_ordinal_of_id(g)
    });
    Some(graph_var_walk(ctx, None, var, inner, ordinals, false))
}

/// The basic graph pattern every solution of `plan` extends: `plan` itself,
/// or the one under the left of its OPTIONALs and MINUS, its FILTERs and
/// BINDs, and either side of a join. `None` when there is none (a UNION, a
/// sub-select, a path).
fn required_bgp(plan: &Plan) -> Option<&[TriplePattern]> {
    match plan {
        Plan::Bgp(patterns) => Some(patterns),
        Plan::LeftJoin(l, _, _) | Plan::Minus(l, _) => required_bgp(l),
        Plan::Filter(_, inner) | Plan::Extend(_, _, inner) => required_bgp(inner),
        Plan::Join(l, r) => required_bgp(l)
            .filter(|p| !p.is_empty())
            .or_else(|| required_bgp(r)),
        _ => None,
    }
}

/// `l ⋈ GRAPH ?g { inner }` where the left side may bind `?g`: stream the left
/// and, per row that binds it, evaluate `inner` over that one graph (a
/// dictionary lookup and a directory search), never over every graph. For a
/// single BGP the row's bindings are substituted into its patterns. A row that
/// leaves `?g` unbound (a `BIND` that erred) joins with every graph, as the
/// hash join does: the whole walk, evaluated once and only if such a row comes.
/// Same rows as the hash join of the left with the graph-variable walk.
#[allow(clippy::too_many_arguments)]
fn graph_bound_join<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    r: &'q Plan,
    slot: usize,
    inner: &'q Plan,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> RowIter<'q> {
    let lcert = certain_bound(ctx, l, ctx.slots.len());
    let mut cache = ExistsCache::new();
    let mut everywhere: Option<Vec<Row>> = None;
    Box::new(
        eval_plan_iter(ctx, index, nf, l).flat_map(move |lrow| -> Vec<Row> {
            let merged: Vec<Row> = if lrow[slot].is_some() {
                rows_in_bound_graph(ctx, nf, &lrow, slot, inner, &lcert)
            } else {
                everywhere
                    .get_or_insert_with(|| {
                        crate::guard::collect_held(eval_plan_iter(ctx, index, nf, r))
                    })
                    .iter()
                    .filter_map(|rrow| merge_rows(&lrow, rrow))
                    .collect()
            };
            let mut out: Vec<Row> = merged
                .into_iter()
                .filter(|m| cond.is_none_or(|f| f.boolean(ctx, index, m, &mut cache)))
                .collect();
            if optional && out.is_empty() {
                out.push(lrow);
            }
            out
        }),
    )
}

/// The rows of `inner` over the graph that `lrow` binds in `slot`, merged with
/// `lrow`. Empty when the value names no (visible) graph.
fn rows_in_bound_graph(
    ctx: &Ctx,
    nf: Option<&[String]>,
    lrow: &Row,
    slot: usize,
    inner: &Plan,
    lcert: &[bool],
) -> Vec<Row> {
    let Some(bound) = lrow[slot].as_ref() else {
        return Vec::new();
    };
    // A graph bound as a dictionary id is found by id: the directory is keyed
    // by it, so the name is never decoded (a join over ten million graphs
    // decoded ten million names to find the graph each row already named).
    // FROM NAMED and any other layout need the name.
    let by_id = match bound {
        Val::Id(n) if *n >= 0 && nf.is_none() => ctx.rete.named_graph_ordinal_of_node(*n as u32),
        _ => None,
    };
    let name = if by_id.is_some() {
        None
    } else {
        let Some(name) = ctx.resolver.str_of(bound) else {
            return Vec::new();
        };
        if nf.is_some_and(|f| !f.iter().any(|g| g.as_str() == &*name)) {
            return Vec::new();
        }
        Some(name)
    };
    let run = |gi: &GraphIndex| -> Vec<Row> {
        if let Plan::Bgp(patterns) = inner {
            if !patterns.is_empty() {
                return match ProbePlan::new(ctx, gi, patterns, lcert) {
                    Some(plan) => ProbeJoin::from_plan(ctx, gi, &plan, lrow.clone()).collect(),
                    None => Vec::new(),
                };
            }
        }
        eval_plan_iter(ctx, gi, nf, inner)
            .filter_map(|r| merge_rows(lrow, &r))
            .collect()
    };
    let ordinal = match (&by_id, &name) {
        (Some(i), _) => Some(*i),
        (None, Some(name)) => ctx.rete.named_graph_ordinal(name),
        (None, None) => None,
    };
    match ordinal {
        Some(i) => {
            if let Some(view) = ctx.rete.named_graph_transient(i) {
                return run(&view);
            }
            match ctx.rete.named_graph_at(i) {
                Some((_, gi)) => run(gi),
                None => Vec::new(),
            }
        }
        None => match name.as_deref().and_then(|n| ctx.rete.graph_index(n)) {
            Some(gi) => run(gi),
            None => Vec::new(),
        },
    }
}

/// `FILTER(expr)` over `inner`, the plain way: stream `inner` and keep the rows
/// the expression accepts. `index` is the active graph, which only `EXISTS`
/// reads.
fn scan_filter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    named_filter: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
) -> RowIter<'q> {
    let mut cache = ExistsCache::new();
    Box::new(
        eval_plan_iter(ctx, index, named_filter, inner)
            .filter(move |b| expr.boolean(ctx, index, b, &mut cache)),
    )
}

const VALUES_JOIN_SEED_CAP: usize = 16_384;

fn expr_is_const_only(e: &FExpr) -> bool {
    match e {
        FExpr::Const(_) => true,
        FExpr::Var(_) | FExpr::Bound(_) | FExpr::Exists(_) => false,
        FExpr::Not(a) => expr_is_const_only(a),
        FExpr::Arith(_, l, r)
        | FExpr::Compare(_, l, r)
        | FExpr::SameTerm(l, r)
        | FExpr::And(l, r)
        | FExpr::Or(l, r) => expr_is_const_only(l) && expr_is_const_only(r),
        FExpr::If(c, t, el) => {
            expr_is_const_only(c) && expr_is_const_only(t) && expr_is_const_only(el)
        }
        FExpr::In(x, list) => expr_is_const_only(x) && list.iter().all(expr_is_const_only),
        FExpr::Func(f, args) => {
            // Exclude non-deterministic / row-sensitive 0-arg functions (`RAND`, `UUID`, `STRUUID`, `BNODE`).
            !args.is_empty()
                && !matches!(f, super::Builtin::BNode)
                && args.iter().all(expr_is_const_only)
        }
        FExpr::Coalesce(args) => args.iter().all(expr_is_const_only),
    }
}

fn flip_compare_op(op: super::Op) -> super::Op {
    use super::Op;
    match op {
        Op::Eq => Op::Eq,
        Op::Ne => Op::Ne,
        Op::Lt => Op::Gt,
        Op::Le => Op::Ge,
        Op::Gt => Op::Lt,
        Op::Ge => Op::Le,
    }
}

fn collect_required_value_bounds(
    ctx: &Ctx,
    expr: &FExpr,
    empty_row: &Row,
    out: &mut std::collections::HashMap<String, Vec<crate::typed_values::ValueBound>>,
) {
    match expr {
        FExpr::And(l, r) => {
            collect_required_value_bounds(ctx, l, empty_row, out);
            collect_required_value_bounds(ctx, r, empty_row, out);
        }
        FExpr::Compare(op, l, r) => {
            if let FExpr::Var(v) = l.as_ref() {
                if expr_is_const_only(r) {
                    if let Some(c_str) = r.value(ctx, empty_row) {
                        let cl = super::value::classify(&c_str);
                        if let Some(vb) = crate::typed_values::ValueBound::from_class(*op, &cl) {
                            out.entry(v.clone()).or_default().push(vb);
                        }
                    }
                }
            } else if let FExpr::Var(v) = r.as_ref() {
                if expr_is_const_only(l) {
                    if let Some(c_str) = l.value(ctx, empty_row) {
                        let cl = super::value::classify(&c_str);
                        if let Some(vb) =
                            crate::typed_values::ValueBound::from_class(flip_compare_op(*op), &cl)
                        {
                            out.entry(v.clone()).or_default().push(vb);
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

/// Push required numeric, temporal, or boolean range comparisons (`=`, `<`,
/// `<=`, `>`, `>=`) on `(?s, <bound_p>, ?v)` into `P_VALUES` zone maps
/// (`VALUES_LEAVES` -> `VALUES_DATA`), pruning non-matching 16 KiB value tiles
/// and avoiding full `POS` + `DICT_DATA` string scans.
fn typed_values_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
) -> Option<RowIter<'q>> {
    let tv = ctx.rete.typed_values()?;
    if ctx.rete.delta_adds() || !std::ptr::eq(index, ctx.rete.default_index()) {
        return None;
    }

    if let Plan::Union(l, r) = inner {
        let left = typed_values_pushdown(ctx, index, nf, expr, l);
        let right = typed_values_pushdown(ctx, index, nf, expr, r);
        if left.is_none() && right.is_none() {
            return None;
        }
        let left = left.unwrap_or_else(|| scan_filter(ctx, index, nf, expr, l));
        let right = right.unwrap_or_else(|| scan_filter(ctx, index, nf, expr, r));
        return Some(Box::new(left.chain(right)));
    }

    // Unwrap stacked `Plan::Filter` nodes onto a single `Plan::Bgp`.
    let mut filters: Vec<&'q FExpr> = vec![expr];
    let mut cur = inner;
    while let Plan::Filter(sub_e, sub_inner) = cur {
        filters.push(sub_e);
        cur = sub_inner;
    }
    let Plan::Bgp(patterns) = cur else {
        return None;
    };
    if patterns.is_empty() {
        return None;
    }
    let bgp_node = cur as *const Plan as usize;
    if ctx.shard.skips(bgp_node) {
        return Some(Box::new(std::iter::empty()));
    }

    let empty_row = ctx.slots.empty_row();
    let mut var_bounds: std::collections::HashMap<String, Vec<crate::typed_values::ValueBound>> =
        std::collections::HashMap::new();
    for f in &filters {
        collect_required_value_bounds(ctx, f, &empty_row, &mut var_bounds);
    }
    if var_bounds.is_empty() {
        return None;
    }

    // Pick a triple pattern `(?s, <bound_p>, ?v)` where `?v` has range bounds
    // and `<bound_p>` is covered cleanly by `P_VALUES` (no Opaque literals and
    // at least one tile of the queried ValueFamily).
    let dict = ctx.rete.dictionary();
    let mut chosen: Option<(usize, &str, u32, &str, &[crate::typed_values::ValueBound])> = None;
    for (pi, pat) in patterns.iter().enumerate() {
        let (PatternTerm::Var(s_var), PatternTerm::Const(p_iri), PatternTerm::Var(o_var)) =
            (&pat.s, &pat.p, &pat.o)
        else {
            continue;
        };
        let Some(bounds) = var_bounds.get(o_var).filter(|b| !b.is_empty()) else {
            continue;
        };
        let Some(pred_id) = dict.predicate_id(p_iri) else {
            // Unknown predicate IRI -> whole BGP is empty!
            if let Some(part) = ctx.shard.part_for(bgp_node) {
                let _ = ctx.shard.applied_rows(part, 0);
            }
            return Some(Box::new(std::iter::empty()));
        };
        if tv.predicate_has_opaque(pred_id) {
            continue;
        }
        let fam = bounds[0].family();
        if bounds.iter().any(|b| b.family() != fam) {
            // Contradictory value families in conjunction (e.g. `?v > 5 && ?v = true`).
            if let Some(part) = ctx.shard.part_for(bgp_node) {
                let _ = ctx.shard.applied_rows(part, 0);
            }
            return Some(Box::new(std::iter::empty()));
        }
        let zms = tv.predicate_zone_maps(pred_id).ok()?;
        if !zms.iter().any(|z| z.family == fam) {
            // Predicate has no values of this family (e.g. `FILTER(?label > 50)` on
            // a string predicate): decline pushdown so `scan_filter` records type-error
            // diagnostic warnings when appropriate.
            continue;
        }
        chosen = Some((
            pi,
            s_var.as_str(),
            pred_id,
            o_var.as_str(),
            bounds.as_slice(),
        ));
        break;
    }

    let (pat_idx, s_var, pred_id, o_var, bounds) = chosen?;

    // Under `par_agg`'s measuring pass, report 1 small unit so `par_agg` avoids
    // spawning worker threads for an already-pruned range scan.
    if let Some(part) = ctx.shard.part_for(bgp_node) {
        if ctx.shard.measuring() {
            let _ = ctx.shard.applied(part, 0, 1);
            return Some(Box::new(std::iter::empty()));
        }
    }

    let mut pairs = tv.scan_predicate_bounds(pred_id, bounds).ok()?;
    if patterns.len() >= 2 && pairs.len() > VALUES_JOIN_SEED_CAP {
        // Unselective range on a multi-pattern join: let standard BGP join order run.
        return None;
    }

    if let Some(part) = ctx.shard.part_for(bgp_node) {
        let (r0, r1) = ctx.shard.applied_rows(part, pairs.len());
        pairs = pairs[r0..r1].to_vec();
    }

    let s_slot = ctx.slots.slot(s_var);
    let o_slot = ctx.slots.slot(o_var);
    let same_var = s_var == o_var;

    let seed_rows: Vec<Row> = pairs
        .into_iter()
        .filter_map(|(sid, oid)| {
            let s_node = tv.subject_to_node(sid);
            let o_node = tv.object_to_node(oid);
            if same_var && s_node != o_node {
                return None;
            }
            let mut r = ctx.slots.empty_row();
            if let Some(ss) = s_slot {
                r[ss] = Some(crate::row::Val::Id(s_node as i64));
            }
            if let Some(os) = o_slot {
                r[os] = Some(crate::row::Val::Id(o_node as i64));
            }
            Some(r)
        })
        .collect();

    if patterns.len() == 1 {
        let mut cache = ExistsCache::new();
        return Some(Box::new(seed_rows.into_iter().filter(move |row| {
            filters
                .iter()
                .all(|f| f.boolean(ctx, index, row, &mut cache))
        })));
    }

    // Multi-pattern BGP: probe the remaining patterns from the range-filtered
    // `(s, o)` seed rows directly in integer ID space via `ProbePlan`.
    let rest: Vec<TriplePattern> = patterns
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != pat_idx)
        .map(|(_, p)| p.clone())
        .collect();
    let mut seed_mask = vec![false; ctx.slots.len()];
    if let Some(ss) = s_slot {
        seed_mask[ss] = true;
    }
    if let Some(os) = o_slot {
        seed_mask[os] = true;
    }
    let Some(probe_plan) = ProbePlan::new(ctx, index, &rest, &seed_mask) else {
        return Some(Box::new(std::iter::empty()));
    };
    let probe_plan = std::sync::Arc::new(probe_plan);
    let windowed =
        crate::bgp::plan_windowed(ctx, index, &probe_plan, Box::new(seed_rows.into_iter()));
    let mut cache = ExistsCache::new();
    Some(Box::new(
        windowed
            .flat_map(move |seed| ProbeJoin::from_plan(ctx, index, &probe_plan, seed))
            .filter(move |row| {
                filters
                    .iter()
                    .all(|f| f.boolean(ctx, index, row, &mut cache))
            }),
    ))
}

/// `GRAPH ?var { inner }` over the named graphs at `ordinals` (ascending): the
/// whole walk is `0..named_graph_count()`; the CONTAINS pushdown passes only
/// the graphs that can hold a matching subject. Each visited graph yields
/// exactly the rows the whole walk yields for it, in the same order.
fn graph_var_walk<'q>(
    ctx: &'q Ctx<'q>,
    named_filter: Option<&'q [String]>,
    var: &'q str,
    inner: &'q Plan,
    ordinals: impl Iterator<Item = usize> + 'q,
    may_be_exhaustive: bool,
) -> RowIter<'q> {
    // A named graph is visible unless FROM NAMED excludes it.
    let visible = move |name: &str| named_filter.is_none_or(|f| f.iter().any(|g| g == name));
    let Some(slot) = ctx.slots.slot(var) else {
        return Box::new(std::iter::empty());
    };
    // Iterate by index, not over a materialized slice: on a lazy
    // ranged open the named-graph directory is walked — and each
    // graph's index decoded — only as this iterator reaches it, so a
    // LIMITed query stops fetching after its first few graphs. The
    // IRI is checked against FROM NAMED before the (possibly remote)
    // index is opened.
    //
    // Demand: with `?g` unrestricted (no FROM NAMED) under a consumer
    // that provably drains the pipeline, this walk WILL visit and
    // open every graph — declare that, and a lazy open fetches the
    // section in bulk chunks instead of hundreds of incremental
    // reads. Read per pull (a Cell): EXISTS sub-evaluations flip the
    // guarantee mid-iterator. A restricted walk (`may_be_exhaustive`
    // false) visits a few graphs and never declares it.
    //
    // A small graph of a quad-index file is evaluated through an
    // owned view and dropped once its rows are out, so a walk over
    // millions of graphs holds one view at a time rather than one per
    // graph (`Rete::named_graph_transient`).
    let graphs = ordinals.filter_map(move |i| {
        let exhaustive = may_be_exhaustive && named_filter.is_none() && ctx.exhaustive.get();
        // The name is not kept by the file: a walk over 43 M graphs must not
        // hold one string per graph it has passed. Without FROM NAMED the
        // name is not needed at all: a quad-index graph is a dictionary node,
        // and that is what the variable binds.
        if named_filter.is_none() {
            if let Some(n) = ctx.rete.named_graph_node_demand(i, exhaustive) {
                return Some((i, Val::Id(i64::from(n)), exhaustive));
            }
        }
        let name = ctx.rete.named_graph_name_owned_demand(i, exhaustive)?;
        if !visible(&name) {
            return None;
        }
        Some((i, ctx.resolver.canon_term(&name), exhaustive))
    });
    Box::new(graphs.flat_map(
        move |(i, gval, exhaustive)| -> Box<dyn Iterator<Item = Row> + 'q> {
            let bind = move |mut sol: Row| match &sol[slot] {
                Some(existing) if *existing != gval => None,
                _ => {
                    sol[slot] = Some(gval.clone());
                    Some(sol)
                }
            };
            if let Some(view) = ctx.rete.named_graph_transient(i) {
                let rows: Vec<Row> = eval_plan_iter(ctx, &view, named_filter, inner)
                    .filter_map(bind)
                    .collect();
                return Box::new(rows.into_iter());
            }
            match ctx.rete.named_graph_at_demand(i, exhaustive) {
                Some((_, gi)) => {
                    Box::new(eval_plan_iter(ctx, gi, named_filter, inner).filter_map(bind))
                }
                None => Box::new(std::iter::empty()),
            }
        },
    ))
}

/// Land externally-produced bindings (a subquery's projection, a SERVICE
/// block's solutions) in this query's slot rows, canonicalizing each term
/// token so joins compare ids where the term is local. Variables without a
/// slot (never mentioned outside) are dropped.
pub(super) fn bindings_to_rows(ctx: &Ctx, bindings: Vec<Binding>) -> Vec<Row> {
    bindings
        .into_iter()
        .map(|b| {
            let mut row = ctx.slots.empty_row();
            for (var, term) in &b {
                if let Some(slot) = ctx.slots.slot(var) {
                    row[slot] = Some(ctx.resolver.canon_term(term));
                }
            }
            row
        })
        .collect()
}

/// Substitute bound variables into a BGP's patterns, turning each bound
/// variable into a constant term so the index scan can constrain on it.
fn substitute_patterns(
    patterns: &[TriplePattern],
    input: &[(String, String)],
) -> Vec<TriplePattern> {
    let sub = |t: &PatternTerm| -> PatternTerm {
        match t {
            PatternTerm::Var(v) => match input.iter().find(|(k, _)| k == v) {
                Some((_, val)) => PatternTerm::Const(val.clone()),
                None => t.clone(),
            },
            PatternTerm::Const(_) => t.clone(),
        }
    };
    patterns
        .iter()
        .map(|p| TriplePattern {
            s: sub(&p.s),
            p: sub(&p.p),
            o: sub(&p.o),
        })
        .collect()
}

/// `VALUES`-driven join pushdown: when one side of a join is inline `VALUES`
/// (few, ground rows) and the other is a BGP, substitute each VALUES row into
/// the BGP's scan instead of materializing the whole BGP and hash-joining.
/// Returns `None` (use the hash join) when neither side is a pushable
/// VALUES/BGP pair.
/// Most text-index candidate subjects the CONTAINS pushdown will seed as a
/// VALUES probe; past this, the plain scan is the safer bet (each candidate
/// probes the BGP once — a range round-trip on the remote path).
const TEXT_PUSHDOWN_MAX_CANDIDATES: usize = 8192;

/// The variable inside a CONTAINS haystack argument, looking through the
/// value-preserving wrappers `STR` / `LCASE` / `UCASE` (they change case or
/// strip the tag — the index is case-folded anyway, and the original filter
/// re-verifies exactly), and whether the chain goes through `STR`.
///
/// That flag is what the index's coverage hinges on. The index holds the words
/// of **literals** only. `CONTAINS`, `LCASE` and `UCASE` take string literals and
/// fail (a type error, so the filter rejects the row) on an IRI, a blank node
/// or a quoted triple; `STR` turns those into strings, and
/// `CONTAINS(STR(?o), "x")` is then true for an IRI `<…x…>` the index never saw.
fn contains_var(e: &FExpr) -> Option<(&str, bool)> {
    match e {
        FExpr::Var(v) => Some((v, false)),
        FExpr::Func(f @ (Builtin::Str | Builtin::LCase | Builtin::UCase), args)
            if args.len() == 1 =>
        {
            let (v, via_str) = contains_var(&args[0])?;
            Some((v, via_str || *f == Builtin::Str))
        }
        _ => None,
    }
}

/// One required `CONTAINS(<var-ish>, "needle")` conjunct of a filter.
struct Needle {
    /// The variable whose value is searched.
    var: String,
    /// The needle's lexical text.
    text: String,
    /// The haystack goes through `STR`, so a non-literal value can match too
    /// (see [`contains_var`]).
    via_str: bool,
}

/// Collect the [`Needle`]s of the REQUIRED conjuncts of a filter: walk `And`
/// nodes only (a CONTAINS under OR / NOT / IF is not a necessary condition and
/// must not prune), taking `CONTAINS(<var-ish>, "literal")`.
fn required_contains(e: &FExpr, out: &mut Vec<Needle>) {
    match e {
        FExpr::And(a, b) => {
            required_contains(a, out);
            required_contains(b, out);
        }
        FExpr::Func(Builtin::Contains, args) if args.len() == 2 => {
            if let (Some((v, via_str)), FExpr::Const(c)) = (contains_var(&args[0]), &args[1]) {
                if let Some(text) = crate::terms::literal_lexical(c) {
                    out.push(Needle {
                        var: v.to_string(),
                        text,
                        via_str,
                    });
                }
            }
        }
        _ => {}
    }
}

/// Most tiles [`predicate_objects_literal`] reads, on a lazy open, to settle
/// what the tile synopses could not.
const LITERAL_PROOF_MAX_TILES: usize = 4;

/// Does every row the filter accepts bind `v` to a literal, by the filter's
/// own REQUIRED conjuncts? `isLiteral(?v)` and `isNumeric(?v)` say so, and so
/// does any comparison, `IN` or `langMatches` over `LANG(?v)` or
/// `DATATYPE(?v)`, negated or not: both are errors on an IRI, a blank node or
/// a quoted triple, the error propagates through the comparison and its `!`,
/// and an error rejects the row. (`!isLiteral(?v)` is no such proof.)
fn filter_proves_literal(e: &FExpr, v: &str) -> bool {
    let is_v = |x: &FExpr| matches!(x, FExpr::Var(name) if name == v);
    let of_v = |x: &FExpr| {
        matches!(x, FExpr::Func(Builtin::Lang | Builtin::Datatype, args)
            if args.len() == 1 && is_v(&args[0]))
    };
    // An error whenever `v` is not a literal.
    let errs = |x: &FExpr| match x {
        FExpr::Func(Builtin::LangMatches, args) => args.first().is_some_and(of_v),
        FExpr::Compare(_, a, b) | FExpr::SameTerm(a, b) => of_v(a) || of_v(b),
        FExpr::In(x, _) => of_v(x),
        _ => false,
    };
    match e {
        FExpr::And(a, b) => filter_proves_literal(a, v) || filter_proves_literal(b, v),
        FExpr::Func(Builtin::IsLiteral | Builtin::IsNumeric, args) => {
            args.len() == 1 && is_v(&args[0])
        }
        FExpr::Not(x) => errs(x),
        _ => errs(e),
    }
}

/// [`filter_proves_literal`] over the filters on `plan`'s REQUIRED spine (both
/// `Join` sides, a `LeftJoin`'s left, a nested `Filter`): every row the plan
/// yields passed them.
fn plan_proves_literal(plan: &Plan, v: &str) -> bool {
    match plan {
        Plan::Filter(e, inner) => filter_proves_literal(e, v) || plan_proves_literal(inner, v),
        Plan::Join(l, r) => plan_proves_literal(l, v) || plan_proves_literal(r, v),
        Plan::LeftJoin(l, _, _) => plan_proves_literal(l, v),
        _ => false,
    }
}

/// Is the object of every triple with predicate `p` in `index` a literal? The
/// literal object ids are known ranges of the dictionary
/// ([`crate::dictionary::Dictionary::literal_objects`]); the predicate's
/// objects are read off its tiles' synopses, and only the tiles a synopsis
/// cannot settle are read (see [`GraphIndex::predicate_objects_within`]).
/// `false` = not proven.
fn predicate_objects_literal(ctx: &Ctx, index: &GraphIndex, p: &str) -> bool {
    let dict = ctx.rete.dictionary();
    let Some(pid) = dict.predicate_id(p) else {
        // No such predicate: the pattern matches nothing, whatever the index.
        return true;
    };
    let Some(literals) = dict.literal_objects() else {
        return false;
    };
    index.predicate_objects_within(
        pid,
        |lo, hi| literals.covers(lo, hi),
        LITERAL_PROOF_MAX_TILES,
    )
}

/// FILTER-CONTAINS pushdown through the TEXT_INDEX (`word → subjects`).
///
/// For a filter whose required conjuncts include `CONTAINS(?v, "needle")`
/// over a BGP binding `?v` as the OBJECT of a pattern with a variable
/// SUBJECT, the subjects able to satisfy the filter are bounded by the index:
/// any literal containing the needle must, for each separator-free piece of
/// the needle, hold that piece inside one of its words — and the index maps
/// words to the subjects carrying them. The candidate set (case-folded,
/// any-predicate — a strict OVER-approximation) is substituted as a VALUES
/// seed so the BGP probes those subjects instead of scanning the predicate,
/// and the ORIGINAL filter then re-verifies every row, keeping semantics
/// exact (case-sensitivity, cross-word needles, wrappers — all decided by the
/// real expression, never the index).
///
/// Three shapes reach the same pushdown through the graphs the index covers:
///
/// - `FILTER(e) { A UNION B }` is `FILTER(e) A UNION FILTER(e) B`, row for row
///   and in the same order, so each branch takes the pushdown on its own and a
///   branch that cannot keeps the plain scan. Taken only when one branch can.
/// - `FILTER(e) GRAPH <g> { P }` is `GRAPH <g> { FILTER(e) P }` when `e` has no
///   `EXISTS` (the only part of an expression that reads the active graph):
///   the pushdown then runs over `<g>`, which an index built with
///   `--text-index-graphs all` covers.
/// - `FILTER(e) GRAPH ?g { P }` on a quad-index file whose index covers the
///   named graphs: a matching row's subject is a candidate, so only the graphs
///   holding a candidate subject can contribute ([`graph_walk_pushdown`]).
///
/// `None` = not applicable — no index, no usable conjunct, an index that does
/// not cover the graph or the predicate, an unselective needle (`substring`
/// declined), or more candidates than probing is worth — and the caller keeps
/// the plain streaming scan.
fn text_contains_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
) -> Option<RowIter<'q>> {
    // A header read: a file without a text index never gets further. Nor
    // does one with local edits that add quads: the index does not hold
    // their literals.
    if !ctx.rete.has_text_index() || ctx.rete.delta_adds() {
        return None;
    }
    let mut needles: Vec<Needle> = Vec::new();
    required_contains(expr, &mut needles);
    if needles.is_empty() {
        return None;
    }
    match inner {
        Plan::Union(l, r) => {
            let left = text_contains_pushdown(ctx, index, nf, expr, l);
            let right = text_contains_pushdown(ctx, index, nf, expr, r);
            if left.is_none() && right.is_none() {
                return None;
            }
            let left = left.unwrap_or_else(|| scan_filter(ctx, index, nf, expr, l));
            let right = right.unwrap_or_else(|| scan_filter(ctx, index, nf, expr, r));
            Some(Box::new(left.chain(right)))
        }
        Plan::Graph(GraphTarget::Named(iri), p) => {
            if expr_has_exists(expr) || nf.is_some_and(|f| !f.iter().any(|g| g == iri)) {
                return None;
            }
            let gi = ctx.rete.graph_index(iri)?;
            text_contains_pushdown(ctx, gi, nf, expr, p)
        }
        Plan::Graph(GraphTarget::Var(var), p) => {
            graph_walk_pushdown(ctx, index, nf, expr, var, p, &needles)
        }
        _ => seeded_pushdown(ctx, index, nf, expr, inner, &needles),
    }
}

/// The candidate subjects of a filter's required CONTAINS conjuncts over
/// `inner`, from the TEXT_INDEX: `(subject variable, subject ids)`, a superset
/// of the subjects of every row the filter accepts — provided the caller has
/// checked that the index covers the graph `inner` is evaluated over.
///
/// A needle counts only on a pattern whose predicate the index covers: a
/// constant the scope includes, or a variable predicate when the index covers
/// every predicate, or when the filter itself confines the variable to covered
/// predicates ([`predicate_var_covered`]: `?p NOT IN (…)` naming every
/// predicate an `--text-index-exclude` index left out, `?p IN (…)` or
/// `?p = <…>` naming only included ones). An index never saw the literals of
/// the predicates it left out, and an unconfined variable predicate can bind
/// exactly those.
///
/// A needle searched through `STR` counts only where the searched value is
/// provably a literal: the filter says so ([`filter_proves_literal`], on the
/// filter or on one along `inner`'s required spine), or the pattern's
/// predicate is a constant whose objects in `index` are all literals
/// ([`predicate_objects_literal`]; `index` is `None` when the pattern is
/// evaluated over several graphs). Otherwise `CONTAINS(STR(?o), …)` can hold
/// for an IRI the index never saw, and the needle must not prune.
fn contains_candidates(
    ctx: &Ctx,
    expr: &FExpr,
    inner: &Plan,
    needles: &[Needle],
    index: Option<&GraphIndex>,
) -> Option<(String, std::collections::BTreeSet<u32>)> {
    use std::collections::BTreeSet;
    let ti = ctx.rete.text_index()?;
    // The predicates it covers come from its scope block, in the token table
    // the pushdown reads anyway.
    let scope = ti.scope();

    // Intersect candidate subjects across every usable needle on one subject
    // variable (the first that qualifies keeps this simple and sound: further
    // constraints only ever come back through the re-verifying filter).
    let mut seed: Option<(String, BTreeSet<u32>)> = None;
    for Needle {
        var: cv,
        text: needle,
        via_str,
    } in needles
    {
        let Some((sv, pred)) = contains_subject_var(inner, cv) else {
            continue;
        };
        let covered = match pred {
            PatternTerm::Const(p) => scope.covers_predicate(p),
            PatternTerm::Var(pv) => {
                scope.covers_pattern_predicate(None) || predicate_var_covered(expr, pv, scope)
            }
        };
        if !covered {
            continue;
        }
        if *via_str
            && !(filter_proves_literal(expr, cv)
                || plan_proves_literal(inner, cv)
                || matches!((pred, index), (PatternTerm::Const(p), Some(ix))
                    if predicate_objects_literal(ctx, ix, p)))
        {
            continue;
        }
        let pieces: Vec<String> =
            crate::text_index2::analyze(needle, scope.is_postings() && scope.fold_accents);
        if pieces.is_empty() {
            continue; // nothing indexable in the needle — no pruning power
        }
        if ti.is_postings() {
            // The postings index names literals, not subjects: the literals
            // that hold every piece, then their subjects in this graph through
            // the object-leading permutation. With no single graph to read
            // subjects from (a walk over every named graph) it declines.
            let Some(ix) = index else { continue };
            let pred_id = match pred {
                PatternTerm::Const(p) => match ctx.rete.dictionary().predicate_id(p) {
                    Some(id) => Some(id),
                    None => {
                        // The predicate is in no triple: no subject can match.
                        match &mut seed {
                            None => seed = Some((sv, BTreeSet::new())),
                            Some((v, acc)) if *v == sv => acc.clear(),
                            Some(_) => {}
                        }
                        continue;
                    }
                },
                PatternTerm::Var(_) => None,
            };
            let Some(cands) = postings_candidates(ti, ix, &pieces, pred_id) else {
                continue;
            };
            match &mut seed {
                None => seed = Some((sv, cands)),
                Some((v, acc)) if *v == sv => *acc = acc.intersection(&cands).copied().collect(),
                Some(_) => {}
            }
            continue;
        }
        let mut cands: Option<BTreeSet<u32>> = None;
        let mut usable = true;
        for piece in &pieces {
            let Some(subs) = ti.substring(piece) else {
                usable = false; // too many matching words — not selective
                break;
            };
            let set: BTreeSet<u32> = subs.into_iter().collect();
            cands = Some(match cands {
                None => set,
                Some(acc) => acc.intersection(&set).copied().collect(),
            });
        }
        if !usable {
            continue;
        }
        let cands = cands.unwrap_or_default();
        match &mut seed {
            None => seed = Some((sv, cands)),
            Some((v, acc)) if *v == sv => *acc = acc.intersection(&cands).copied().collect(),
            Some(_) => {}
        }
    }
    seed
}

/// The subjects of the literals that hold every `piece` as part of a word, from
/// a postings index: the literals first (one property's run when `pred` is
/// known), then each literal's subjects in `index`. `None` when a piece is not
/// selective (too many words contain it) or the literals or subjects outgrow
/// what probing is worth.
fn postings_candidates(
    ti: &crate::text_index::TextIndex,
    index: &GraphIndex,
    pieces: &[String],
    pred: Option<u32>,
) -> Option<std::collections::BTreeSet<u32>> {
    use std::collections::BTreeSet;
    let mut lits: Option<BTreeSet<(u32, u32)>> = None;
    for piece in pieces {
        let hits = ti.lit_hits_substring(piece, crate::text_index::SUBSTRING_TOKEN_CAP, pred)?;
        if crate::guard::rows_held(hits.len()) {
            return None;
        }
        let set: BTreeSet<(u32, u32)> = hits.iter().map(|h| (h.p, h.o)).collect();
        lits = Some(match lits {
            None => set,
            Some(acc) => acc.intersection(&set).copied().collect(),
        });
    }
    let lits: Vec<(u32, u32)> = lits.unwrap_or_default().into_iter().collect();
    if lits.len() > TEXT_PUSHDOWN_MAX_CANDIDATES {
        return None;
    }
    let mut subjects = BTreeSet::new();
    for chunk in lits.chunks(SEED_STEP_ROWS) {
        if crate::guard::check() {
            return None;
        }
        let pats: Vec<crate::index::Pattern> = chunk
            .iter()
            .map(|&(p, o)| (None, Some(p), Some(o)))
            .collect();
        index.prefetch_probe_tiles(&pats);
        for &(p, o) in chunk {
            subjects.extend(index.scan_iter((None, Some(p), Some(o))).map(|t| t.0));
            if subjects.len() > TEXT_PUSHDOWN_MAX_CANDIDATES {
                return None;
            }
        }
    }
    Some(subjects)
}

/// Candidate subjects seeded per step of [`seeded_pushdown`] once past the
/// first: their terms and probe tiles are faulted together, and kept resident
/// until the step's probes have run, so a step must fit the tile cache (256
/// subjects touch at most 256 tiles of a permutation).
const SEED_STEP_ROWS: usize = 256;

/// The pushdown proper over one graph (see [`text_contains_pushdown`]): the
/// candidates seeded into `inner` as a VALUES probe, the rows re-verified by
/// the original filter.
///
/// The candidates go in **steps**, lazily: a step faults its candidates' own
/// terms (the VALUES seed) and the tiles their probes route to in a few
/// coalesced reads, evaluates the seeded plan over just those, and a consumer
/// that stops (a `LIMIT`) never asks for the next. Seeding is linear in the
/// candidates (every operator on the seeded spine is applied row by row), so
/// the steps' rows are the rows of one seed of all of them, in the same order.
/// Faulting all of them up front overran the tile cache past a few hundred
/// candidates, the early tiles were evicted before their probes ran, and each
/// came back as a request of its own (G33).
fn seeded_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
    needles: &[Needle],
) -> Option<RowIter<'q>> {
    use std::collections::BTreeSet;
    // Decided from the header, before anything faults the token table.
    if !text_index_covers(ctx, index) {
        return None;
    }
    let (sv, cands) = contains_candidates(ctx, expr, inner, needles, Some(index))?;
    if cands.len() > TEXT_PUSHDOWN_MAX_CANDIDATES {
        return None;
    }
    // Whether the seed has a place to land, decided before the first step.
    let _ = inject_contains_seed(inner, &sv, &Plan::Values(vec![sv.clone()], Vec::new()))?;
    let ids: Vec<u32> = cands.iter().copied().collect();
    let target = find_seed_bgp(inner, &sv);
    // Under a small demand the first step is no wider than the demand.
    let mut step = SEED_STEP_ROWS.min(ctx.limit_hint.get().unwrap_or(usize::MAX).max(1));
    let mut next = 0;
    let steps = std::iter::from_fn(move || {
        if next >= ids.len() {
            return None;
        }
        let chunk = &ids[next..(next + step).min(ids.len())];
        next += chunk.len();
        step = SEED_STEP_ROWS;
        let dict = ctx.rete.dictionary();
        // Three batched warm-ups turn the otherwise per-candidate blocking
        // round trips into a few coalesced reads: the candidates' own terms
        // (the VALUES seed), the tiles their probes will route to, and, after
        // the id-rows land, every term the filter/projection is about to
        // decode.
        dict.prefetch_subject_terms(chunk);
        let rows: Vec<Vec<Option<String>>> = chunk
            .iter()
            .filter_map(|&id| dict.subject_term(id))
            .map(|t| vec![Some(t)])
            .collect();
        if let Some(target) = target {
            crate::bgp::prefetch_subject_probes(ctx, index, target, &sv, chunk);
        }
        let values = Plan::Values(vec![sv.clone()], rows);
        let seeded = inject_contains_seed(inner, &sv, &values)?;
        let id_rows: Vec<Row> = eval_plan_iter(ctx, index, nf, &seeded).collect();
        let nodes: Vec<u32> = {
            let mut set = BTreeSet::new();
            for row in &id_rows {
                for v in row.iter().flatten() {
                    if let Val::Id(x) = v {
                        if *x >= 0 {
                            set.insert(*x as u32);
                        }
                    }
                }
            }
            set.into_iter().collect()
        };
        dict.prefetch_node_terms(&nodes);
        let mut cache = ExistsCache::new();
        let out: Vec<Row> = id_rows
            .into_iter()
            .filter(|b| expr.boolean(ctx, index, b, &mut cache))
            .collect();
        Some(out)
    });
    Some(Box::new(steps.flatten()))
}

/// `FILTER(e) GRAPH ?var { inner }` through an index that covers the named
/// graphs, on a quad-index file: every row the filter accepts has a candidate
/// subject (the index saw every named graph's literals), and that subject has
/// a quad in the row's graph — so a graph with no quad on a candidate subject
/// yields no accepted row. The walk visits only the graphs that do
/// ([`Rete::named_graphs_with_subjects`]: one pass over the graph-leading SPO
/// tiles instead of a view per graph), in the same order and with the same
/// rows per graph as the whole walk, and the original filter runs on them
/// unchanged (`EXISTS` and `?var` included). A per-graph file has no such pass
/// and keeps the whole walk.
fn graph_walk_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    var: &'q str,
    inner: &'q Plan,
    needles: &[Needle],
) -> Option<RowIter<'q>> {
    let header = ctx.rete.header();
    if !header.text_index_covers_named_graphs() || !header.has_quad_index() {
        return None;
    }
    // No single index to prove a predicate's objects literal over: a needle
    // through `STR` needs the filter's own proof here.
    let (_, cands) = contains_candidates(ctx, expr, inner, needles, None)?;
    if cands.is_empty() {
        // No covered literal holds the needle: no row can pass.
        return Some(Box::new(std::iter::empty()));
    }
    let ordinals = ctx.rete.named_graphs_with_subjects(&cands)?;
    let rows = graph_var_walk(ctx, nf, var, inner, ordinals.into_iter(), false);
    let mut cache = ExistsCache::new();
    Some(Box::new(
        rows.filter(move |b| expr.boolean(ctx, index, b, &mut cache)),
    ))
}

/// Does the filter confine the predicate variable `pv` to predicates the text
/// index covers? Read off the filter's REQUIRED conjuncts (its `&&` spine, as
/// for the needles): `?pv IN (…)`, `?pv = <c>` and `sameTerm(?pv, <c>)` bound
/// it to a set of constants — covered when the index covers each; `?pv NOT IN
/// (…)`, `?pv != <c>` and `!sameTerm(?pv, <c>)` rule constants out — enough
/// for an index that excludes predicates when every excluded one is ruled out.
/// A row the filter accepts satisfies every required conjunct, so its `?pv`
/// is then a covered predicate. Anything else (an `||`, a variable in an `IN`
/// list) proves nothing and leaves the pattern uncovered.
fn predicate_var_covered(
    expr: &FExpr,
    pv: &str,
    scope: &crate::text_index::TextIndexScope,
) -> bool {
    use crate::text_index::TextIndexPredicates;
    use std::collections::BTreeSet;

    fn is_pv(e: &FExpr, pv: &str) -> bool {
        matches!(e, FExpr::Var(v) if v == pv)
    }

    /// The constant of `?pv <op> c` or `c <op> ?pv`.
    fn pv_const<'e>(l: &'e FExpr, r: &'e FExpr, pv: &str) -> Option<&'e str> {
        match (l, r) {
            (FExpr::Var(v), FExpr::Const(c)) | (FExpr::Const(c), FExpr::Var(v)) if v == pv => {
                Some(c)
            }
            _ => None,
        }
    }

    fn allow<'e>(set: BTreeSet<&'e str>, allowed: &mut Option<BTreeSet<&'e str>>) {
        *allowed = Some(match allowed.take() {
            None => set,
            Some(acc) => acc.intersection(&set).copied().collect(),
        });
    }

    fn walk<'e>(
        e: &'e FExpr,
        pv: &str,
        allowed: &mut Option<BTreeSet<&'e str>>,
        excluded: &mut BTreeSet<&'e str>,
    ) {
        match e {
            FExpr::And(a, b) => {
                walk(a, pv, allowed, excluded);
                walk(b, pv, allowed, excluded);
            }
            FExpr::In(x, list) if is_pv(x, pv) => {
                let consts: Option<BTreeSet<&str>> = list
                    .iter()
                    .map(|m| match m {
                        FExpr::Const(c) => Some(c.as_str()),
                        _ => None,
                    })
                    .collect();
                if let Some(set) = consts {
                    allow(set, allowed);
                }
            }
            FExpr::Compare(Op::Eq, l, r) | FExpr::SameTerm(l, r) => {
                if let Some(c) = pv_const(l, r, pv) {
                    allow(BTreeSet::from([c]), allowed);
                }
            }
            FExpr::Compare(Op::Ne, l, r) => {
                if let Some(c) = pv_const(l, r, pv) {
                    excluded.insert(c);
                }
            }
            FExpr::Not(inner) => match inner.as_ref() {
                // NOT IN is false as soon as one member equals `?pv`, so each
                // constant member is ruled out whatever the others are.
                FExpr::In(x, list) if is_pv(x, pv) => {
                    excluded.extend(list.iter().filter_map(|m| match m {
                        FExpr::Const(c) => Some(c.as_str()),
                        _ => None,
                    }));
                }
                FExpr::Compare(Op::Eq, l, r) | FExpr::SameTerm(l, r) => {
                    if let Some(c) = pv_const(l, r, pv) {
                        excluded.insert(c);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    let mut allowed: Option<BTreeSet<&str>> = None;
    let mut excluded: BTreeSet<&str> = BTreeSet::new();
    walk(expr, pv, &mut allowed, &mut excluded);
    if let Some(set) = allowed {
        return set.iter().all(|p| scope.covers_predicate(p));
    }
    match &scope.predicates {
        TextIndexPredicates::All => true,
        TextIndexPredicates::Except(left_out) => {
            left_out.iter().all(|p| excluded.contains(p.as_str()))
        }
        TextIndexPredicates::Only(_) => false,
    }
}

/// Does `e` contain an `EXISTS` anywhere — the one part of an expression that
/// reads the active graph?
pub(super) fn expr_has_exists(e: &FExpr) -> bool {
    match e {
        FExpr::Exists(_) => true,
        FExpr::Var(_) | FExpr::Const(_) | FExpr::Bound(_) => false,
        FExpr::Arith(_, a, b)
        | FExpr::SameTerm(a, b)
        | FExpr::Compare(_, a, b)
        | FExpr::And(a, b)
        | FExpr::Or(a, b) => expr_has_exists(a) || expr_has_exists(b),
        FExpr::Not(a) => expr_has_exists(a),
        FExpr::If(c, t, f) => expr_has_exists(c) || expr_has_exists(t) || expr_has_exists(f),
        FExpr::In(x, list) => expr_has_exists(x) || list.iter().any(expr_has_exists),
        FExpr::Func(_, args) | FExpr::Coalesce(args) => args.iter().any(expr_has_exists),
    }
}

/// May the TEXT_INDEX bound a scan of `index`? Its candidate subjects are a
/// sound over-approximation only over the literals it indexed. Every index
/// covers the file's **default graph**; the named graphs only when it was built
/// with `--text-index-graphs all`, which the header says
/// ([`crate::header::FLAG_TEXT_INDEX_NAMED_GRAPHS`]). Inside `GRAPH <g> { … }`,
/// under `FROM <g>`, or over the union default graph, a default-scope index
/// leaves out every subject whose literal lives in a named graph, and seeding
/// the scan with its candidates silently returns nothing (`FILTER(CONTAINS(…))`
/// inside `GRAPH` answered 0 rows while `BIND(CONTAINS(…))` found them). The
/// active index is the file's default index exactly when the active graph is
/// the default graph (a `FROM`/union merge, or a named graph, is a different
/// object). Decided from the header alone, so a declined pushdown never faults
/// the token table; the predicates the scope covers are checked per pattern,
/// by the caller.
pub(super) fn text_index_covers(ctx: &Ctx, index: &GraphIndex) -> bool {
    std::ptr::eq(index, ctx.rete.default_index())
        || ctx.rete.header().text_index_covers_named_graphs()
}

/// The required-spine `Bgp` that [`inject_contains_seed`] will wrap — same
/// traversal, exposed so the pushdown can prefetch that BGP's probe tiles.
fn find_seed_bgp<'p>(plan: &'p Plan, sv: &str) -> Option<&'p [TriplePattern]> {
    match plan {
        Plan::Bgp(patterns) => patterns
            .iter()
            .any(|p| matches!(&p.s, PatternTerm::Var(s) if s == sv))
            .then_some(patterns.as_slice()),
        Plan::Join(l, r) => find_seed_bgp(l, sv).or_else(|| find_seed_bgp(r, sv)),
        Plan::LeftJoin(l, _, _) => find_seed_bgp(l, sv),
        Plan::Filter(_, inner) => find_seed_bgp(inner, sv),
        _ => None,
    }
}

/// The subject variable of a pattern binding `cv` as its object, with the
/// pattern's predicate term — searched over the plan's REQUIRED spine only:
/// both `Join` sides, a `LeftJoin`'s left, a nested `Filter`'s inner, and
/// `Bgp` leaves. (A pattern inside an OPTIONAL's right side never *requires*
/// the binding, so seeding there is left alone.)
fn contains_subject_var<'p>(plan: &'p Plan, cv: &str) -> Option<(String, &'p PatternTerm)> {
    match plan {
        Plan::Bgp(patterns) => patterns.iter().find_map(|p| match (&p.s, &p.o) {
            (PatternTerm::Var(s), PatternTerm::Var(o)) if o == cv => Some((s.clone(), &p.p)),
            _ => None,
        }),
        Plan::Join(l, r) => contains_subject_var(l, cv).or_else(|| contains_subject_var(r, cv)),
        Plan::LeftJoin(l, _, _) => contains_subject_var(l, cv),
        Plan::Filter(_, inner) => contains_subject_var(inner, cv),
        _ => None,
    }
}

/// Rebuild `plan` with the first required-spine `Bgp` that binds a pattern
/// `(?sv, _, ?_)`-with-subject-`sv` wrapped as `Join(values, bgp)` — the seed
/// lands exactly where the candidate subjects constrain the scan. Mirrors
/// [`contains_subject_var`]'s traversal so the two always agree on the target.
fn inject_contains_seed(plan: &Plan, sv: &str, values: &Plan) -> Option<Plan> {
    match plan {
        Plan::Bgp(patterns) => {
            if patterns
                .iter()
                .any(|p| matches!(&p.s, PatternTerm::Var(s) if s == sv))
            {
                Some(Plan::Join(Box::new(values.clone()), Box::new(plan.clone())))
            } else {
                None
            }
        }
        Plan::Join(l, r) => {
            if let Some(nl) = inject_contains_seed(l, sv, values) {
                Some(Plan::Join(Box::new(nl), r.clone()))
            } else {
                inject_contains_seed(r, sv, values).map(|nr| Plan::Join(l.clone(), Box::new(nr)))
            }
        }
        Plan::LeftJoin(l, r, c) => inject_contains_seed(l, sv, values)
            .map(|nl| Plan::LeftJoin(Box::new(nl), r.clone(), c.clone())),
        Plan::Filter(e, inner) => {
            inject_contains_seed(inner, sv, values).map(|ni| Plan::Filter(e.clone(), Box::new(ni)))
        }
        _ => None,
    }
}

/// The conjuncts of a filter condition.
fn conjuncts<'e>(e: &'e FExpr, out: &mut Vec<&'e FExpr>) {
    match e {
        FExpr::And(a, b) => {
            conjuncts(a, out);
            conjuncts(b, out);
        }
        other => out.push(other),
    }
}

/// `sameTerm(SUBJECT(?v), <const>)` (or `PREDICATE`): the variable, which part
/// of the triple, and the constant.
fn quoted_part(e: &FExpr) -> Option<(&str, Builtin, &str)> {
    let FExpr::SameTerm(a, b) = e else {
        return None;
    };
    let (acc, c) = match (&**a, &**b) {
        (acc @ FExpr::Func(..), FExpr::Const(c)) | (FExpr::Const(c), acc @ FExpr::Func(..)) => {
            (acc, c)
        }
        _ => return None,
    };
    match acc {
        FExpr::Func(f @ (Builtin::Subject | Builtin::Predicate), args) if args.len() == 1 => {
            match &args[0] {
                FExpr::Var(v) => Some((v, *f, c)),
                _ => None,
            }
        }
        _ => None,
    }
}

/// `plan` with the first required-spine BGP that mentions `v` joined to `values`
/// (through the `BIND`s and filters around it): the seed lands where the
/// candidates constrain a scan.
fn inject_values(plan: &Plan, v: &str, values: &Plan) -> Option<Plan> {
    let mentions = |t: &PatternTerm| matches!(t, PatternTerm::Var(x) if x == v);
    match plan {
        Plan::Bgp(patterns) => patterns
            .iter()
            .any(|p| mentions(&p.s) || mentions(&p.o))
            .then(|| Plan::Join(Box::new(values.clone()), Box::new(plan.clone()))),
        Plan::Extend(x, e, inner) => inject_values(inner, v, values)
            .map(|ni| Plan::Extend(x.clone(), e.clone(), Box::new(ni))),
        Plan::Filter(e, inner) => {
            inject_values(inner, v, values).map(|ni| Plan::Filter(e.clone(), Box::new(ni)))
        }
        _ => None,
    }
}

/// The BGP [`inject_values`] would seed.
fn seeded_bgp<'p>(plan: &'p Plan, v: &str) -> Option<&'p [TriplePattern]> {
    let mentions = |t: &PatternTerm| matches!(t, PatternTerm::Var(x) if x == v);
    match plan {
        Plan::Bgp(patterns) => patterns
            .iter()
            .any(|p| mentions(&p.s) || mentions(&p.o))
            .then_some(patterns.as_slice()),
        Plan::Extend(_, _, inner) | Plan::Filter(_, inner) => seeded_bgp(inner, v),
        _ => None,
    }
}

/// `FILTER(sameTerm(SUBJECT(?qt), <s>) && sameTerm(PREDICATE(?qt), <p>) …)` over
/// a BGP that scans `?qt`: that is what `<< <s> <p> ?o >> <q> ?x` lowers to, and
/// so does the SPARQL 1.2 reifier `?r rdf:reifies <<( <s> <p> ?o )>>`. Read as
/// written, the scan returns every `<q>` triple (or every `rdf:reifies` one) to
/// throw most of them away: 1.9 s at 2 million annotations, minutes at 532
/// million.
///
/// A quoted triple's token is `<<` + s + ` ` + p + ` ` + o + `>>`, and quoted
/// triples sort by token, so those that start with `<<s p ` are one run of ids
/// in each section of the dictionary ([`crate::Dictionary::quoted_triples_with_prefix`]).
/// They are found in a few chunk reads and joined to the BGP as a `VALUES`,
/// which the join probes one by one. The filter then runs on the rows as
/// before, so a candidate that does not match costs nothing but its probe.
///
/// `None` (the plan as written) when the filter has no constant subject, the
/// dictionary cannot say (an edit overlay, a chunk it cannot read), or the
/// candidates are not few enough, next to what the BGP scans, to be probed.
fn quoted_prefix_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
) -> Option<RowIter<'q>> {
    let mut parts = Vec::new();
    conjuncts(expr, &mut parts);
    let mut found: Option<(&str, &str, Option<&str>)> = None;
    for c in &parts {
        let Some((v, which, constant)) = quoted_part(c) else {
            continue;
        };
        if constant.starts_with("<<") && !constant.ends_with(">>") {
            continue;
        }
        let entry = found.get_or_insert((v, "", None));
        if entry.0 != v {
            continue;
        }
        match which {
            Builtin::Subject => entry.1 = constant,
            _ => entry.2 = Some(constant),
        }
    }
    let (qt, subject, predicate) = found?;
    let iri = |t: &str| t.starts_with('<') && !t.starts_with("<<");
    if ctx.shard.active() || !iri(subject) || predicate.is_some_and(|p| !iri(p)) {
        return None;
    }
    let patterns = seeded_bgp(inner, qt)?;
    // A scan this small is cheaper than the lookups.
    let budget = crate::bgp::bgp_total_estimate(ctx, index, patterns)
        .and_then(crate::bgp::probe_row_budget)?;
    let prefix = match predicate {
        Some(p) => format!("<<{subject} {p} "),
        None => format!("<<{subject} "),
    };
    let dict = ctx.rete.dictionary();
    let nodes = dict.quoted_triples_with_prefix(&prefix, budget.min(1 << 16))?;
    let rows: Vec<Vec<Option<String>>> = nodes
        .iter()
        .filter_map(|&n| dict.node_term(n))
        .map(|t| vec![Some(t)])
        .collect();
    let values = Plan::Values(vec![qt.to_string()], rows);
    let seeded = inject_values(inner, qt, &values)?;
    let rows: Vec<Row> = crate::guard::collect_held(scan_filter(ctx, index, nf, expr, &seeded));
    Some(Box::new(rows.into_iter()))
}

fn values_pushdown(ctx: &Ctx, index: &GraphIndex, l: &Plan, r: &Plan) -> Option<Vec<Row>> {
    let (vals, patterns) = match (l, r) {
        (Plan::Values(v, rows), Plan::Bgp(p)) | (Plan::Bgp(p), Plan::Values(v, rows)) => {
            ((v, rows), p)
        }
        _ => return None,
    };
    let (vars, rows) = vals;
    // Only beneficial when a VALUES variable actually appears in the BGP (so the
    // substitution constrains the scan); a disjoint pair is a Cartesian product
    // better handled once by the hash join than re-scanned per VALUES row.
    let bgp_vars: std::collections::HashSet<&str> = patterns
        .iter()
        .flat_map(|p| [&p.s, &p.p, &p.o])
        .filter_map(|t| match t {
            PatternTerm::Var(v) => Some(v.as_str()),
            PatternTerm::Const(_) => None,
        })
        .collect();
    if !vars.iter().any(|v| bgp_vars.contains(v.as_str())) {
        return None;
    }
    let mut out = Vec::new();
    for row in rows {
        // The bound variables from this VALUES row (UNDEF entries stay variable).
        let input: Vec<(String, String)> = vars
            .iter()
            .zip(row.iter())
            .filter_map(|(v, val)| val.as_ref().map(|t| (v.clone(), t.clone())))
            .collect();
        let subst = substitute_patterns(patterns, &input);
        // Re-attach this row's VALUES bindings (the substituted vars no longer
        // appear in the BGP result), then the BGP's own bindings.
        let mut base = ctx.slots.empty_row();
        for (v, t) in &input {
            if let Some(i) = ctx.slots.slot(v) {
                base[i] = Some(ctx.resolver.canon_term(t));
            }
        }
        for brow in eval_bgp_rows(ctx, index, &subst) {
            let mut merged = base.clone();
            for (slot, v) in brow.iter().enumerate() {
                if v.is_some() {
                    merged[slot] = v.clone();
                }
            }
            out.push(merged);
        }
    }
    Some(out)
}

/// Most rows of the bound side a join with a UNION may hold in memory to be
/// probed into every branch.
const UNION_PUSH_MAX_ROWS: usize = 1 << 17;

/// The BGP leaves of a UNION tree, or `None` if any branch is anything else.
fn union_bgp_leaves<'p>(plan: &'p Plan, out: &mut Vec<&'p [TriplePattern]>) -> bool {
    match plan {
        Plan::Union(a, b) => union_bgp_leaves(a, out) && union_bgp_leaves(b, out),
        Plan::Bgp(p) if !p.is_empty() => {
            out.push(p);
            true
        }
        _ => false,
    }
}

/// `other JOIN (A UNION B UNION ...)` with the other side's rows pushed into
/// the branches: each row probes each branch's BGP through the index with its
/// bindings substituted, so no branch is evaluated whole. Join distributes
/// over UNION, so the rows are the same multiset as the hash join's.
///
/// `VALUES ?r { ... } { ?r ?p ?v } UNION { ?r :hasContributor ?n . ?n ?p ?v }`
/// scanned the whole graph once per branch; this is thirty probes per branch.
///
/// Taken when every branch is a BGP that shares a certainly-bound variable
/// with the other side, some branch is large enough that probing can win, and
/// the other side holds no more rows than the cheapest such branch's probe
/// budget ([`crate::bgp::probe_row_budget`], capped at [`UNION_PUSH_MAX_ROWS`]).
/// Past that, `None`: the caller joins as before (the rows pulled to count
/// them are dropped; the other side is evaluated again).
fn union_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    r: &'q Plan,
) -> Option<RowIter<'q>> {
    let (other, union) = match (l, r) {
        (_, Plan::Union(..)) if !matches!(l, Plan::Union(..)) => (l, r),
        (Plan::Union(..), _) if !matches!(r, Plan::Union(..)) => (r, l),
        _ => return None,
    };
    let mut leaves = Vec::new();
    if !union_bgp_leaves(union, &mut leaves) {
        return None;
    }
    let n = ctx.slots.len();
    let cert = certain_bound(ctx, other, n);
    if !leaves.iter().all(|p| shares_certain_var(ctx, p, &cert)) {
        return None;
    }
    // Probing wins against the cheapest leaf that is worth planning around;
    // leaves under the probe floor are cheap to probe whatever the row count.
    let mut budget = usize::MAX;
    let mut fat = false;
    for p in &leaves {
        if let Some(est) = crate::bgp::bgp_total_estimate(ctx, index, p) {
            if let Some(b) = crate::bgp::probe_row_budget(est) {
                fat = true;
                budget = budget.min(b);
            }
        }
    }
    if !fat {
        return None;
    }
    if ctx.rete.index64().is_some() {
        return None;
    }
    let budget = budget.min(UNION_PUSH_MAX_ROWS);
    let rows: Vec<Row> = eval_plan_iter(ctx, index, nf, other)
        .take(budget + 1)
        .collect();
    if rows.len() > budget {
        return None;
    }
    let mut branches: Vec<std::sync::Arc<crate::bgp::ProbePlan>> = Vec::new();
    for p in &leaves {
        // An unknown constant empties that branch.
        if let Some(plan) = crate::bgp::ProbePlan::new(ctx, index, p, &cert) {
            branches.push(std::sync::Arc::new(plan));
        }
    }
    Some(Box::new(branches.into_iter().flat_map(move |plan| {
        // The seeds' first-pattern tiles are faulted a window ahead.
        crate::bgp::plan_windowed(ctx, index, &plan, Box::new(rows.clone().into_iter()))
            .flat_map(move |seed| crate::bgp::ProbeJoin::from_plan(ctx, index, &plan, seed))
    })))
}

/// Is a left row eliminated by a right row under `MINUS`? True iff they share at
/// least one bound slot and agree on every shared slot (SPARQL `MINUS`:
/// disjoint-domain rows never eliminate, and a disagreement keeps the left row).
fn minus_compatible(lb: &Row, rb: &Row) -> bool {
    let mut shared = false;
    for (l, r) in lb.iter().zip(rb.iter()) {
        if let (Some(v), Some(w)) = (l, r) {
            if v != w {
                return false;
            }
            shared = true;
        }
    }
    shared
}

/// The materialized right side of a `MINUS`, indexed by the slots the left
/// side always binds: right rows fully bound on the key are bucketed, the rest
/// scanned per left row, each checked with [`minus_compatible`].
struct MinusRight {
    right: Vec<Row>,
    jv: Vec<usize>,
    buckets: std::collections::HashMap<Vec<Val>, Vec<usize>>,
    partial: Vec<usize>,
}

impl MinusRight {
    /// `None` when the right side cannot eliminate anything: it is empty, or
    /// its domain is disjoint from everything the left side can bind.
    fn build(ctx: &Ctx, l: &Plan, right: Vec<Row>) -> Option<Self> {
        if right.is_empty() {
            return None;
        }
        let n = ctx.slots.len();
        let rmask = bound_mask(&right, n);
        // Disjoint domains => MINUS eliminates nothing.
        let lposs = possible_bound(ctx, l, n);
        if !(0..n).any(|i| lposs[i] && rmask[i]) {
            return None;
        }
        let lcert = certain_bound(ctx, l, n);
        let jv: Vec<usize> = (0..n).filter(|&i| lcert[i] && rmask[i]).collect();
        let mut buckets: std::collections::HashMap<Vec<Val>, Vec<usize>> =
            std::collections::HashMap::new();
        let mut partial: Vec<usize> = Vec::new();
        for (i, row) in right.iter().enumerate() {
            match jv
                .iter()
                .map(|&s| row[s].clone())
                .collect::<Option<Vec<Val>>>()
            {
                Some(k) => buckets.entry(k).or_default().push(i),
                None => partial.push(i),
            }
        }
        Some(MinusRight {
            right,
            jv,
            buckets,
            partial,
        })
    }

    fn eliminates(&self, lb: &Row) -> bool {
        match self
            .jv
            .iter()
            .map(|&s| lb[s].clone())
            .collect::<Option<Vec<Val>>>()
        {
            Some(k) => {
                let in_bucket = self
                    .buckets
                    .get(&k)
                    .is_some_and(|c| c.iter().any(|&i| minus_compatible(lb, &self.right[i])));
                in_bucket
                    || self
                        .partial
                        .iter()
                        .any(|&i| minus_compatible(lb, &self.right[i]))
            }
            // Missing a key slot (heterogeneous left): check every right row.
            None => self.right.iter().any(|rb| minus_compatible(lb, rb)),
        }
    }
}

/// `l MINUS r` in a shard of a grouped query run on several threads: the
/// anti-join of [`minus_iter`], its right side materialized and indexed once
/// for all shards ([`shared_hash_join`] is the same for a join).
fn shared_minus<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    node: usize,
    l: &'q Plan,
    r: &'q Plan,
) -> RowIter<'q> {
    let left = eval_plan_iter(ctx, index, nf, l);
    if ctx.shard.measuring() {
        return left;
    }
    let right = ctx.shard.shared(node, 0, || {
        MinusRight::build(ctx, l, eval_plan_in(ctx, index, nf, r))
    });
    if right.is_none() {
        return left;
    }
    Box::new(left.filter(move |lb| (*right).as_ref().is_none_or(|m| !m.eliminates(lb))))
}

/// `MINUS` as a streaming anti-join: the right side is materialized and indexed
/// by the slots the left side always binds ([`MinusRight`]); left rows then
/// stream through a filter.
///
/// A fat BGP right side that shares a certainly-bound variable with the left
/// is instead **probed per left row** ([`crate::bgp::CorrelatedProbe`]): a
/// left row is eliminated iff the BGP, with the row's bindings substituted,
/// has a solution, and a row binding none of the BGP's variables is kept
/// (disjoint domains). The rows are the same either way.
fn minus_iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    r: &'q Plan,
) -> RowIter<'q> {
    if let Plan::Bgp(patterns) = r {
        let lcert = certain_bound(ctx, l, ctx.slots.len());
        if let Some(corr) = crate::bgp::CorrelatedProbe::new(ctx, index, patterns, &lcert) {
            return Box::new(
                eval_plan_iter(ctx, index, nf, l)
                    .filter(move |lb| !(corr.shares(lb) && corr.probe(ctx, index, lb))),
            );
        }
    }
    let right: Vec<Row> = crate::guard::collect_held(eval_plan_iter(ctx, index, nf, r));
    match MinusRight::build(ctx, l, right) {
        None => eval_plan_iter(ctx, index, nf, l),
        Some(m) => Box::new(eval_plan_iter(ctx, index, nf, l).filter(move |lb| !m.eliminates(lb))),
    }
}

/// A streaming hash join: the right side is materialized into buckets keyed by
/// the slots both sides *always* bind; left rows are then pulled one at a time,
/// each probing its bucket â€” so a `LIMIT` above the join stops the left scan.
/// `optional = true` is a left join (OPTIONAL): a left row with no surviving
/// match is emitted unchanged, and `cond` (the OPTIONAL's filter) decides which
/// merges count as a match. `merge_rows` re-checks every shared slot, so
/// maybe-bound slots outside the bucket key stay exact.
/// The build side of a hash join: the right side's rows, bucketed on the
/// join slots. Rows are `Send + Sync`, so a query run as shards on several
/// threads builds it once and every shard probes the same table
/// ([`crate::row::Shard::shared`]).
pub(super) struct JoinTable {
    right: Vec<Row>,
    buckets: std::collections::HashMap<Vec<Val>, Vec<usize>>,
    /// Right rows not fully bound on `jv`: candidates for every left row.
    partial: Vec<usize>,
    jv: Vec<usize>,
}

impl JoinTable {
    /// Evaluate `r` whole and bucket it on the slots both `l` and `r`
    /// certainly bind.
    fn build(
        ctx: &Ctx,
        index: &GraphIndex,
        nf: Option<&[String]>,
        l: &Plan,
        r: &Plan,
        right: Vec<Row>,
    ) -> JoinTable {
        let _ = (index, nf);
        let n = ctx.slots.len();
        let jv: Vec<usize> = {
            let lcert = certain_bound(ctx, l, n);
            let rcert = certain_bound(ctx, r, n);
            let rmask = bound_mask(&right, n);
            (0..n)
                .filter(|&i| lcert[i] && rcert[i] && rmask[i])
                .collect()
        };
        let mut buckets: std::collections::HashMap<Vec<Val>, Vec<usize>> =
            std::collections::HashMap::new();
        let mut partial: Vec<usize> = Vec::new();
        for (i, row) in right.iter().enumerate() {
            // Building the hash table allocates without producing a row: a query
            // under a memory ceiling ([`crate::guard`]) stops here too.
            if crate::guard::check() {
                break;
            }
            match jv
                .iter()
                .map(|&s| row[s].clone())
                .collect::<Option<Vec<Val>>>()
            {
                Some(k) => buckets.entry(k).or_default().push(i),
                None => partial.push(i),
            }
        }
        JoinTable {
            right,
            buckets,
            partial,
            jv,
        }
    }
}

struct JoinIter<'q> {
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    left: RowIter<'q>,
    table: std::sync::Arc<JoinTable>,
    optional: bool,
    cond: Option<&'q FExpr>,
    cache: ExistsCache,
    cur_left: Option<Row>,
    candidates: Vec<usize>,
    ci: usize,
    matched: bool,
}

/// Does `other` certainly bind one of the path's endpoint variables? If so the
/// path can be driven from that binding (the cheap `(Const, _)` traversal in
/// [`eval_path`]) rather than enumerated from every node in the graph.
pub(super) fn path_endpoint_bound(
    ctx: &Ctx,
    other: &Plan,
    s: &PatternTerm,
    o: &PatternTerm,
) -> bool {
    let cb = certain_bound(ctx, other, ctx.slots.len());
    [s, o].into_iter().any(|t| match t {
        PatternTerm::Var(v) => ctx.slots.slot(v).is_some_and(|i| cb[i]),
        PatternTerm::Const(_) => false,
    })
}

/// Substitute the value of an endpoint variable, if `lrow` binds it, so the path
/// can be evaluated from a fixed constant endpoint.
fn fix_endpoint(ctx: &Ctx, t: &PatternTerm, lrow: &Row) -> PatternTerm {
    if let PatternTerm::Var(v) = t {
        if let Some(val) = ctx.slots.slot(v).and_then(|i| lrow[i].as_ref()) {
            if let Some(term) = ctx.resolver.str_once(val) {
                return PatternTerm::Const(term);
            }
        }
    }
    t.clone()
}

/// Would fixing `orig` to `fixed` invent a zero-length solution that the
/// uncorrelated evaluation never produces?
///
/// Fixing a variable endpoint turns `eval_path`'s `(?s, ?o)` arm into a
/// `(Const, _)` one, and the two differ on a term that is not a graph node: a
/// constant endpoint absent from the graph still gets the zero-length identity
/// (`:x :p* ?o` ⇒ `?o = :x`, §18.4 — a term written in the query), while the
/// variable form enumerates graph nodes only. So `VALUES ?v { 1 } ?v :p? ?v`
/// on an empty graph answered `?v = 1` instead of nothing (W3C
/// `property-path/values_and_path`, "ZeroOrX property paths should only return
/// terms in the graph and not also terms defined in the query").
///
/// Only when the *other* endpoint is a variable in the query too: with a
/// constant there, the uncorrelated form is itself a `(Const, _)` evaluation
/// whose self-binding the correlated one reproduces exactly. Without a
/// zero-length step a non-node start reaches nothing either way, so the
/// dictionary lookup is skipped.
fn invents_zero_length(
    ctx: &Ctx,
    spec: &PathAst,
    orig: &PatternTerm,
    fixed: &PatternTerm,
    other_orig: &PatternTerm,
) -> bool {
    match (orig, fixed, other_orig) {
        (PatternTerm::Var(_), PatternTerm::Const(t), PatternTerm::Var(_)) => {
            matches_zero_length(spec) && ctx.rete.dictionary().node_of_term(t).is_none()
        }
        _ => false,
    }
}

/// Correlated property-path join: for each row of the already-bound `bound`
/// side, fix any endpoint variable the path shares with it, evaluate the path
/// from that fixed endpoint, and merge. The cheap alternative to materializing
/// an unbounded whole-graph path and hash-joining. `optional`/`cond` give
/// `OPTIONAL { ?x <path> ?y }` left-join semantics (an unmatched left row is
/// emitted unchanged).
#[allow(clippy::too_many_arguments)]
fn correlated_path_join<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    bound: &'q Plan,
    subj: &'q PatternTerm,
    spec: &'q PathAst,
    obj: &'q PatternTerm,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> RowIter<'q> {
    Box::new(eval_plan_iter(ctx, index, nf, bound).flat_map(move |lrow| {
        let (s2, o2) = (
            fix_endpoint(ctx, subj, &lrow),
            fix_endpoint(ctx, obj, &lrow),
        );
        let mut cache = ExistsCache::new();
        let mut out: Vec<Row> = Vec::new();
        // Same multiset as the uncorrelated hash join: a variable endpoint
        // fixed to a non-node has no path solutions there (see
        // `invents_zero_length`).
        let phantom = invents_zero_length(ctx, spec, subj, &s2, obj)
            || invents_zero_length(ctx, spec, obj, &o2, subj);
        let paths = if phantom {
            Vec::new()
        } else {
            eval_path(ctx, index, &s2, spec, &o2)
        };
        for pr in paths {
            if let Some(m) = merge_rows(&lrow, &pr) {
                if cond.is_none_or(|f| f.boolean(ctx, index, &m, &mut cache)) {
                    out.push(m);
                }
            }
        }
        if optional && out.is_empty() {
            out.push(lrow);
        }
        out.into_iter()
    }))
}

fn join_iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    r: &'q Plan,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> RowIter<'q> {
    // With a BGP right side, skip materializing it and instead stream the left
    // and probe the right's patterns per row through the index (correlated
    // pushdown). Same multiset as the hash join. Taken in two cases:
    //  1. under a small demand bound (a LIMIT-driven query wants few rows, so
    //     per-row probes beat one-pass scans), or
    //  2. when the right BGP would materialize a FAT scan (its cheapest pattern
    //     spans many index tiles) while the left side certainly binds one of
    //     its variables. The hash join would build the whole fat predicate in
    //     memory — on a big remote graph that is the 32-bit wasm OOM behind
    //     `OPTIONAL { ?x schema:description ?d }` over 185M triples — whereas
    //     the probe faults only the rows the left side actually asks about.
    //  3. when the left side turns out to be far smaller than the right BGP:
    //     its rows are pulled first, up to the number that may still probe the
    //     BGP's cheapest pattern profitably (the rule a BGP applies between its
    //     own patterns), and if the left side ends within that budget it
    //     probes. `<work> frbr:partOf+ ?j . ?j a :Journal ; :title ?t ; …`
    //     finds three containers, yet hash-joined against every journal of a
    //     2.9 B-triple file and took 40 s and 3.2 GB; the three probe instead.
    //     Past the budget the rows already pulled feed the hash join.
    let mut left_pulled: Option<RowIter<'q>> = None;
    // `outer ⋈ SERVICE <file> { … }`: the outer rows pushed into the file as
    // bound lookups, or the block evaluated whole (see `service_file`).
    if matches!(r, Plan::Service { .. }) {
        match super::service_file::join(ctx, index, nf, l, r, optional, cond) {
            Ok(rows) => return rows,
            Err(pulled) => left_pulled = pulled,
        }
    } else if !optional && matches!(l, Plan::Service { .. }) {
        if let Ok(rows) = super::service_file::join(ctx, index, nf, r, l, false, cond) {
            return rows;
        }
    }
    // `l ⋈ GRAPH ?g { … }` with `?g` bound on the left: a lookup of that graph
    // per left row, never a walk of every graph.
    if let Plan::Graph(GraphTarget::Var(gv), inner) = r {
        if let Some(slot) = ctx.slots.slot(gv) {
            if possible_bound(ctx, l, ctx.slots.len())[slot] {
                return graph_bound_join(ctx, index, nf, l, r, slot, inner, optional, cond);
            }
        }
    }
    if let Plan::Bgp(patterns) = r {
        if !patterns.is_empty() && ctx.rete.index64().is_none() {
            let lcert = certain_bound(ctx, l, ctx.slots.len());
            let shares = shares_certain_var(ctx, patterns, &lcert);
            let mut probe = inlj_hint(ctx).is_some()
                || (shares
                    && (matches!(l, Plan::VectorQuery(_) | Plan::SpatialQuery(_))
                        || crate::bgp::bgp_min_estimate(ctx, index, patterns)
                            .is_none_or(|n| n >= crate::bgp::FAT_SCAN_ROWS)));
            let mut small_left: Option<Vec<Row>> = None;
            if !probe && shares {
                // The budget is set by what evaluating the BGP whole would read:
                // every pattern once (`bgp_total_estimate`), not just the
                // cheapest one, so a BGP of several mid-sized patterns joined
                // with a few rows (the journal query) probes.
                let budget = crate::bgp::bgp_total_estimate(ctx, index, patterns)
                    .and_then(crate::bgp::probe_row_budget);
                if let Some(budget) = budget {
                    let mut it = eval_plan_iter(ctx, index, nf, l);
                    let mut head: Vec<Row> = Vec::new();
                    let exhausted = loop {
                        if head.len() > budget {
                            break false;
                        }
                        match it.next() {
                            Some(row) => head.push(row),
                            None => break true,
                        }
                    };
                    if exhausted {
                        probe = true;
                        small_left = Some(head);
                    } else {
                        left_pulled = Some(Box::new(head.into_iter().chain(it)));
                    }
                }
            }
            if probe {
                return match ProbePlan::new(ctx, index, patterns, &lcert) {
                    Some(plan) => {
                        // Fat-gate path (no small demand bound): the left side
                        // is the small one by construction — materialize it and
                        // batch-fault every tile its probes will touch in a few
                        // coalesced reads instead of one blocking round trip
                        // per row. The demand-bound path stays fully lazy
                        // (materializing would defeat its early exit).
                        let left: RowIter<'q> = if let Some(rows) = small_left {
                            Box::new(rows.into_iter())
                        } else if inlj_hint(ctx).is_none() {
                            let rows: Vec<Row> =
                                crate::guard::collect_held(eval_plan_iter(ctx, index, nf, l));
                            Box::new(rows.into_iter())
                        } else {
                            eval_plan_iter(ctx, index, nf, l)
                        };
                        // Either way the tiles the probes route to are faulted
                        // a window ahead of them (`Windowed`): a window starts
                        // small and doubles, so the demand-bound path stays
                        // lazy, and a long left side no longer overruns the
                        // tile cache.
                        let left = crate::bgp::plan_windowed(ctx, index, &plan, left);
                        Box::new(ProbedJoin {
                            ctx,
                            index,
                            left,
                            plan,
                            optional,
                            cond,
                            cache: ExistsCache::new(),
                            cur: None,
                        })
                    }
                    // An unknown constant empties the right side for every row.
                    None if optional => match small_left {
                        Some(rows) => Box::new(rows.into_iter()),
                        None => eval_plan_iter(ctx, index, nf, l),
                    },
                    None => Box::new(std::iter::empty()),
                };
            }
        }
    }
    // A right side that is BGPs, joins and OPTIONALs, seeded by the rows of a
    // small left side: a variable only some left rows bind, or an OPTIONAL
    // inside the right side, do not make it a whole scan (see `seeded`).
    if left_pulled.is_none()
        && matches!(r, Plan::Bgp(_) | Plan::Join(..) | Plan::LeftJoin(..))
        && !ctx.shard.active()
    {
        match super::seeded::join(ctx, index, nf, l, r, optional, cond) {
            Ok(rows) => return rows,
            Err(pulled) => left_pulled = pulled,
        }
    }
    // An entailed atom (OWL 2 QL) joined with a side that certainly binds all
    // of its variables is a semi-join: each left row checks the atom's sources
    // with its values substituted — a few point lookups — instead of the right
    // side enumerating every member of a class. Taken under a small demand
    // bound, or when enumerating would scan a fat extent. Same rows as the
    // hash join: the right side yields each binding once, and a left row that
    // already binds every variable merges with it exactly when it matches.
    if let Plan::DistinctUnion { vars, sources } = r {
        let lcert = certain_bound(ctx, l, ctx.slots.len());
        let all_bound = vars
            .iter()
            .all(|v| ctx.slots.slot(v).is_some_and(|s| lcert[s]));
        if all_bound
            && (inlj_hint(ctx).is_some()
                || super::distinct_union::scan_rows(ctx, index, vars, sources)
                    >= crate::bgp::FAT_SCAN_ROWS)
        {
            let mut cache = ExistsCache::new();
            return Box::new(eval_plan_iter(ctx, index, nf, l).filter(move |row| {
                optional
                    || (super::distinct_union::matches(ctx, index, vars, sources, row)
                        && cond.is_none_or(|f| f.boolean(ctx, index, row, &mut cache)))
            }));
        }
    }
    // A property path joined with a side that already binds one of its
    // endpoints: drive the path from that binding (the cheap `(Const, _)`
    // traversal in `eval_path`) instead of materializing an unbounded
    // `(?s, ?o)` path. The unbounded form enumerates *every* node in the graph
    // (`eval_path`'s Var/Var arm), which on a large remote graph buries the
    // 32-bit WASM heap and faults the whole geometry/asWKT index — the cause of
    // a "null function" crash on e.g. `?x rdfs:label ?l ; geo:hasGeometry/geo:asWKT ?w`.
    // Same multiset as the hash join below.
    if let Plan::Path(s, spec, o) = r {
        if path_endpoint_bound(ctx, l, s, o) {
            return correlated_path_join(ctx, index, nf, l, s, spec, o, optional, cond);
        }
    }
    if !optional {
        if let Plan::Path(s, spec, o) = l {
            if path_endpoint_bound(ctx, r, s, o) {
                return correlated_path_join(ctx, index, nf, r, s, spec, o, false, cond);
            }
        }
    }
    // Build the right side first: an empty build side short-circuits without
    // ever constructing (or scanning) the left side.
    let right: Vec<Row> = crate::guard::collect_held(eval_plan_iter(ctx, index, nf, r));
    let left = move || left_pulled.unwrap_or_else(|| eval_plan_iter(ctx, index, nf, l));
    if right.is_empty() {
        return if optional {
            left()
        } else {
            Box::new(std::iter::empty())
        };
    }
    let table = std::sync::Arc::new(JoinTable::build(ctx, index, nf, l, r, right));
    Box::new(JoinIter {
        ctx,
        index,
        left: left(),
        table,
        optional,
        cond,
        cache: ExistsCache::new(),
        cur_left: None,
        candidates: Vec::new(),
        ci: 0,
        matched: false,
    })
}

/// `l ⋈ r` (or `l OPTIONAL r`) in a shard of a grouped query run on several
/// threads: the hash join of [`join_iter`], with its build side made once for
/// all shards. The calling thread's dry run evaluates `r` and builds the
/// table; a worker finds it and streams its slice of `l` against it. Same
/// rows, in the same order, as the hash join over the whole of `l`.
#[allow(clippy::too_many_arguments)]
fn shared_hash_join<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    node: usize,
    l: &'q Plan,
    r: &'q Plan,
    optional: bool,
    cond: Option<&'q FExpr>,
) -> RowIter<'q> {
    // The measuring pass only needs the left side's scans.
    if ctx.shard.measuring() {
        return eval_plan_iter(ctx, index, nf, l);
    }
    let table = ctx.shard.shared(node, 0, || {
        let right = eval_plan_in(ctx, index, nf, r);
        JoinTable::build(ctx, index, nf, l, r, right)
    });
    let left = eval_plan_iter(ctx, index, nf, l);
    if table.right.is_empty() {
        return if optional {
            left
        } else {
            Box::new(std::iter::empty())
        };
    }
    Box::new(JoinIter {
        ctx,
        index,
        left,
        table,
        optional,
        cond,
        cache: ExistsCache::new(),
        cur_left: None,
        candidates: Vec::new(),
        ci: 0,
        matched: false,
    })
}

/// A correlated index-nested-loop join: left rows stream, and each one probes
/// the right side's BGP through the index with its bound values substituted
/// ([`ProbeJoin::from_plan`]). `optional`/`cond` follow the OPTIONAL semantics
/// of [`JoinIter`]. Chosen over the hash join only under a small demand bound.
struct ProbedJoin<'q> {
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    left: RowIter<'q>,
    plan: ProbePlan,
    optional: bool,
    cond: Option<&'q FExpr>,
    cache: ExistsCache,
    /// The current left row, its probe iterator, and whether a merge passed.
    cur: Option<(Row, ProbeJoin<'q>, bool)>,
}

impl Iterator for ProbedJoin<'_> {
    type Item = Row;

    fn next(&mut self) -> Option<Row> {
        loop {
            if let Some((_, probe, matched)) = &mut self.cur {
                for m in probe.by_ref() {
                    if self
                        .cond
                        .is_none_or(|f| f.boolean(self.ctx, self.index, &m, &mut self.cache))
                    {
                        *matched = true;
                        return Some(m);
                    }
                }
                let (l, _, matched) = self.cur.take().unwrap();
                if self.optional && !matched {
                    return Some(l);
                }
            }
            let l = self.left.next()?;
            let probe = ProbeJoin::from_plan(self.ctx, self.index, &self.plan, l.clone());
            self.cur = Some((l, probe, false));
        }
    }
}

impl Iterator for JoinIter<'_> {
    type Item = Row;

    fn next(&mut self) -> Option<Row> {
        loop {
            if let Some(left) = &self.cur_left {
                while self.ci < self.candidates.len() {
                    let ri = self.candidates[self.ci];
                    self.ci += 1;
                    if let Some(m) = merge_rows(left, &self.table.right[ri]) {
                        if self
                            .cond
                            .is_none_or(|f| f.boolean(self.ctx, self.index, &m, &mut self.cache))
                        {
                            self.matched = true;
                            return Some(m);
                        }
                    }
                }
                let l = self.cur_left.take().unwrap();
                if self.optional && !self.matched {
                    return Some(l);
                }
            }
            let l = self.left.next()?;
            self.candidates = match self
                .table
                .jv
                .iter()
                .map(|&s| l[s].clone())
                .collect::<Option<Vec<Val>>>()
            {
                Some(k) => {
                    let mut c = self.table.buckets.get(&k).cloned().unwrap_or_default();
                    c.extend_from_slice(&self.table.partial);
                    c
                }
                // The left row lacks a key slot: every right row is a candidate.
                None => (0..self.table.right.len()).collect(),
            };
            self.ci = 0;
            self.matched = false;
            self.cur_left = Some(l);
        }
    }
}

/// Is `plan` one triple pattern (inside at most `GRAPH <iri>`), so that every
/// row the scan yields reaches the projection? Under a FILTER, a join or any
/// other operator most scanned rows may be dropped, and decoding their terms
/// ahead ([`Ctx::decode_ahead`]) would fetch terms nothing ever reads.
fn is_bare_scan(plan: &Plan) -> bool {
    match plan {
        Plan::Bgp(pats) => pats.len() == 1,
        Plan::Graph(GraphTarget::Named(_), inner) => is_bare_scan(inner),
        _ => false,
    }
}
