//! Lowering: parse a SPARQL query with `spargebra` and translate its algebra
//! into the engine's [`Select`]/[`Plan`]/[`FExpr`] forms (SPEC.md §8). This is
//! the front end — it only builds plan/expression values; evaluation lives in
//! the parent module and its `eval`/`aggregate`/`path` siblings.

use super::*;

use super::sparql12::dir_token;
use crate::bgp::{PatternTerm, TriplePattern};
use crate::ingest::QuotedTripleSurface;
use spargebra::algebra::{
    AggregateExpression, AggregateFunction, Expression, Function, GraphPattern, OrderExpression,
    PropertyPathExpression, QueryDataset,
};
use spargebra::term::{NamedNodePattern, TermPattern, TriplePattern as SpTriplePattern};
use spargebra::Query;

/// Lower a graph pattern (with its solution modifiers) into a [`Select`].
pub(super) fn lower_pattern(pattern: &GraphPattern) -> Result<Select, SparqlError> {
    let mut sel = Select::default();
    let plan = build(pattern, &mut sel, false)?;
    sel.plan = plan;
    Ok(sel)
}

/// Lower a SELECT's pattern + dataset clause into a [`Select`].
pub(super) fn lower_select(
    pattern: &GraphPattern,
    dataset: &Option<QueryDataset>,
) -> Result<Select, SparqlError> {
    let mut sel = lower_pattern(pattern)?;
    if let Some(ds) = dataset {
        sel.from = ds.default.iter().map(|n| n.to_string()).collect();
        sel.from_named = ds
            .named
            .as_ref()
            .map(|gs| gs.iter().map(|n| n.to_string()).collect());
    }
    Ok(sel)
}

thread_local! {
    /// The surface the queries parsed on this thread are read under when they
    /// carry no `VERSION` declaration; set for the length of one evaluation by
    /// [`with_surface`] from [`super::QueryOpts::quoted_triple_syntax`].
    static SURFACE: std::cell::Cell<QuotedTripleSurface> =
        const { std::cell::Cell::new(QuotedTripleSurface::Rdf12) };
}

/// Run `f` with `surface` as the default reading of `<< s p o >>` in queries
/// parsed on this thread. Restores the previous one even if `f` unwinds (a
/// query stopped by its limits does).
pub(super) fn with_surface<R>(surface: QuotedTripleSurface, f: impl FnOnce() -> R) -> R {
    struct Restore(QuotedTripleSurface);
    impl Drop for Restore {
        fn drop(&mut self) {
            SURFACE.with(|s| s.set(self.0));
        }
    }
    let _restore = Restore(SURFACE.with(|s| s.replace(surface)));
    f()
}

/// Parse a SPARQL query — the single entry point, so every caller drops a
/// SPARQL-1.2 `VERSION` declaration, reads SPARQL 1.2 (reifiers, annotations,
/// triple terms, the direction functions — see [`super::sparql12`]) and reports
/// a uniform parse error.
pub(super) fn parse_query(query: &str) -> Result<Query, SparqlError> {
    let text = super::sparql12::translate(query, SURFACE.with(std::cell::Cell::get), false)?;
    super::parser03::parse_query(&text, None).map_err(|e| SparqlError::Parse(e.to_string()))
}

/// Parse a SPARQL Update the way `parse_query` parses a query: a leading
/// `VERSION`, SPARQL 1.2 reifiers and triple terms in `INSERT DATA` and
/// templates. `surface` is the reading when the text has no `VERSION`.
pub fn parse_update(
    text: &str,
    surface: QuotedTripleSurface,
) -> Result<spargebra::Update, SparqlError> {
    let text = super::sparql12::translate(text, surface, true)?;
    super::parser03::parse_update(&text, None).map_err(|e| SparqlError::Parse(e.to_string()))
}

/// Parse a SPARQL `SELECT` query and lower it to a [`Select`].
pub fn parse_select(query: &str) -> Result<Select, SparqlError> {
    let parsed = parse_query(query)?;
    match parsed {
        Query::Select {
            pattern, dataset, ..
        } => lower_select(&pattern, &dataset),
        _ => Err(SparqlError::Unsupported("only SELECT is supported")),
    }
}

/// Collect the **concrete predicate IRIs** a query constrains on — i.e. every
/// IRI that appears in the predicate position of a triple pattern, or as a plain
/// predicate inside a property path. Variable predicates (`?p`) and the special
/// `a` (`rdf:type`) keyword are normalized to their IRI tokens (`<…>`).
///
/// This is what `rete federate` uses to prune shards: a source whose predicate
/// set is disjoint from this set cannot contribute a row and can be skipped.
/// Returns an empty set when the query pins no concrete predicate (e.g. every
/// pattern uses a variable predicate) — callers should then query every source.
pub fn query_predicates(query: &str) -> Result<std::collections::BTreeSet<String>, SparqlError> {
    query_predicates_and_form(query).map(|(preds, _)| preds)
}

/// [`query_predicates`] plus the query form (`"select"`, `"ask"`, `"construct"`
/// or `"describe"`), from one parse.
pub(crate) fn query_predicates_and_form(
    query: &str,
) -> Result<(std::collections::BTreeSet<String>, &'static str), SparqlError> {
    let parsed = parse_query(query)?;
    let form = match &parsed {
        Query::Select { .. } => "select",
        Query::Ask { .. } => "ask",
        Query::Construct { .. } => "construct",
        Query::Describe { .. } => "describe",
    };
    let mut preds = std::collections::BTreeSet::new();
    let pattern = match &parsed {
        Query::Select { pattern, .. } => pattern,
        Query::Ask { pattern, .. } => pattern,
        Query::Construct { pattern, .. } => pattern,
        Query::Describe { pattern, .. } => pattern,
    };
    collect_pattern_predicates(pattern, &mut preds);
    Ok((preds, form))
}

/// Walk a `GraphPattern`, adding every concrete predicate IRI to `out`.
fn collect_pattern_predicates(p: &GraphPattern, out: &mut std::collections::BTreeSet<String>) {
    match p {
        GraphPattern::Bgp { patterns } => {
            for tp in patterns {
                if let NamedNodePattern::NamedNode(n) = &tp.predicate {
                    if super::text_query::is_text_query_predicate(n.as_str())
                        || super::vector_query::is_vector_query_predicate(n.as_str())
                        || super::spatial_query::is_spatial_query_predicate(n.as_str())
                    {
                        continue;
                    }
                    out.insert(n.to_string());
                }
            }
        }
        GraphPattern::Path {
            path: PropertyPathExpression::NamedNode(n),
            ..
        } => {
            out.insert(n.to_string());
        }
        GraphPattern::Path { path, .. } => collect_path_predicates(path, out),
        GraphPattern::Join { left, right }
        | GraphPattern::Union { left, right }
        | GraphPattern::Minus { left, right } => {
            collect_pattern_predicates(left, out);
            collect_pattern_predicates(right, out);
        }
        GraphPattern::LeftJoin { left, right, .. } => {
            collect_pattern_predicates(left, out);
            collect_pattern_predicates(right, out);
        }
        GraphPattern::Filter { inner, .. }
        | GraphPattern::Extend { inner, .. }
        | GraphPattern::OrderBy { inner, .. }
        | GraphPattern::Project { inner, .. }
        | GraphPattern::Distinct { inner }
        | GraphPattern::Reduced { inner }
        | GraphPattern::Slice { inner, .. }
        | GraphPattern::Group { inner, .. }
        | GraphPattern::Service { inner, .. }
        | GraphPattern::Graph { inner, .. } => collect_pattern_predicates(inner, out),
        _ => {}
    }
}

/// Walk a (non-plain) property-path expression for its concrete predicate IRIs.
fn collect_path_predicates(
    path: &PropertyPathExpression,
    out: &mut std::collections::BTreeSet<String>,
) {
    match path {
        PropertyPathExpression::NamedNode(n) => {
            out.insert(n.to_string());
        }
        PropertyPathExpression::Reverse(inner)
        | PropertyPathExpression::ZeroOrMore(inner)
        | PropertyPathExpression::OneOrMore(inner)
        | PropertyPathExpression::ZeroOrOne(inner) => collect_path_predicates(inner, out),
        PropertyPathExpression::Sequence(a, b) | PropertyPathExpression::Alternative(a, b) => {
            collect_path_predicates(a, out);
            collect_path_predicates(b, out);
        }
        PropertyPathExpression::NegatedPropertySet(_) => {}
    }
}

/// `FILTER(e)` over `inner`, with every conjunct of `e` that the left side of
/// an OPTIONAL decides on its own applied **there**.
///
/// A group's filters scope over the whole group, so `{ ?d :title ?t FILTER(...)
/// OPTIONAL { ?d :year ?y } }` is `Filter(e, LeftJoin(Bgp, Bgp))`: the filter
/// runs after the OPTIONAL, which then evaluates once per row of the left side
/// the filter is about to throw away (G33: a `CONTAINS` that keeps a few in a
/// million titles probed the year of every title it scanned). A conjunct whose
/// variables are all bound in every left row sees the same values on the merged
/// row, since the merge keeps the left row's bindings, so it accepts exactly
/// the rows it accepted above. It moves onto the base of the left spine
/// (`LeftJoin` binds nothing certainly beyond its left), where the CONTAINS
/// push-down and the lazy streaming see it. A conjunct that reads a variable the
/// OPTIONAL may bind, or holds an `EXISTS` (which reads the whole row), stays.
fn filter_below_optional(expr: FExpr, mut inner: Plan) -> Plan {
    if !matches!(inner, Plan::LeftJoin(..)) {
        return Plan::Filter(expr, Box::new(inner));
    }
    // The base of the left spine, walked iteratively like `build_left_spine`.
    let mut base = &mut inner;
    while let Plan::LeftJoin(l, _, _) = base {
        base = &mut **l;
    }
    let certain = certain_var_names(base);
    let mut conjuncts = Vec::new();
    split_and(expr, &mut conjuncts);
    let (mut down, mut up) = (Vec::new(), Vec::new());
    for c in conjuncts {
        let mut vars = std::collections::BTreeSet::new();
        if expr_vars(&c, &mut vars) && vars.iter().all(|v| certain.contains(v)) {
            down.push(c);
        } else {
            up.push(c);
        }
    }
    if let Some(cond) = and_all(down) {
        let b = std::mem::replace(base, Plan::Bgp(Vec::new()));
        *base = Plan::Filter(cond, Box::new(b));
    }
    match and_all(up) {
        Some(cond) => Plan::Filter(cond, Box::new(inner)),
        None => inner,
    }
}

/// `FILTER(e)` over `inner`, with every conjunct of `e` that reads none of the
/// variables a chain of `BIND`s on top of `inner` assigns applied **below**
/// those BINDs (and from there below an OPTIONAL, [`filter_below_optional`]).
///
/// A group's filters scope over the whole group, so `{ ?x :p ?src FILTER(...)
/// BIND(f(?src) AS ?a) BIND(g(?src) AS ?b) }` is `Filter(e, Extend(Extend(Bgp)))`:
/// both BINDs ran on every row the filter was about to drop, and each computed
/// value was looked up in the dictionary. A BIND only adds its variable, so a
/// conjunct that does not read it accepts the same rows before it as after. A
/// conjunct that reads one of them, or holds an `EXISTS` (which reads the
/// whole row), stays on top.
fn filter_below_bind(expr: FExpr, mut inner: Plan) -> Plan {
    if !matches!(inner, Plan::Extend(..)) {
        return filter_below_optional(expr, inner);
    }
    let mut assigned = std::collections::BTreeSet::new();
    let mut base = &mut inner;
    while let Plan::Extend(v, _, below) = base {
        assigned.insert(v.clone());
        base = &mut **below;
    }
    let mut conjuncts = Vec::new();
    split_and(expr, &mut conjuncts);
    let (mut down, mut up) = (Vec::new(), Vec::new());
    for c in conjuncts {
        let mut vars = std::collections::BTreeSet::new();
        if expr_vars(&c, &mut vars) && vars.is_disjoint(&assigned) {
            down.push(c);
        } else {
            up.push(c);
        }
    }
    if let Some(cond) = and_all(down) {
        let b = std::mem::replace(base, Plan::Bgp(Vec::new()));
        *base = filter_below_optional(cond, b);
    }
    match and_all(up) {
        Some(cond) => Plan::Filter(cond, Box::new(inner)),
        None => inner,
    }
}

fn split_and(e: FExpr, out: &mut Vec<FExpr>) {
    match e {
        FExpr::And(a, b) => {
            split_and(*a, out);
            split_and(*b, out);
        }
        e => out.push(e),
    }
}

fn and_all(parts: Vec<FExpr>) -> Option<FExpr> {
    parts
        .into_iter()
        .reduce(|a, b| FExpr::And(Box::new(a), Box::new(b)))
}

/// The variables every solution of `plan` binds, by name: the same notion as
/// the evaluator's `certain_bound`, without a slot table and conservative
/// (a shape not listed binds nothing certainly).
fn certain_var_names(plan: &Plan) -> std::collections::BTreeSet<String> {
    fn add(t: &PatternTerm, out: &mut std::collections::BTreeSet<String>) {
        if let PatternTerm::Var(v) = t {
            out.insert(v.clone());
        }
    }
    let mut out = std::collections::BTreeSet::new();
    match plan {
        Plan::Bgp(patterns) => {
            for p in patterns {
                for t in [&p.s, &p.p, &p.o] {
                    add(t, &mut out);
                }
            }
        }
        Plan::Path(s, _, o) => {
            add(s, &mut out);
            add(o, &mut out);
        }
        Plan::Values(vars, rows) => {
            for (i, v) in vars.iter().enumerate() {
                if rows.iter().all(|r| r.get(i).is_some_and(Option::is_some)) {
                    out.insert(v.clone());
                }
            }
        }
        Plan::Filter(_, inner) | Plan::Extend(_, _, inner) => out = certain_var_names(inner),
        Plan::Join(l, r) => {
            out = certain_var_names(l);
            out.extend(certain_var_names(r));
        }
        Plan::LeftJoin(l, _, _) => out = certain_var_names(l),
        Plan::TextQuery(spec) => {
            add(&spec.subject, &mut out);
            for v in spec.score.iter().chain(&spec.literal) {
                out.insert(v.clone());
            }
        }
        Plan::VectorQuery(spec) => {
            add(&spec.subject, &mut out);
            for v in spec.score.iter().chain(&spec.literal) {
                out.insert(v.clone());
            }
        }
        Plan::SpatialQuery(spec) => {
            add(&spec.subject, &mut out);
            for v in spec.geom_var.iter().chain(&spec.dist_var) {
                out.insert(v.clone());
            }
        }
        _ => {}
    }
    out
}

/// Collect the variables `e` reads. `false` when it holds an `EXISTS`, which
/// reads the whole row.
fn expr_vars(e: &FExpr, out: &mut std::collections::BTreeSet<String>) -> bool {
    match e {
        FExpr::Var(v) | FExpr::Bound(v) => {
            out.insert(v.clone());
            true
        }
        FExpr::Const(_) => true,
        FExpr::Exists(_) => false,
        FExpr::Arith(_, a, b)
        | FExpr::SameTerm(a, b)
        | FExpr::Compare(_, a, b)
        | FExpr::And(a, b)
        | FExpr::Or(a, b) => expr_vars(a, out) && expr_vars(b, out),
        FExpr::Not(a) => expr_vars(a, out),
        FExpr::If(c, t, f) => expr_vars(c, out) && expr_vars(t, out) && expr_vars(f, out),
        FExpr::In(x, list) => expr_vars(x, out) && list.iter().all(|e| expr_vars(e, out)),
        FExpr::Func(_, args) | FExpr::Coalesce(args) => args.iter().all(|e| expr_vars(e, out)),
    }
}

/// Lower a left-deep chain of `Join` / `LeftJoin` **iteratively** (see the note
/// in `build`'s Join/LeftJoin arm). Walks the left spine collecting each
/// operator (its right side, and a LeftJoin's optional condition), lowers the
/// base and each right, then folds the plan back up — the identical plan tree
/// the recursive lowering would produce, but the spine costs O(1) call-stack
/// depth instead of one (large) frame per operand.
fn build_left_spine(p: &GraphPattern, sel: &mut Select) -> Result<Plan, SparqlError> {
    enum SpineOp {
        Join(Plan),
        LeftJoin(Plan, Option<FExpr>),
    }
    let mut ops: Vec<SpineOp> = Vec::new();
    let mut cur = p;
    loop {
        match cur {
            GraphPattern::Join { left, right } => {
                ops.push(SpineOp::Join(build(right, sel, true)?));
                cur = left;
            }
            GraphPattern::LeftJoin {
                left,
                right,
                expression,
            } => {
                let cond = expression.as_ref().map(convert_expr).transpose()?;
                ops.push(SpineOp::LeftJoin(build(right, sel, true)?, cond));
                cur = left;
            }
            _ => break,
        }
    }
    // `cur` now points at the spine's base (the first non-Join/LeftJoin node).
    let mut plan = build(cur, sel, true)?;
    // `ops` is outermost-first; fold innermost-first to rebuild the same tree.
    for op in ops.into_iter().rev() {
        plan = match op {
            SpineOp::Join(r) => Plan::Join(Box::new(plan), Box::new(r)),
            SpineOp::LeftJoin(r, c) => Plan::LeftJoin(Box::new(plan), Box::new(r), c),
        };
    }
    Ok(plan)
}

/// Build the evaluation [`Plan`] for a graph pattern, capturing the solution
/// modifiers (projection/DISTINCT/slice) into `sel` as transparent wrappers.
///
/// `in_where` is true once we have descended into the graph-pattern body (past
/// any pattern operator or a GROUP BY's inner). It decides where an `Extend`
/// (`BIND`) lands: an in-pattern BIND becomes an in-tree [`Plan::Extend`] so a
/// following FILTER/join sees it, while a top-level projection alias goes to the
/// post-evaluation [`Select::extends`] list (applied after any aggregation).
fn build(mut p: &GraphPattern, sel: &mut Select, mut in_where: bool) -> Result<Plan, SparqlError> {
    // Peel the transparent single-child solution modifiers ITERATIVELY. Each one
    // only records state into `sel` (or flips `in_where`) before descending to
    // its inner pattern, so a stack of Slice / ORDER BY / DISTINCT / projection /
    // GROUP BY / top-level BIND nests without one `build` stack frame per level.
    // With `build`'s large frame, that per-level recursion overflows iOS/iPad
    // Safari's small WASM call stack even on shallow queries — a plain
    // `GROUP BY … ORDER BY … LIMIT` is already four wrappers deep.
    loop {
        match p {
            GraphPattern::Distinct { inner } | GraphPattern::Reduced { inner } => {
                // Below the query's own projection (or anywhere inside the pattern
                // body) this modifier belongs to a nested SELECT, not to us — the
                // same rule the `Project` arm below already applies.
                if in_where || !sel.project.is_empty() {
                    return Ok(Plan::Subquery(Box::new(lower_pattern(p)?)));
                }
                sel.distinct = true;
                p = inner;
            }
            GraphPattern::Slice {
                inner,
                start,
                length,
            } => {
                // A sub-SELECT's LIMIT/OFFSET must not land on the outer query.
                // Peeling it here overwrote the outer slice *and* stole the inner
                // one before the nested `Project` could turn it into a subquery, so
                // `SELECT … WHERE { { SELECT … LIMIT 10 } } LIMIT 3` returned 10.
                if in_where || !sel.project.is_empty() {
                    return Ok(Plan::Subquery(Box::new(lower_pattern(p)?)));
                }
                sel.offset = *start;
                sel.limit = *length;
                p = inner;
            }
            // A *top-level* projection (a nested SELECT stays a subquery — handled
            // in the match below, where its guard still holds).
            GraphPattern::Project { inner, variables } if !in_where && sel.project.is_empty() => {
                for v in variables {
                    sel.project.push(v.as_str().to_string());
                }
                p = inner;
            }
            GraphPattern::Group {
                inner,
                variables,
                aggregates,
            } => {
                let by = variables.iter().map(|v| v.as_str().to_string()).collect();
                let mut aggs = Vec::with_capacity(aggregates.len());
                let mut pre: Vec<(String, FExpr)> = Vec::new();
                for (var, ae) in aggregates {
                    aggs.push((var.as_str().to_string(), convert_agg(ae, &mut pre)?));
                }
                sel.group = Some(GroupSpec { by, aggs, pre });
                in_where = true; // the group's inner *is* the WHERE pattern
                p = inner;
            }
            GraphPattern::OrderBy { inner, expression } => {
                for oe in expression {
                    let (e, desc) = match oe {
                        OrderExpression::Asc(e) => (e, false),
                        OrderExpression::Desc(e) => (e, true),
                    };
                    sel.order.push((convert_expr(e)?, desc));
                }
                p = inner;
            }
            // A top-level projection alias `(expr AS ?v)`; a BIND *inside* the
            // pattern stays in the plan tree (the match's `Extend` arm).
            GraphPattern::Extend {
                inner,
                variable,
                expression,
            } if !in_where => {
                sel.extends
                    .push((variable.as_str().to_string(), convert_expr(expression)?));
                p = inner;
            }
            _ => break,
        }
    }
    match p {
        GraphPattern::Bgp { patterns } => lower_bgp_text(patterns, &mut sel.star_counter),
        // Join and LeftJoin nest left-deep — `A . B OPTIONAL C OPTIONAL D` is
        // `LeftJoin(LeftJoin(Join(A,B),C),D)`. Recursing straight down that spine
        // costs one (large) stack frame per operand, which overflows the small
        // WASM call stack on iOS/iPad Safari for deep queries (several OPTIONALs)
        // — before any data is even fetched. Walk the spine ITERATIVELY instead:
        // collect its operators, build the base + each (shallow) right, then fold
        // the plan back up. Same plan tree, O(1) recursion depth for the spine.
        GraphPattern::Join { .. } | GraphPattern::LeftJoin { .. } => build_left_spine(p, sel),
        GraphPattern::Union { left, right } => Ok(Plan::Union(
            Box::new(build(left, sel, true)?),
            Box::new(build(right, sel, true)?),
        )),
        GraphPattern::Minus { left, right } => Ok(Plan::Minus(
            Box::new(build(left, sel, true)?),
            Box::new(build(right, sel, true)?),
        )),
        GraphPattern::Graph { name, inner } => {
            let target = match name {
                NamedNodePattern::NamedNode(n) => GraphTarget::Named(n.to_string()),
                NamedNodePattern::Variable(v) => GraphTarget::Var(v.as_str().to_string()),
            };
            Ok(Plan::Graph(target, Box::new(build(inner, sel, true)?)))
        }
        GraphPattern::Path {
            subject,
            path,
            object,
        } => Ok(Plan::Path(
            term_to_pattern(subject),
            lower_path(path)?,
            term_to_pattern(object),
        )),
        GraphPattern::Values {
            variables,
            bindings,
        } => {
            let vars = variables.iter().map(|v| v.as_str().to_string()).collect();
            let rows = bindings
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|g| g.as_ref().map(|t| dir_token(&t.to_string()).into_owned()))
                        .collect()
                })
                .collect();
            Ok(Plan::Values(vars, rows))
        }
        GraphPattern::Filter { expr, inner } => {
            // A filter sitting *above* a GROUP BY is a HAVING: it must run after
            // aggregation, not on the raw bindings.
            let had_group = sel.group.is_some();
            let inner_plan = build(inner, sel, true)?;
            let fexpr = convert_expr(expr)?;
            if sel.group.is_some() && !had_group {
                sel.having.push(fexpr);
                Ok(inner_plan)
            } else {
                Ok(filter_below_bind(fexpr, inner_plan))
            }
        }
        // Transparent solution-modifier wrappers: record and descend.
        GraphPattern::Project { inner, variables } => {
            // A Project reached *inside* the graph pattern (or after the query's
            // own projection is already set) is a nested SELECT: lower it into
            // its own independent `Select` and evaluate it as a subquery whose
            // projected solutions join with the surrounding pattern.
            if in_where || !sel.project.is_empty() {
                let sub = lower_pattern(p)?;
                return Ok(Plan::Subquery(Box::new(sub)));
            }
            for v in variables {
                sel.project.push(v.as_str().to_string());
            }
            build(inner, sel, in_where)
        }
        GraphPattern::Distinct { inner } | GraphPattern::Reduced { inner } => {
            if in_where || !sel.project.is_empty() {
                return Ok(Plan::Subquery(Box::new(lower_pattern(p)?)));
            }
            sel.distinct = true;
            build(inner, sel, in_where)
        }
        GraphPattern::Slice {
            inner,
            start,
            length,
        } => {
            if in_where || !sel.project.is_empty() {
                return Ok(Plan::Subquery(Box::new(lower_pattern(p)?)));
            }
            sel.offset = *start;
            sel.limit = *length;
            build(inner, sel, in_where)
        }
        GraphPattern::Group {
            inner,
            variables,
            aggregates,
        } => {
            let by = variables.iter().map(|v| v.as_str().to_string()).collect();
            let mut aggs = Vec::with_capacity(aggregates.len());
            let mut pre: Vec<(String, FExpr)> = Vec::new();
            for (var, ae) in aggregates {
                aggs.push((var.as_str().to_string(), convert_agg(ae, &mut pre)?));
            }
            sel.group = Some(GroupSpec { by, aggs, pre });
            // The group's inner *is* the WHERE pattern — any BIND inside it must
            // run per-row before aggregation, so descend as in-pattern.
            build(inner, sel, true)
        }
        GraphPattern::Extend {
            inner,
            variable,
            expression,
        } => {
            let var = variable.as_str().to_string();
            let fexpr = convert_expr(expression)?;
            if in_where {
                // A BIND inside the graph pattern: keep it in the plan tree so a
                // following FILTER or join observes the bound variable.
                Ok(Plan::Extend(var, fexpr, Box::new(build(inner, sel, true)?)))
            } else {
                // A top-level projection alias `(expr AS ?v)`: applied after the
                // pattern (and after any aggregation) at projection time.
                sel.extends.push((var, fexpr));
                build(inner, sel, in_where)
            }
        }
        GraphPattern::OrderBy { inner, expression } => {
            for oe in expression {
                let (e, desc) = match oe {
                    OrderExpression::Asc(e) => (e, false),
                    OrderExpression::Desc(e) => (e, true),
                };
                sel.order.push((convert_expr(e)?, desc));
            }
            build(inner, sel, in_where)
        }
        // SPARQL 1.1 federated query: the inner pattern is not lowered — it is
        // re-serialized to SPARQL text (spargebra round-trips, prefixes already
        // expanded) and shipped verbatim to the endpoint at evaluation time.
        // Only the variables it can bind are collected, so the returned
        // solutions land in slots and join like any other operand.
        GraphPattern::Service {
            name,
            inner,
            silent,
        } => {
            let endpoint = match name {
                NamedNodePattern::NamedNode(n) => n.as_str().to_string(),
                NamedNodePattern::Variable(_) => {
                    return Err(SparqlError::Unsupported("SERVICE with a variable endpoint"))
                }
            };
            let mut vars = std::collections::BTreeSet::new();
            collect_pattern_variables(inner, &mut vars);
            let query = Query::Select {
                dataset: None,
                pattern: (**inner).clone(),
                base_iri: None,
            }
            .to_string();
            // Text the endpoint (or the file) reads again: triple terms, not
            // the engine's own `<< s p o >>` token spelling.
            let query = super::sparql12::spell_triple_terms(&query).into_owned();
            let mut scope = std::collections::BTreeSet::new();
            inner.on_in_scope_variable(|v| {
                scope.insert(v.as_str().to_string());
            });
            Ok(Plan::Service {
                silent: *silent,
                endpoint,
                vars: vars.into_iter().collect(),
                query,
                block: ServiceBlock(std::sync::Arc::new((**inner).clone())),
                scope: scope.into_iter().collect(),
            })
        }
    }
}

/// Collect the variables a graph pattern can bind — used to give a `SERVICE`
/// block's results their slots. Deliberately an **over-approximation** (e.g. a
/// nested SELECT's non-projected variables are included): an extra slot just
/// stays unbound, while a missed one would silently drop a returned binding.
fn collect_pattern_variables(p: &GraphPattern, out: &mut std::collections::BTreeSet<String>) {
    let term_var = |t: &TermPattern, out: &mut std::collections::BTreeSet<String>| {
        if let TermPattern::Variable(v) = t {
            out.insert(v.as_str().to_string());
        }
    };
    match p {
        GraphPattern::Bgp { patterns } => {
            for tp in patterns {
                term_var(&tp.subject, out);
                if let NamedNodePattern::Variable(v) = &tp.predicate {
                    out.insert(v.as_str().to_string());
                }
                term_var(&tp.object, out);
            }
        }
        GraphPattern::Path {
            subject, object, ..
        } => {
            term_var(subject, out);
            term_var(object, out);
        }
        GraphPattern::Values { variables, .. } => {
            for v in variables {
                out.insert(v.as_str().to_string());
            }
        }
        GraphPattern::Join { left, right }
        | GraphPattern::Union { left, right }
        | GraphPattern::Minus { left, right } => {
            collect_pattern_variables(left, out);
            collect_pattern_variables(right, out);
        }
        GraphPattern::LeftJoin { left, right, .. } => {
            collect_pattern_variables(left, out);
            collect_pattern_variables(right, out);
        }
        GraphPattern::Extend {
            inner, variable, ..
        } => {
            out.insert(variable.as_str().to_string());
            collect_pattern_variables(inner, out);
        }
        GraphPattern::Group {
            inner,
            variables,
            aggregates,
        } => {
            for v in variables {
                out.insert(v.as_str().to_string());
            }
            for (v, _) in aggregates {
                out.insert(v.as_str().to_string());
            }
            collect_pattern_variables(inner, out);
        }
        GraphPattern::Graph { name, inner } => {
            if let NamedNodePattern::Variable(v) = name {
                out.insert(v.as_str().to_string());
            }
            collect_pattern_variables(inner, out);
        }
        GraphPattern::Project { inner, variables } => {
            for v in variables {
                out.insert(v.as_str().to_string());
            }
            collect_pattern_variables(inner, out);
        }
        GraphPattern::Filter { inner, .. }
        | GraphPattern::OrderBy { inner, .. }
        | GraphPattern::Distinct { inner }
        | GraphPattern::Reduced { inner }
        | GraphPattern::Slice { inner, .. }
        | GraphPattern::Service { inner, .. } => collect_pattern_variables(inner, out),
    }
}

fn convert_agg(
    ae: &AggregateExpression,
    pre: &mut Vec<(String, FExpr)>,
) -> Result<Agg, SparqlError> {
    match ae {
        AggregateExpression::CountSolutions { distinct } => Ok(Agg::CountStar {
            distinct: *distinct,
        }),
        AggregateExpression::FunctionCall {
            name,
            expr,
            distinct,
        } => {
            let var = match expr {
                Expression::Variable(v) => v.as_str().to_string(),
                // Aggregate over an EXPRESSION (e.g. SUM(?a * 2), AVG(?x + ?y)):
                // compute it into a synthetic per-row column before grouping, then
                // aggregate that column — so all the aggregate machinery (and the
                // summary-safe COUNT path) keeps treating the argument as a slot.
                other => {
                    let name = format!("__agg{}", pre.len());
                    pre.push((name.clone(), convert_expr(other)?));
                    name
                }
            };
            Ok(match name {
                AggregateFunction::Count => Agg::Count(var, *distinct),
                AggregateFunction::Sum => Agg::Sum(var),
                AggregateFunction::Avg => Agg::Avg(var),
                AggregateFunction::Min => Agg::Min(var),
                AggregateFunction::Max => Agg::Max(var),
                AggregateFunction::Sample => Agg::Sample(var),
                AggregateFunction::GroupConcat { separator } => Agg::GroupConcat(
                    var,
                    separator.clone().unwrap_or_else(|| " ".to_string()),
                    *distinct,
                ),
                _ => return Err(SparqlError::Unsupported("aggregate function")),
            })
        }
    }
}

/// Lower a `spargebra` property path into a [`PathAst`].
fn lower_path(p: &PropertyPathExpression) -> Result<PathAst, SparqlError> {
    Ok(match p {
        PropertyPathExpression::NamedNode(n) => PathAst::Pred(n.to_string(), false),
        PropertyPathExpression::Reverse(inner) => reverse(lower_path(inner)?),
        PropertyPathExpression::OneOrMore(inner) => {
            PathAst::Rep(Box::new(lower_path(inner)?), Rep::OneOrMore)
        }
        PropertyPathExpression::ZeroOrMore(inner) => {
            PathAst::Rep(Box::new(lower_path(inner)?), Rep::ZeroOrMore)
        }
        PropertyPathExpression::ZeroOrOne(inner) => {
            PathAst::Rep(Box::new(lower_path(inner)?), Rep::ZeroOrOne)
        }
        PropertyPathExpression::Sequence(a, b) => {
            PathAst::Seq(Box::new(lower_path(a)?), Box::new(lower_path(b)?))
        }
        PropertyPathExpression::Alternative(a, b) => {
            PathAst::Alt(Box::new(lower_path(a)?), Box::new(lower_path(b)?))
        }
        PropertyPathExpression::NegatedPropertySet(preds) => {
            PathAst::NegatedSet(preds.iter().map(|n| n.to_string()).collect(), false)
        }
    })
}

/// How an extension function IRI lowers.
enum Lowering {
    /// A built-in with this many arguments (inclusive range).
    Func(Builtin, usize, usize),
    /// `a op b op c …` folded to the left, one argument or more.
    Fold(ArithOp),
    /// A binary operator.
    Bin(ArithOp),
}

/// The lowering of an XPath `math:` function or an OpenMath symbol IRI, or
/// `None` for any other IRI (an unknown one is an error further on, like any
/// unknown function).
fn extension_lowering(iri: &str) -> Option<Lowering> {
    use super::mathfn::{math_function, MATH_NS, OPENMATH_NS};
    if let Some(local) = iri.strip_prefix(MATH_NS) {
        let (b, lo, hi) = math_function(local)?;
        return Some(Lowering::Func(b, lo, hi));
    }
    let (cd, name) = iri.strip_prefix(OPENMATH_NS)?.split_once('#')?;
    let f = |b, n| Some(Lowering::Func(b, n, n));
    match (cd, name) {
        ("arith1", "plus") => Some(Lowering::Fold(ArithOp::Add)),
        ("arith1", "times") => Some(Lowering::Fold(ArithOp::Mul)),
        ("arith1", "minus") => Some(Lowering::Bin(ArithOp::Sub)),
        ("arith1", "divide") => Some(Lowering::Bin(ArithOp::Div)),
        ("arith1", "unary_minus") => f(Builtin::Neg, 1),
        ("arith1", "power") => f(Builtin::MathPow, 2),
        ("arith1", "root") => f(Builtin::OmRoot, 2),
        ("arith1", "abs") => f(Builtin::Abs, 1),
        ("transc1", "exp") => f(Builtin::MathExp, 1),
        ("transc1", "ln") => f(Builtin::MathLog, 1),
        ("transc1", "sin") => f(Builtin::MathSin, 1),
        ("transc1", "cos") => f(Builtin::MathCos, 1),
        ("transc1", "tan") => f(Builtin::MathTan, 1),
        ("transc1", "arcsin") => f(Builtin::MathAsin, 1),
        ("transc1", "arccos") => f(Builtin::MathAcos, 1),
        ("transc1", "arctan") => f(Builtin::MathAtan, 1),
        ("transc1", "log") => f(Builtin::OmLog, 2),
        ("nums1", "pi") => f(Builtin::MathPi, 0),
        ("nums1", "e") => f(Builtin::OmE, 0),
        ("rounding1", "floor") => f(Builtin::Floor, 1),
        ("rounding1", "ceiling") => f(Builtin::Ceil, 1),
        ("rounding1", "round") => f(Builtin::Round, 1),
        ("rounding1", "trunc") => f(Builtin::Trunc, 1),
        ("minmax1", "min") => Some(Lowering::Func(Builtin::OmMin, 1, usize::MAX)),
        ("minmax1", "max") => Some(Lowering::Func(Builtin::OmMax, 1, usize::MAX)),
        _ => None,
    }
}

/// Lower a call to an extension numeric function (see [`extension_lowering`]);
/// `Ok(None)` when `iri` is not one. A call with the wrong number of arguments
/// is an error that names the function.
fn lower_numeric_extension(iri: &str, params: &[Expression]) -> Result<Option<FExpr>, SparqlError> {
    let Some(how) = extension_lowering(iri) else {
        return Ok(None);
    };
    let (lo, hi) = match &how {
        Lowering::Func(_, lo, hi) => (*lo, *hi),
        Lowering::Fold(_) => (1, usize::MAX),
        Lowering::Bin(_) => (2, 2),
    };
    if params.len() < lo || params.len() > hi {
        let want = match (lo, hi) {
            (a, usize::MAX) => format!("at least {a}"),
            (a, b) if a == b => a.to_string(),
            (a, b) => format!("{a} to {b}"),
        };
        return Err(SparqlError::Parse(format!(
            "function <{iri}> takes {want} argument(s), got {}",
            params.len()
        )));
    }
    let mut args = params
        .iter()
        .map(convert_expr)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Some(match how {
        Lowering::Func(b, _, _) => FExpr::Func(b, args),
        Lowering::Bin(op) => {
            let r = args.pop().unwrap_or(FExpr::Const(String::new()));
            let l = args.pop().unwrap_or(FExpr::Const(String::new()));
            FExpr::Arith(op, Box::new(l), Box::new(r))
        }
        Lowering::Fold(op) => {
            let mut it = args.into_iter();
            let first = it.next().unwrap_or(FExpr::Const(String::new()));
            if it.len() == 0 {
                // One argument: the operator with its identity, so that a
                // non-number is still the type error it is anywhere else.
                let identity = if op == ArithOp::Add { "0" } else { "1" };
                return Ok(Some(FExpr::Arith(
                    op,
                    Box::new(first),
                    Box::new(FExpr::Const(identity.into())),
                )));
            }
            it.fold(first, |acc, e| FExpr::Arith(op, Box::new(acc), Box::new(e)))
        }
    }))
}

/// Translate a `spargebra` expression into the supported [`FExpr`] subset.
fn convert_expr(e: &Expression) -> Result<FExpr, SparqlError> {
    let bin = |op, l: &Expression, r: &Expression| -> Result<FExpr, SparqlError> {
        Ok(FExpr::Compare(
            op,
            Box::new(convert_expr(l)?),
            Box::new(convert_expr(r)?),
        ))
    };
    let arith = |op, l: &Expression, r: &Expression| -> Result<FExpr, SparqlError> {
        Ok(FExpr::Arith(
            op,
            Box::new(convert_expr(l)?),
            Box::new(convert_expr(r)?),
        ))
    };
    Ok(match e {
        Expression::Variable(v) => FExpr::Var(v.as_str().to_string()),
        Expression::NamedNode(n) => FExpr::Const(n.to_string()),
        Expression::Literal(l) => FExpr::Const(dir_token(&l.to_string()).into_owned()),
        Expression::Equal(l, r) => bin(Op::Eq, l, r)?,
        Expression::Greater(l, r) => bin(Op::Gt, l, r)?,
        Expression::GreaterOrEqual(l, r) => bin(Op::Ge, l, r)?,
        Expression::Less(l, r) => bin(Op::Lt, l, r)?,
        Expression::LessOrEqual(l, r) => bin(Op::Le, l, r)?,
        Expression::And(l, r) => FExpr::And(Box::new(convert_expr(l)?), Box::new(convert_expr(r)?)),
        Expression::Or(l, r) => FExpr::Or(Box::new(convert_expr(l)?), Box::new(convert_expr(r)?)),
        Expression::Not(inner) => FExpr::Not(Box::new(convert_expr(inner)?)),
        Expression::Bound(v) => FExpr::Bound(v.as_str().to_string()),
        Expression::Add(l, r) => arith(ArithOp::Add, l, r)?,
        Expression::Subtract(l, r) => arith(ArithOp::Sub, l, r)?,
        Expression::Multiply(l, r) => arith(ArithOp::Mul, l, r)?,
        Expression::Divide(l, r) => arith(ArithOp::Div, l, r)?,
        Expression::Coalesce(items) => match items.as_slice() {
            // `COALESCE(x)` is `x`; the parser wraps a parenthesised `+ - * /` in one
            // so that printing the algebra keeps the parentheses.
            [only] => convert_expr(only)?,
            _ => FExpr::Coalesce(
                items
                    .iter()
                    .map(convert_expr)
                    .collect::<Result<Vec<_>, _>>()?,
            ),
        },
        Expression::UnaryPlus(e) => convert_expr(e)?,
        // A function of its own: `0 - x` would turn `-0.0e0` into `0.0e0`.
        Expression::UnaryMinus(e) => FExpr::Func(Builtin::Neg, vec![convert_expr(e)?]),
        Expression::If(c, t, e) => FExpr::If(
            Box::new(convert_expr(c)?),
            Box::new(convert_expr(t)?),
            Box::new(convert_expr(e)?),
        ),
        Expression::In(e, list) => FExpr::In(
            Box::new(convert_expr(e)?),
            list.iter().map(convert_expr).collect::<Result<_, _>>()?,
        ),
        Expression::SameTerm(l, r) => {
            FExpr::SameTerm(Box::new(convert_expr(l)?), Box::new(convert_expr(r)?))
        }
        Expression::Exists(pattern) => {
            // Build the sub-plan with a throwaway Select (its modifiers don't
            // escape the EXISTS). The whole body is a WHERE pattern, so any BIND
            // must stay in-tree (the discarded `sub.extends` would be lost).
            let mut sub = Select::default();
            let plan = build(pattern, &mut sub, true)?;
            FExpr::Exists(Box::new(plan))
        }
        Expression::FunctionCall(func, params) => {
            // XPath `math:` functions and OpenMath symbols.
            if let Function::Custom(nn) = func {
                if let Some(e) = lower_numeric_extension(nn.as_str(), params)? {
                    return Ok(e);
                }
            }
            let builtin = match func {
                Function::Str => Builtin::Str,
                Function::Concat => Builtin::Concat,
                Function::SubStr => Builtin::SubStr,
                Function::StrBefore => Builtin::StrBefore,
                Function::StrAfter => Builtin::StrAfter,
                Function::StrLen => Builtin::StrLen,
                Function::UCase => Builtin::UCase,
                Function::LCase => Builtin::LCase,
                Function::Abs => Builtin::Abs,
                Function::Ceil => Builtin::Ceil,
                Function::Floor => Builtin::Floor,
                Function::Round => Builtin::Round,
                Function::Contains => Builtin::Contains,
                Function::StrStarts => Builtin::StrStarts,
                Function::StrEnds => Builtin::StrEnds,
                Function::IsIri => Builtin::IsIri,
                Function::IsBlank => Builtin::IsBlank,
                Function::IsLiteral => Builtin::IsLiteral,
                Function::IsNumeric => Builtin::IsNumeric,
                Function::Datatype => Builtin::Datatype,
                Function::Lang => Builtin::Lang,
                Function::Regex => Builtin::Regex,
                Function::LangMatches => Builtin::LangMatches,
                Function::StrDt => Builtin::StrDt,
                Function::StrLang => Builtin::StrLang,
                Function::Iri => Builtin::Iri,
                Function::EncodeForUri => Builtin::EncodeForUri,
                Function::Replace => Builtin::Replace,
                Function::Md5 => Builtin::Md5,
                Function::Sha1 => Builtin::Sha1,
                Function::Sha256 => Builtin::Sha256,
                Function::Sha384 => Builtin::Sha384,
                Function::Sha512 => Builtin::Sha512,
                Function::Year => Builtin::Year,
                Function::Month => Builtin::Month,
                Function::Day => Builtin::Day,
                Function::Hours => Builtin::Hours,
                Function::Minutes => Builtin::Minutes,
                Function::Seconds => Builtin::Seconds,
                Function::Timezone => Builtin::Timezone,
                Function::Tz => Builtin::Tz,
                Function::Rand => Builtin::Rand,
                Function::Uuid => Builtin::Uuid,
                Function::StrUuid => Builtin::StrUuid,
                Function::BNode => Builtin::BNode,
                // RDF-star / SPARQL-star.
                Function::Triple => Builtin::TripleTerm,
                Function::IsTriple => Builtin::IsTriple,
                Function::Subject => Builtin::Subject,
                Function::Predicate => Builtin::Predicate,
                Function::Object => Builtin::Object,
                // An `xsd:<type>(expr)` constructor parses as a call to the
                // datatype IRI — map the supported XSD casts.
                Function::Custom(nn) => match nn.as_str() {
                    "http://www.w3.org/2001/XMLSchema#integer" => Builtin::CastInteger,
                    "http://www.w3.org/2001/XMLSchema#decimal" => Builtin::CastDecimal,
                    "http://www.w3.org/2001/XMLSchema#float" => Builtin::CastFloat,
                    "http://www.w3.org/2001/XMLSchema#double" => Builtin::CastDouble,
                    "http://www.w3.org/2001/XMLSchema#boolean" => Builtin::CastBoolean,
                    "http://www.w3.org/2001/XMLSchema#string" => Builtin::CastString,
                    // SPARQL 1.2 base-direction functions: `sparql12::rewrite`
                    // spells them as these IRIs, which the pinned parser reads
                    // as a custom function call.
                    super::sparql12::FN_LANGDIR => Builtin::LangDir,
                    super::sparql12::FN_STRLANGDIR => Builtin::StrLangDir,
                    super::sparql12::FN_HASLANG => Builtin::HasLang,
                    super::sparql12::FN_HASLANGDIR => Builtin::HasLangDir,
                    // GeoSPARQL geof: functions.
                    "http://www.opengis.net/def/function/geosparql/sfContains" => {
                        Builtin::GeoSfContains
                    }
                    "http://www.opengis.net/def/function/geosparql/sfWithin" => {
                        Builtin::GeoSfWithin
                    }
                    "http://www.opengis.net/def/function/geosparql/sfIntersects" => {
                        Builtin::GeoSfIntersects
                    }
                    "http://www.opengis.net/def/function/geosparql/sfDisjoint" => {
                        Builtin::GeoSfDisjoint
                    }
                    "http://www.opengis.net/def/function/geosparql/sfEquals" => {
                        Builtin::GeoSfEquals
                    }
                    "http://www.opengis.net/def/function/geosparql/distance" => {
                        Builtin::GeoDistance
                    }
                    "http://www.opengis.net/def/function/geosparql/envelope" => {
                        Builtin::GeoEnvelope
                    }
                    // geo3: 3D extension of GeoSPARQL (see crate::geo3).
                    "https://w3id.org/rete/geo3/function/distance3D" => Builtin::Geo3Distance,
                    "https://w3id.org/rete/geo3/function/contains3D" => Builtin::Geo3Contains,
                    "https://w3id.org/rete/geo3/function/within3D" => Builtin::Geo3Within,
                    "https://w3id.org/rete/geo3/function/adjacent3D" => Builtin::Geo3Adjacent,
                    // Stored files (see crate::blob).
                    crate::blob::FN_SIZE => Builtin::BlobSize,
                    crate::blob::FN_TYPE => Builtin::BlobType,
                    crate::blob::FN_REF => Builtin::BlobRef,
                    crate::seal::FN_IS_SEALED => Builtin::IsSealed,
                    _ => return Err(SparqlError::UnsupportedFunction(nn.as_str().to_string())),
                },
                _ => return Err(SparqlError::Unsupported("built-in function")),
            };
            let args = params
                .iter()
                .map(convert_expr)
                .collect::<Result<Vec<_>, _>>()?;
            FExpr::Func(builtin, args)
        }
    })
}

fn convert(tp: &SpTriplePattern) -> TriplePattern {
    TriplePattern {
        s: term_to_pattern(&tp.subject),
        p: named_to_pattern(&tp.predicate),
        o: term_to_pattern(&tp.object),
    }
}

/// Whether a term position is an RDF-star quoted triple that carries INNER
/// VARIABLES (`<< ?s :p ?o >>`) — a fully-concrete one is a plain constant term.
fn is_var_quoted(t: &TermPattern) -> bool {
    matches!(t, TermPattern::Triple(inner) if ground_quoted_token(inner).is_none())
}

/// A quoted-triple pattern whose inner variables are also bound by plain
/// patterns of the same BGP, as in the SPARQL 1.2 expansion of an annotation
/// `?a ?b ?c {| :q ?v |}`, which is `?a ?b ?c . ?r rdf:reifies <<( ?a ?b ?c )>> .
/// ?r :q ?v`.
///
/// Lowered with a `sameTerm` filter per inner variable, `?r rdf:reifies ?qt` and
/// `?a ?b ?c` share no variable, so the BGP is a cross product of every reifier
/// with every triple. Built from the bound parts instead, `?qt` is
/// `TRIPLE(?a, ?b, ?c)`: the plain patterns that bind the inner variables run
/// first, `?qt` is bound by an `Extend` (which cannot fail, so it is a join key),
/// and the patterns that mention it join on it, one pass over each. Returns
/// `None` when a quoted pattern has an inner variable no plain pattern binds (or
/// a blank node), which keeps the single-BGP lowering.
fn lower_bgp_built(patterns: &[SpTriplePattern], counter: &mut usize) -> Option<Plan> {
    type Names = std::collections::BTreeSet<String>;
    let is_q = |tp: &SpTriplePattern| is_var_quoted(&tp.subject) || is_var_quoted(&tp.object);
    fn inner_vars(inner: &SpTriplePattern, out: &mut Names) {
        for t in [&inner.subject, &inner.object] {
            match t {
                TermPattern::Variable(v) => {
                    out.insert(v.as_str().to_string());
                }
                TermPattern::Triple(n) => inner_vars(n, out),
                _ => {}
            }
        }
        if let NamedNodePattern::Variable(v) = &inner.predicate {
            out.insert(v.as_str().to_string());
        }
    }
    let mut inside: Names = Default::default();
    for tp in patterns.iter().filter(|tp| is_q(tp)) {
        for t in [&tp.subject, &tp.object] {
            if let TermPattern::Triple(inner) = t {
                inner_vars(inner, &mut inside);
            }
        }
    }
    // The plain patterns that bind one of them go first; the rest of the plain
    // patterns join afterwards, with the ones that mention the quoted terms.
    let mut binders: Vec<&SpTriplePattern> = Vec::new();
    let mut rest: Vec<&SpTriplePattern> = Vec::new();
    let mut bound: Names = Default::default();
    for tp in patterns.iter().filter(|tp| !is_q(tp)) {
        let mut vars: Names = Default::default();
        for t in [&tp.subject, &tp.object] {
            if let TermPattern::Variable(v) = t {
                vars.insert(v.as_str().to_string());
            }
        }
        if let NamedNodePattern::Variable(v) = &tp.predicate {
            vars.insert(v.as_str().to_string());
        }
        if vars.iter().any(|v| inside.contains(v)) {
            bound.extend(vars);
            binders.push(tp);
        } else {
            rest.push(tp);
        }
    }
    if binders.is_empty() {
        return None;
    }
    fn part(t: &TermPattern, bound: &Names) -> Option<FExpr> {
        match t {
            TermPattern::NamedNode(n) => Some(FExpr::Const(n.to_string())),
            TermPattern::Literal(l) => Some(FExpr::Const(dir_token(&l.to_string()).into_owned())),
            TermPattern::Variable(v) => bound
                .contains(v.as_str())
                .then(|| FExpr::Var(v.as_str().to_string())),
            TermPattern::BlankNode(_) => None,
            TermPattern::Triple(inner) => match ground_quoted_token(inner) {
                Some(tok) => Some(FExpr::Const(tok)),
                None => triple_of(inner, bound),
            },
        }
    }
    fn triple_of(inner: &SpTriplePattern, bound: &Names) -> Option<FExpr> {
        let p = match &inner.predicate {
            NamedNodePattern::NamedNode(n) => FExpr::Const(n.to_string()),
            NamedNodePattern::Variable(v) => bound
                .contains(v.as_str())
                .then(|| FExpr::Var(v.as_str().to_string()))?,
        };
        Some(FExpr::Func(
            Builtin::QuotedToken,
            vec![part(&inner.subject, bound)?, p, part(&inner.object, bound)?],
        ))
    }

    let mut extends: Vec<(String, FExpr)> = Vec::new();
    let mut seen: std::collections::BTreeMap<String, String> = Default::default();
    let mut quoted: Vec<TriplePattern> = Vec::new();
    for tp in patterns.iter().filter(|tp| is_q(tp)) {
        let mut term = |t: &TermPattern| -> Option<PatternTerm> {
            if !is_var_quoted(t) {
                return Some(term_to_pattern(t));
            }
            let TermPattern::Triple(inner) = t else {
                return None;
            };
            let key = format!("{inner:?}");
            if let Some(v) = seen.get(&key) {
                return Some(PatternTerm::Var(v.clone()));
            }
            let expr = triple_of(inner, &bound)?;
            *counter += 1;
            let v = format!("__qt{counter}");
            seen.insert(key, v.clone());
            extends.push((v.clone(), expr));
            Some(PatternTerm::Var(v))
        };
        quoted.push(TriplePattern {
            s: term(&tp.subject)?,
            p: named_to_pattern(&tp.predicate),
            o: term(&tp.object)?,
        });
    }
    let mut left = Plan::Bgp(binders.into_iter().map(convert).collect());
    for (var, expr) in extends {
        left = Plan::Extend(var, expr, Box::new(left));
    }
    let right: Vec<TriplePattern> = quoted
        .into_iter()
        .chain(rest.into_iter().map(convert))
        .collect();
    Some(Plan::Join(Box::new(left), Box::new(Plan::Bgp(right))))
}

/// Lower a BGP, first taking out its magic-property patterns (`text:query`,
/// `rete:nearest` / `vec:nearest`, `fn#spatialIntersects` / `spatialWithin` /
/// `spatialNear`, and their RDF argument lists): each becomes a dedicated plan
/// node joined on the left of what remains, so its hits seed the rest of the BGP.
fn lower_bgp_text(patterns: &[SpTriplePattern], counter: &mut usize) -> Result<Plan, SparqlError> {
    let mut rest_vec: Option<Vec<SpTriplePattern>> = None;
    let mut magic_plans: Vec<Plan> = Vec::new();

    if let Some((specs, rem)) = super::text_query::extract(patterns)? {
        for spec in specs {
            magic_plans.push(Plan::TextQuery(Box::new(spec)));
        }
        rest_vec = Some(rem);
    }
    let cur = rest_vec.as_deref().unwrap_or(patterns);
    if let Some((specs, rem)) = super::vector_query::extract(cur)? {
        for spec in specs {
            magic_plans.push(Plan::VectorQuery(Box::new(spec)));
        }
        rest_vec = Some(rem);
    }
    let cur = rest_vec.as_deref().unwrap_or(patterns);
    if let Some((specs, rem)) = super::spatial_query::extract(cur)? {
        for spec in specs {
            magic_plans.push(Plan::SpatialQuery(Box::new(spec)));
        }
        rest_vec = Some(rem);
    }

    let Some(rest) = rest_vec else {
        return Ok(lower_bgp(patterns, counter));
    };
    let mut plan: Option<Plan> = None;
    for next in magic_plans {
        plan = Some(match plan {
            None => next,
            Some(left) => Plan::Join(Box::new(left), Box::new(next)),
        });
    }
    let mut plan = plan.unwrap_or_else(|| Plan::Bgp(Vec::new()));
    if !rest.is_empty() {
        plan = Plan::Join(Box::new(plan), Box::new(lower_bgp(&rest, counter)));
    }
    Ok(plan)
}

/// Lower a BGP, desugaring RDF-star quoted-triple patterns with inner variables
/// (Stage 3b). A quoted position `<< ?s :p ?o >>` is replaced by a fresh variable
/// `?__qtN`, and the plan is wrapped so the quoted triple's components are
/// constrained/bound: `FILTER(isTRIPLE(?__qtN))`, plus per component either a
/// `sameTerm` FILTER (a concrete inner term, or an inner variable that is also
/// bound by a regular pattern → a join) or a BIND via `Plan::Extend` (a fresh
/// inner variable). Nested quoting recurses. A BGP with no inner-variable quoted
/// pattern returns the plain `Plan::Bgp` unchanged (the hot path is untouched).
fn lower_bgp(patterns: &[SpTriplePattern], counter: &mut usize) -> Plan {
    if !patterns
        .iter()
        .any(|tp| is_var_quoted(&tp.subject) || is_var_quoted(&tp.object))
    {
        return Plan::Bgp(patterns.iter().map(convert).collect());
    }
    if let Some(plan) = lower_bgp_built(patterns, counter) {
        return plan;
    }

    // Variables appearing in a REGULAR (non-quoted) position are bound by a scan,
    // so an inner-quoted occurrence of one is a JOIN (FILTER sameTerm), not a BIND.
    let mut regular_vars: std::collections::BTreeSet<String> = Default::default();
    for tp in patterns {
        for t in [&tp.subject, &tp.object] {
            match t {
                TermPattern::Variable(v) => {
                    regular_vars.insert(v.as_str().to_string());
                }
                // A blank node in a pattern is a variable (see `term_to_pattern`).
                TermPattern::BlankNode(b) => {
                    regular_vars.insert(b.to_string());
                }
                _ => {}
            }
        }
        if let NamedNodePattern::Variable(v) = &tp.predicate {
            regular_vars.insert(v.as_str().to_string());
        }
    }

    let mut st = StarRewrite {
        counter,
        regular_vars,
        filters: Vec::new(),
        binds: Vec::new(),
        bound: Default::default(),
        seen: Default::default(),
    };
    let rewritten: Vec<TriplePattern> = patterns
        .iter()
        .map(|tp| TriplePattern {
            s: st.rewrite_term(&tp.subject),
            p: named_to_pattern(&tp.predicate),
            o: st.rewrite_term(&tp.object),
        })
        .collect();

    // Bgp innermost; each BIND (Extend) wraps it in the order recorded (a nested
    // `?__qtN` is bound before the component vars extracted from it); the combined
    // FILTER sits outermost — it may reference vars bound by those Extends.
    let mut plan = Plan::Bgp(rewritten);
    for (var, expr) in st.binds {
        plan = Plan::Extend(var, expr, Box::new(plan));
    }
    if let Some(cond) = st
        .filters
        .into_iter()
        .reduce(|a, b| FExpr::And(Box::new(a), Box::new(b)))
    {
        plan = Plan::Filter(cond, Box::new(plan));
    }
    plan
}

/// Scratch state for the quoted-pattern rewrite in [`lower_bgp`].
struct StarRewrite<'a> {
    counter: &'a mut usize,
    regular_vars: std::collections::BTreeSet<String>,
    filters: Vec<FExpr>,
    binds: Vec<(String, FExpr)>,
    bound: std::collections::BTreeSet<String>,
    /// Canonical quoted-triple text → the `__qtN` var already allocated for it,
    /// so a quoted triple that appears in more than one pattern (e.g.
    /// `<< s p o >> :a ?x ; :b ?y`, two annotations on one statement) REUSES the
    /// same var. Without this the two patterns share no variable and the BGP is
    /// a Cartesian product of every annotated triple against every other.
    seen: std::collections::BTreeMap<String, String>,
}

fn star_accessor(f: Builtin, qt: &str) -> FExpr {
    FExpr::Func(f, vec![FExpr::Var(qt.to_string())])
}
fn star_same(a: FExpr, b: FExpr) -> FExpr {
    FExpr::SameTerm(Box::new(a), Box::new(b))
}

impl StarRewrite<'_> {
    /// Rewrite a subject/object position; a quoted-with-vars becomes a fresh
    /// variable whose decomposition constraints are recorded.
    fn rewrite_term(&mut self, t: &TermPattern) -> PatternTerm {
        if is_var_quoted(t) {
            let TermPattern::Triple(inner) = t else {
                unreachable!("is_var_quoted implies Triple");
            };
            // Reuse the same fresh var for a quoted triple already seen in this
            // BGP, so repeated occurrences JOIN on it instead of forming a
            // Cartesian product (its decomposition constraints are added once).
            let key = format!("{inner:?}");
            if let Some(qt) = self.seen.get(&key) {
                return PatternTerm::Var(qt.clone());
            }
            *self.counter += 1;
            let qt = format!("__qt{}", self.counter);
            self.seen.insert(key, qt.clone());
            self.filters
                .push(FExpr::Func(Builtin::IsTriple, vec![FExpr::Var(qt.clone())]));
            self.decompose(inner, &qt);
            PatternTerm::Var(qt)
        } else {
            term_to_pattern(t)
        }
    }

    /// Constrain the three components of quoted triple `inner` against the
    /// variable `qt` that holds it.
    fn decompose(&mut self, inner: &SpTriplePattern, qt: &str) {
        self.constrain(&inner.subject, star_accessor(Builtin::Subject, qt));
        match &inner.predicate {
            NamedNodePattern::NamedNode(n) => self.filters.push(star_same(
                star_accessor(Builtin::Predicate, qt),
                FExpr::Const(n.to_string()),
            )),
            NamedNodePattern::Variable(v) => {
                self.constrain_var(v.as_str(), star_accessor(Builtin::Predicate, qt))
            }
        }
        self.constrain(&inner.object, star_accessor(Builtin::Object, qt));
    }

    fn constrain(&mut self, t: &TermPattern, acc: FExpr) {
        match t {
            TermPattern::NamedNode(n) => self
                .filters
                .push(star_same(acc, FExpr::Const(n.to_string()))),
            TermPattern::Literal(l) => self.filters.push(star_same(
                acc,
                FExpr::Const(dir_token(&l.to_string()).into_owned()),
            )),
            TermPattern::Variable(v) => self.constrain_var(v.as_str(), acc),
            TermPattern::BlankNode(b) => self.constrain_var(&b.to_string(), acc),
            TermPattern::Triple(nested) => {
                if let Some(tok) = ground_quoted_token(nested) {
                    self.filters.push(star_same(acc, FExpr::Const(tok)));
                } else {
                    // Nested quoted-with-vars: bind a fresh var to this accessor,
                    // assert it is a triple, then recurse.
                    *self.counter += 1;
                    let qt2 = format!("__qt{}", self.counter);
                    self.binds.push((qt2.clone(), acc));
                    self.filters.push(FExpr::Func(
                        Builtin::IsTriple,
                        vec![FExpr::Var(qt2.clone())],
                    ));
                    self.decompose(nested, &qt2);
                }
            }
        }
    }

    /// An inner variable: JOIN (FILTER sameTerm) if it is bound elsewhere,
    /// otherwise BIND it from the accessor.
    fn constrain_var(&mut self, name: &str, acc: FExpr) {
        let name = name.to_string();
        if self.regular_vars.contains(&name) || self.bound.contains(&name) {
            self.filters.push(star_same(acc, FExpr::Var(name)));
        } else {
            self.binds.push((name.clone(), acc));
            self.bound.insert(name);
        }
    }
}

fn term_to_pattern(t: &TermPattern) -> PatternTerm {
    match t {
        TermPattern::NamedNode(n) => PatternTerm::Const(n.to_string()),
        TermPattern::Literal(l) => PatternTerm::Const(dir_token(&l.to_string()).into_owned()),
        // A blank node in a query pattern is a non-distinguished variable (and
        // spargebra uses one as the join var when expanding fixed paths like
        // `a/b`). Its label is stable across occurrences, so it joins correctly.
        TermPattern::BlankNode(b) => PatternTerm::Var(b.to_string()),
        TermPattern::Variable(v) => PatternTerm::Var(v.as_str().to_string()),
        // RDF-star: a FULLY-CONCRETE quoted triple (`<< :s :p :o >>`) lowers to
        // its canonical dictionary token — an ordinary constant, matched by the
        // existing BGP engine (annotation lookup on a known statement). A quoted
        // pattern with INNER VARIABLES (`<< ?s :p ?o >>`) can't be a Const/Var
        // yet; that needs a `PatternTerm::Quoted` matcher (rdf-star Stage 3). For
        // now it lowers to a token that cannot exist in the dictionary, so it
        // matches nothing (empty result) rather than mis-matching.
        TermPattern::Triple(tp) => match ground_quoted_token(tp) {
            Some(tok) => PatternTerm::Const(tok),
            None => PatternTerm::Const("<< rdf-star inner-var pattern >>".to_string()),
        },
    }
}

/// The canonical `<< s p o >>` token for a quoted triple pattern, or `None` if
/// any inner term is a variable/blank (not yet a resolvable constant). Recurses
/// for nested quoting. Mirrors the ingest tokenizer + oxrdf's `Triple` Display.
fn ground_quoted_token(tp: &SpTriplePattern) -> Option<String> {
    fn ground(t: &TermPattern) -> Option<String> {
        match t {
            TermPattern::NamedNode(n) => Some(n.to_string()),
            TermPattern::Literal(l) => Some(dir_token(&l.to_string()).into_owned()),
            TermPattern::Triple(inner) => ground_quoted_token(inner),
            TermPattern::BlankNode(_) | TermPattern::Variable(_) => None,
        }
    }
    let s = ground(&tp.subject)?;
    let p = match &tp.predicate {
        NamedNodePattern::NamedNode(n) => n.to_string(),
        NamedNodePattern::Variable(_) => return None,
    };
    let o = ground(&tp.object)?;
    Some(format!("<<{s} {p} {o}>>"))
}

fn named_to_pattern(n: &NamedNodePattern) -> PatternTerm {
    match n {
        NamedNodePattern::NamedNode(nn) => PatternTerm::Const(nn.to_string()),
        NamedNodePattern::Variable(v) => PatternTerm::Var(v.as_str().to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_parsing_select_only_and_uniform_errors() {
        let q = "  # leading\n VERSION \"1.2\" SELECT * WHERE {}";
        assert!(parse_select(q).is_ok());
        // A `VERSION` after the prefixes is a declaration too (SPARQL 1.2's prologue).
        assert!(parse_select("PREFIX ex: <http://ex/> VERSION '1.2' SELECT * WHERE {}").is_ok());
        assert!(parse_select("VERSION invalid SELECT * WHERE {}").is_err());
        assert!(matches!(
            parse_select("ASK {}"),
            Err(SparqlError::Unsupported(_))
        ));
        assert!(matches!(
            parse_select("not sparql"),
            Err(SparqlError::Parse(_))
        ));
    }

    #[test]
    fn lowers_every_graph_operator_dataset_modifier_and_subquery() {
        let query = r#"
            SELECT DISTINCT ?s ?x
            FROM <http://ex/default>
            FROM NAMED <http://ex/named>
            WHERE {
              { ?s <http://ex/p> ?o .
                OPTIONAL { ?s <http://ex/q> ?q FILTER(?q > 1) }
              }
              UNION { GRAPH ?g { ?s <http://ex/r> ?o } }
              MINUS { ?s <http://ex/bad> ?o }
              VALUES (?v ?u) { (1 UNDEF) (2 "two") }
              BIND(?v + 1 AS ?x)
              FILTER(BOUND(?x) && (?x IN (1, 2)))
            }
            ORDER BY ASC(?s) DESC(?x)
            OFFSET 1 LIMIT 2
        "#;
        let select = parse_select(query).unwrap();
        assert!(select.distinct);
        assert_eq!(select.project, ["s", "x"]);
        assert_eq!(select.offset, 1);
        assert_eq!(select.limit, Some(2));
        assert_eq!(select.order.len(), 2);
        assert_eq!(select.from, ["<http://ex/default>"]);
        assert_eq!(select.from_named.unwrap(), ["<http://ex/named>"]);

        let subquery = parse_select(
            "SELECT ?s WHERE { ?s <http://ex/p> ?o . { SELECT REDUCED ?s WHERE { ?s <http://ex/q> ?v } LIMIT 1 } }",
        )
        .unwrap();
        assert!(matches!(subquery.plan, Plan::Join(..)));

        let fixed_service = parse_select(
            "SELECT * WHERE { SERVICE SILENT <http://example.test/sparql> { ?s <http://ex/p> ?o OPTIONAL { ?s <http://ex/q> ?q } } }",
        )
        .unwrap();
        assert!(matches!(
            fixed_service.plan,
            Plan::Service { silent: true, .. }
        ));
        assert!(matches!(
            parse_select("SELECT * WHERE { SERVICE ?endpoint { ?s ?p ?o } }"),
            Err(SparqlError::Unsupported(_))
        ));
    }

    #[test]
    fn lowers_aggregates_having_preexpressions_and_all_property_path_shapes() {
        let grouped = parse_select(
            r#"
            SELECT ?g
                   (COUNT(*) AS ?all)
                   (COUNT(DISTINCT ?v) AS ?count)
                   (SUM(?v * 2) AS ?sum)
                   (AVG(?v) AS ?avg)
                   (MIN(?v) AS ?min)
                   (MAX(?v) AS ?max)
                   (SAMPLE(?v) AS ?sample)
                   (GROUP_CONCAT(DISTINCT ?label; SEPARATOR="|") AS ?labels)
            WHERE { ?s <http://ex/g> ?g ; <http://ex/v> ?v ; <http://ex/label> ?label }
            GROUP BY ?g
            HAVING (SUM(?v) > 0)
            ORDER BY DESC(?sum)
            "#,
        )
        .unwrap();
        let group = grouped.group.unwrap();
        assert_eq!(group.by, ["g"]);
        assert_eq!(group.aggs.len(), 9);
        assert_eq!(group.pre.len(), 1);
        assert_eq!(grouped.having.len(), 1);

        for path in [
            "<http://ex/p>",
            "^<http://ex/p>",
            "<http://ex/p>+",
            "<http://ex/p>*",
            "<http://ex/p>?",
            "<http://ex/p>/<http://ex/q>",
            "<http://ex/p>|<http://ex/q>",
            "!(<http://ex/p>|<http://ex/q>)",
        ] {
            let q = format!("SELECT * WHERE {{ ?s {path} ?o }}");
            assert!(parse_select(&q).is_ok(), "{path}");
        }
    }

    #[test]
    fn lowers_expression_and_builtin_matrix_in_projection_aliases() {
        for expression in [
            "?v = 1",
            "?v > 1",
            "?v >= 1",
            "?v < 1",
            "?v <= 1",
            "(?v = 1) || (?v = 2)",
            "!(?v = 1)",
            "+?v",
            "-?v",
            "?v - 1",
            "?v * 2",
            "?v / 2",
            "COALESCE(?missing, ?v)",
            "IF(BOUND(?v), ?v, 0)",
            "sameTerm(?v, 1)",
            "EXISTS { ?s <http://ex/inside> ?v BIND(STR(?v) AS ?text) }",
            "STR(?v)",
            "CONCAT(\"a\", \"b\")",
            "SUBSTR(\"abc\", 2)",
            "STRBEFORE(\"abc\", \"b\")",
            "STRAFTER(\"abc\", \"b\")",
            "STRLEN(\"abc\")",
            "UCASE(\"abc\")",
            "LCASE(\"ABC\")",
            "ABS(-2)",
            "CEIL(1.2)",
            "FLOOR(1.2)",
            "ROUND(1.5)",
            "CONTAINS(\"abc\", \"b\")",
            "STRSTARTS(\"abc\", \"a\")",
            "STRENDS(\"abc\", \"c\")",
            "isIRI(<http://ex/a>)",
            "isBLANK(?v)",
            "isLITERAL(\"x\")",
            "isNUMERIC(1)",
            "DATATYPE(\"x\")",
            "LANG(\"x\"@en)",
            "REGEX(\"abc\", \"a\")",
            "LANGMATCHES(\"en-GB\", \"en\")",
            "STRDT(\"x\", <http://ex/type>)",
            "STRLANG(\"x\", \"en\")",
            "IRI(\"http://ex/a\")",
            "ENCODE_FOR_URI(\"a b\")",
            "REPLACE(\"abc\", \"b\", \"x\")",
            "MD5(\"abc\")",
            "SHA1(\"abc\")",
            "SHA256(\"abc\")",
            "SHA384(\"abc\")",
            "SHA512(\"abc\")",
            "YEAR(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "MONTH(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "DAY(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "HOURS(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "MINUTES(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "SECONDS(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "TIMEZONE(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "TZ(\"2024-01-01T00:00:00Z\"^^<http://www.w3.org/2001/XMLSchema#dateTime>)",
            "RAND()",
            "UUID()",
            "STRUUID()",
            "BNODE(\"x\")",
            "<http://www.w3.org/2001/XMLSchema#integer>(\"1\")",
            "<http://www.w3.org/2001/XMLSchema#decimal>(\"1.2\")",
            "<http://www.w3.org/2001/XMLSchema#float>(\"1\")",
            "<http://www.w3.org/2001/XMLSchema#double>(\"1\")",
            "<http://www.w3.org/2001/XMLSchema#boolean>(\"true\")",
            "<http://www.w3.org/2001/XMLSchema#string>(1)",
            "<http://www.opengis.net/def/function/geosparql/sfContains>(?a, ?b)",
            "<http://www.opengis.net/def/function/geosparql/sfWithin>(?a, ?b)",
            "<http://www.opengis.net/def/function/geosparql/sfIntersects>(?a, ?b)",
            "<http://www.opengis.net/def/function/geosparql/sfDisjoint>(?a, ?b)",
            "<http://www.opengis.net/def/function/geosparql/sfEquals>(?a, ?b)",
            "<http://www.opengis.net/def/function/geosparql/distance>(?a, ?b, <http://www.opengis.net/def/uom/OGC/1.0/metre>)",
            "<http://www.opengis.net/def/function/geosparql/envelope>(?a)",
            "<https://w3id.org/rete/geo3/function/distance3D>(?a, ?b)",
            "<https://w3id.org/rete/geo3/function/contains3D>(?a, ?b)",
            "<https://w3id.org/rete/geo3/function/within3D>(?a, ?b)",
            "<https://w3id.org/rete/geo3/function/adjacent3D>(?a, ?b)",
            "<https://w3id.org/rete/geo3/function/adjacent3D>(?a, ?b, 5)",
        ] {
            let q = format!("SELECT ({expression} AS ?result) WHERE {{ VALUES ?v {{ 1 }} }}");
            assert!(parse_select(&q).is_ok(), "{expression}");
        }
        assert!(matches!(
            parse_select("SELECT (<http://ex/unsupported>(1) AS ?x) WHERE {}"),
            Err(SparqlError::UnsupportedFunction(iri)) if iri == "http://ex/unsupported"
        ));
    }

    #[test]
    fn predicate_collection_walks_query_forms_wrappers_and_complex_paths() {
        let select = query_predicates(
            "SELECT * WHERE { { ?s (<http://ex/p>|^<http://ex/q>)/<http://ex/r>* ?o } UNION { GRAPH <http://ex/g> { ?s <http://ex/s> ?o } } OPTIONAL { ?s ?variable ?o } MINUS { ?s <http://ex/t> ?o } }",
        )
        .unwrap();
        for p in ["p", "q", "r", "s", "t"] {
            assert!(select.contains(&format!("<http://ex/{p}>")));
        }
        assert_eq!(
            query_predicates("ASK { ?s <http://ex/ask> ?o }")
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            query_predicates("CONSTRUCT { ?s <http://ex/out> ?o } WHERE { ?s <http://ex/in> ?o }")
                .unwrap(),
            ["<http://ex/in>".to_string()].into_iter().collect()
        );
        assert_eq!(
            query_predicates("DESCRIBE ?s WHERE { ?s <http://ex/describe> ?o }")
                .unwrap()
                .len(),
            1
        );
        assert!(
            query_predicates("SELECT * WHERE { ?s !(<http://ex/p>|<http://ex/q>) ?o }")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn rdf_star_lowering_handles_ground_variables_reuse_and_nested_terms() {
        // RDF-star: a quoted triple is a subject, so `VERSION "1.1"` (by default
        // `<< >>` is a SPARQL 1.2 reifier).
        for query in [
            "VERSION \"1.1\" SELECT * WHERE { << <http://ex/s> <http://ex/p> \"o\" >> <http://ex/a> ?v }",
            "VERSION \"1.1\" SELECT * WHERE { << ?s <http://ex/p> ?o >> <http://ex/a> ?v . << ?s <http://ex/p> ?o >> <http://ex/b> ?w }",
            "VERSION \"1.1\" SELECT * WHERE { ?s <http://ex/p> ?o . << ?s ?pred ?o >> <http://ex/a> ?v }",
            "VERSION \"1.1\" SELECT * WHERE { << << ?s <http://ex/p> ?o >> <http://ex/q> ?inner >> <http://ex/a> ?v }",
        ] {
            let lowered = parse_select(query).unwrap();
            assert!(lowered.star_counter > 0 || matches!(lowered.plan, Plan::Bgp(_)), "{query}");
        }
    }

    /// An annotation binds its quoted part from the plain pattern next to it:
    /// `?a ?b ?c {| … |}` is a join on `TRIPLE(?a, ?b, ?c)`, not a cross product
    /// filtered by `sameTerm`.
    #[cfg(feature = "rdf12-turtle")]
    #[test]
    fn an_annotation_joins_on_the_triple_term_built_from_its_parts() {
        let lowered =
            parse_select("SELECT * WHERE { ?a <http://ex/p> ?c {| <http://ex/q> ?v |} }").unwrap();
        let Plan::Join(left, right) = &lowered.plan else {
            panic!("not a join: {:?}", lowered.plan);
        };
        assert!(
            matches!(&**left, Plan::Extend(v, FExpr::Func(Builtin::QuotedToken, _), _) if v.starts_with("__qt")),
            "{left:?}"
        );
        assert!(
            matches!(&**right, Plan::Bgp(p) if p.len() == 2),
            "{right:?}"
        );
        // With nothing plain to bind the parts, the single-BGP lowering stays.
        let alone =
            parse_select("SELECT * WHERE { << ?a <http://ex/p> ?c >> <http://ex/q> ?v }").unwrap();
        assert!(!matches!(alone.plan, Plan::Join(..)), "{:?}", alone.plan);
    }

    #[test]
    fn sub_select_modifiers_stay_inside_the_subquery() {
        // The transparent-modifier peel used to walk straight through the nested
        // SELECT boundary, so the inner LIMIT overwrote the outer one AND never
        // reached the subquery: `… WHERE { { SELECT … LIMIT 10 } } LIMIT 3`
        // returned 10 rows. The outer slice must survive, and the inner one must
        // travel with its own Select.
        let outer = parse_select(
            "SELECT ?s WHERE { { SELECT ?s WHERE { ?s <http://ex/p> ?o } LIMIT 10 } } LIMIT 3",
        )
        .unwrap();
        assert_eq!(outer.limit, Some(3), "outer LIMIT was overwritten");
        assert!(
            matches!(outer.plan, Plan::Subquery(_)),
            "inner SELECT is not a subquery"
        );
        if let Plan::Subquery(inner) = &outer.plan {
            assert_eq!(
                inner.limit,
                Some(10),
                "inner LIMIT did not travel with the subquery"
            );
        }

        // OFFSET rides along with LIMIT.
        let sliced = parse_select(
            "SELECT ?s WHERE { { SELECT ?s WHERE { ?s <http://ex/p> ?o } LIMIT 10 } } OFFSET 5 LIMIT 2",
        )
        .unwrap();
        assert_eq!((sliced.offset, sliced.limit), (5, Some(2)));

        // A nested DISTINCT must not make the outer query DISTINCT.
        let distinct = parse_select(
            "SELECT ?s WHERE { { SELECT DISTINCT ?s WHERE { ?s <http://ex/p> ?o } } } LIMIT 3",
        )
        .unwrap();
        assert!(
            !distinct.distinct,
            "inner DISTINCT leaked to the outer query"
        );
        assert_eq!(distinct.limit, Some(3));

        // A plain top-level slice still peels (no subquery in sight).
        let plain = parse_select("SELECT ?s WHERE { ?s <http://ex/p> ?o } LIMIT 3").unwrap();
        assert_eq!(plain.limit, Some(3));
        assert!(matches!(plain.plan, Plan::Bgp(_)));
    }
}
