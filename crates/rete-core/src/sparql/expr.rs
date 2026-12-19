//! FILTER / BIND expression evaluation: an [`FExpr`] to a value string or an
//! effective boolean, the SPARQL built-in functions, and the ORDER BY
//! [`SortKey`]. Expressions evaluate against slot [`Row`]s; variables resolve
//! through the per-query memoizing resolver, so a repeated term decodes once
//! per query rather than once per row. EXISTS sub-patterns evaluate against the
//! active graph through the parent's `eval_plan_in` and memoize in the parent's
//! `ExistsCache`.
//!
//! **Errors are values here, not `false`.** SPARQL 1.1 §17.2/§17.3: an
//! expression yields an RDF term *or an error*, and the error propagates
//! through every function and operator except `||`, `&&` (three-valued),
//! `IF` (only its condition), `COALESCE` (skips it) and `BOUND` (never errors).
//! [`FExpr::value`] carries an error as `None`, and the boolean evaluators carry
//! it as `None` of an `Option<bool>` ([`FExpr::ebv3`], [`FExpr::boolean3`]).
//! It is resolved only where the spec says: a FILTER / HAVING / OPTIONAL
//! condition keeps a row only on `Some(true)` ([`FExpr::boolean`]), a BIND or
//! projection leaves the variable unbound, ORDER BY sorts it as "no value".
//! Collapsing it to `false` any earlier made `!CONTAINS(?iri, "x")` true.

use std::sync::Arc;

use super::mathfn;
use super::num::{self, NumErr, Number};
use super::value;
use super::*;
use crate::index::GraphIndex;
use crate::row::{Ctx, Row, Val};

impl FExpr {
    /// Evaluate to a value string against a row (variables resolve, errors
    /// yield `None`).
    pub(super) fn value(&self, ctx: &Ctx, b: &Row) -> Option<Arc<str>> {
        match self {
            FExpr::Var(v) => {
                let slot = ctx.slots.slot(v)?;
                b[slot].as_ref().and_then(|val| ctx.resolver.str_of(val))
            }
            FExpr::Const(c) => Some(Arc::from(c.as_str())),
            FExpr::Arith(op, l, r) => {
                // Both operands as numbers, without their text: the usual
                // case, and three quarters of the time `?a * (1 - ?b)` took.
                if let (Some(a), Some(c)) = (l.number(ctx, b), r.number(ctx, b)) {
                    if let Ok(v) = arith(*op, a, c) {
                        return Some(Arc::from(v.term()));
                    }
                }
                let (a, _) = arith_operand(*op, 1, l, ctx, b)?;
                let (c, ct) = arith_operand(*op, 2, r, ctx, b)?;
                match arith(*op, a, c) {
                    Ok(v) => Some(Arc::from(v.term())),
                    Err(NumErr::DivZero) => {
                        diag::div_by_zero(&ct);
                        None
                    }
                    Err(NumErr::Overflow) => {
                        diag::overflow(diag::Site::arith(*op));
                        None
                    }
                }
            }
            // A boolean built-in (isIRI, CONTAINS, REGEX, …) in value position
            // (BIND, a projected expression, a COALESCE or IF argument) is an
            // xsd:boolean (§17.4.2, §17.4.3), or an error. It used to fall
            // through to `func_value`, which has no value for it: unbound.
            FExpr::Func(f, args) if is_boolean_builtin(*f) => {
                func_bool(*f, args, ctx, b).map(|v| Arc::from(bool_literal(v)))
            }
            FExpr::Func(
                Builtin::Subject
                | Builtin::Predicate
                | Builtin::Object
                | Builtin::TripleTerm
                | Builtin::QuotedToken,
                _,
            ) if ctx.rete.dictionary().triple_terms().is_some() => {
                self.val(ctx, b).and_then(|v| ctx.resolver.str_of(&v))
            }
            FExpr::Func(f, args) => func_value(*f, args, ctx, b),
            // COALESCE: the first argument that evaluates without error.
            FExpr::Coalesce(args) => args.iter().find_map(|e| e.value(ctx, b)),
            // IF propagates an error in the condition (e.g. `IF(1/0, …)` is a
            // type error, not the else-branch); only the chosen branch runs.
            FExpr::If(c, t, e) => match c.ebv3(ctx, b)? {
                true => t.value(ctx, b),
                false => e.value(ctx, b),
            },
            // A boolean expression in value position (e.g. `(?y = ?z AS ?eq)`)
            // yields a typed xsd:boolean — or an error (unbound), never a
            // `false` standing in for one.
            FExpr::In(..)
            | FExpr::SameTerm(..)
            | FExpr::Compare(..)
            | FExpr::And(..)
            | FExpr::Or(..)
            | FExpr::Not(..)
            | FExpr::Bound(..) => self.ebv3(ctx, b).map(|v| Arc::from(bool_literal(v))),
            _ => None,
        }
    }

    /// The number this expression is, when it is a bound numeric variable, a
    /// numeric constant, or arithmetic on those: exactly the number
    /// [`Self::value`] would write out and an operator would read back (the
    /// canonical forms round-trip). `None` for everything else, an error
    /// included: the caller then evaluates through [`Self::value`], which
    /// also reports why.
    fn number(&self, ctx: &Ctx, b: &Row) -> Option<Number> {
        match self {
            FExpr::Var(v) => {
                let slot = ctx.slots.slot(v)?;
                ctx.resolver.num(b[slot].as_ref()?)
            }
            FExpr::Const(c) => arith_number(c),
            FExpr::Arith(op, l, r) => arith(*op, l.number(ctx, b)?, r.number(ctx, b)?).ok(),
            _ => None,
        }
    }

    /// Evaluate directly in canonical [`Val`] space (`Val::Id` whenever the
    /// resulting term lives in the dictionary, `Val::Str` otherwise), avoiding
    /// string decoding and `<<s p o>>` formatting when `P_TRIPLE_TERMS` is
    /// present on `ctx.rete`.
    pub(super) fn val(&self, ctx: &Ctx, b: &Row) -> Option<Val> {
        match self {
            FExpr::Var(v) => {
                let slot = ctx.slots.slot(v)?;
                b[slot].clone()
            }
            FExpr::Const(c) => Some(ctx.resolver.canon_term(c)),
            FExpr::Coalesce(args) => args.iter().find_map(|e| e.val(ctx, b)),
            FExpr::If(c, t, e) => match c.ebv3(ctx, b)? {
                true => t.val(ctx, b),
                false => e.val(ctx, b),
            },
            FExpr::Func(f @ (Builtin::Subject | Builtin::Predicate | Builtin::Object), args) => {
                if let Some(tt) = ctx.rete.dictionary().triple_terms() {
                    let arg = args.first()?.val(ctx, b)?;
                    let dict = ctx.rete.dictionary();
                    let fast = match *f {
                        Builtin::Subject => tt.eval_subject(&ctx.resolver, dict, &arg),
                        Builtin::Predicate => tt.eval_predicate(&ctx.resolver, dict, &arg),
                        _ => tt.eval_object(&ctx.resolver, dict, &arg),
                    };
                    if let Some(res) = fast {
                        return res;
                    }
                    let s = ctx.resolver.str_of(&arg)?;
                    let (sub, pred, obj) = crate::ingest::quoted_triple_parts(&s)?;
                    let part = match *f {
                        Builtin::Subject => sub,
                        Builtin::Predicate => pred,
                        _ => obj,
                    };
                    return Some(ctx.resolver.canon_term(&part));
                }
                self.value(ctx, b).map(|s| ctx.resolver.canon_term(&s))
            }
            FExpr::Func(f @ (Builtin::TripleTerm | Builtin::QuotedToken), args) => {
                if let Some(tt) = ctx.rete.dictionary().triple_terms() {
                    let sub = args.first()?.val(ctx, b)?;
                    let pred = args.get(1)?.val(ctx, b)?;
                    let obj = args.get(2)?.val(ctx, b)?;
                    let checked = *f == Builtin::TripleTerm;
                    match tt.eval_construct(
                        &ctx.resolver,
                        ctx.rete.dictionary(),
                        &sub,
                        &pred,
                        &obj,
                        checked,
                    ) {
                        Some(Ok(v)) => return Some(v),
                        Some(Err(())) => {
                            let sub_s = ctx.resolver.str_of(&sub)?;
                            let pred_s = ctx.resolver.str_of(&pred)?;
                            if sub_s.starts_with('"') || crate::terms::is_quoted_triple(&sub_s) {
                                diag::bad_arg(*f, 1, &sub_s);
                            } else if !is_iri(&pred_s) || crate::terms::is_quoted_triple(&pred_s) {
                                diag::bad_arg(*f, 2, &pred_s);
                            }
                            return None;
                        }
                        None => {
                            let sub_s = ctx.resolver.str_of(&sub)?;
                            let pred_s = ctx.resolver.str_of(&pred)?;
                            let obj_s = ctx.resolver.str_of(&obj)?;
                            if checked {
                                if sub_s.starts_with('"') || crate::terms::is_quoted_triple(&sub_s)
                                {
                                    diag::bad_arg(*f, 1, &sub_s);
                                    return None;
                                }
                                if !is_iri(&pred_s) || crate::terms::is_quoted_triple(&pred_s) {
                                    diag::bad_arg(*f, 2, &pred_s);
                                    return None;
                                }
                            }
                            let tok = format!("<<{sub_s} {pred_s} {obj_s}>>");
                            return Some(ctx.resolver.canon_term(&tok));
                        }
                    }
                }
                self.value(ctx, b).map(|s| ctx.resolver.canon_term(&s))
            }
            _ => self.value(ctx, b).map(|s| ctx.resolver.canon_term(&s)),
        }
    }

    /// Graph-aware [`Self::val`] (decides `EXISTS` first, like [`Self::value_in`]).
    pub(super) fn val_in(
        &self,
        ctx: &Ctx,
        index: &GraphIndex,
        b: &Row,
        cache: &mut ExistsCache,
    ) -> Option<Val> {
        match self.decide_exists(ctx, index, b, cache) {
            Some(decided) => decided.val(ctx, b),
            None => self.val(ctx, b),
        }
    }

    /// `self` with every EXISTS replaced by its `xsd:boolean` for row `b`, or
    /// `None` when it has none (nothing is copied then). An EXISTS never errors
    /// and changes nothing, so deciding one in an IF branch that is not taken
    /// costs work and no difference in the answer.
    fn decide_exists(
        &self,
        ctx: &Ctx,
        index: &GraphIndex,
        b: &Row,
        cache: &mut ExistsCache,
    ) -> Option<FExpr> {
        let pair = |l: &FExpr, r: &FExpr, cache: &mut ExistsCache| {
            let (dl, dr) = (
                l.decide_exists(ctx, index, b, cache),
                r.decide_exists(ctx, index, b, cache),
            );
            (dl.is_some() || dr.is_some()).then(|| (or_copy(dl, l), or_copy(dr, r)))
        };
        match self {
            FExpr::Exists(_) => {
                let holds = self.boolean3(ctx, index, b, cache) == Some(true);
                Some(FExpr::Const(bool_literal(holds)))
            }
            FExpr::Var(_) | FExpr::Const(_) | FExpr::Bound(_) => None,
            FExpr::Not(a) => Some(FExpr::Not(Box::new(a.decide_exists(ctx, index, b, cache)?))),
            FExpr::Arith(op, l, r) => pair(l, r, cache).map(|(l, r)| FExpr::Arith(*op, l, r)),
            FExpr::Compare(op, l, r) => pair(l, r, cache).map(|(l, r)| FExpr::Compare(*op, l, r)),
            FExpr::SameTerm(l, r) => pair(l, r, cache).map(|(l, r)| FExpr::SameTerm(l, r)),
            FExpr::And(l, r) => pair(l, r, cache).map(|(l, r)| FExpr::And(l, r)),
            FExpr::Or(l, r) => pair(l, r, cache).map(|(l, r)| FExpr::Or(l, r)),
            FExpr::If(c, t, e) => {
                let dc = c.decide_exists(ctx, index, b, cache);
                let (dt, de) = (
                    t.decide_exists(ctx, index, b, cache),
                    e.decide_exists(ctx, index, b, cache),
                );
                (dc.is_some() || dt.is_some() || de.is_some())
                    .then(|| FExpr::If(or_copy(dc, c), or_copy(dt, t), or_copy(de, e)))
            }
            FExpr::In(x, list) => {
                let dx = x.decide_exists(ctx, index, b, cache);
                let dl = decide_list(list, ctx, index, b, cache);
                (dx.is_some() || dl.is_some())
                    .then(|| FExpr::In(or_copy(dx, x), dl.unwrap_or_else(|| list.clone())))
            }
            FExpr::Func(f, args) => {
                decide_list(args, ctx, index, b, cache).map(|a| FExpr::Func(*f, a))
            }
            FExpr::Coalesce(args) => decide_list(args, ctx, index, b, cache).map(FExpr::Coalesce),
        }
    }

    /// Three-valued effective boolean value **without** access to the active
    /// graph: `Some(true)`, `Some(false)`, or `None` for an *error* (§17.2.2 —
    /// an unbound argument, a type error inside, or a term that has no EBV).
    /// EXISTS needs the graph: [`Self::boolean3`] decides it in a condition and
    /// [`Self::value_in`] in value position. One that still reaches here is an
    /// error (unbound), not a `false` standing in for an answer.
    pub(super) fn ebv3(&self, ctx: &Ctx, b: &Row) -> Option<bool> {
        match self {
            // BOUND never errors.
            FExpr::Bound(v) => Some(ctx.slots.slot(v).is_some_and(|slot| b[slot].is_some())),
            // fn:not of an error is an error (§17.3).
            FExpr::Not(e) => e.ebv3(ctx, b).map(|v| !v),
            FExpr::And(l, r) => logical_and(l.ebv3(ctx, b), || r.ebv3(ctx, b)),
            FExpr::Or(l, r) => logical_or(l.ebv3(ctx, b), || r.ebv3(ctx, b)),
            // A comparison errors when an operand does, and when §17.3 defines
            // no operator for the pair (a string and a number under `<`, two
            // different literals of an unknown datatype under `=`, …).
            FExpr::Compare(op, l, r) => {
                if let Some(res) = try_compare_typed(*op, l, r, ctx, b) {
                    return res;
                }
                if matches!(op, Op::Eq | Op::Ne) {
                    let Some(va) = l.val(ctx, b) else {
                        missing_operand(diag::Site::compare(*op), 1, l);
                        return None;
                    };
                    let Some(vc) = r.val(ctx, b) else {
                        missing_operand(diag::Site::compare(*op), 2, r);
                        return None;
                    };
                    if is_exact_non_literal_id(ctx, &va) || is_exact_non_literal_id(ctx, &vc) {
                        return Some(if *op == Op::Eq { va == vc } else { va != vc });
                    }
                    let a = ctx.resolver.str_of(&va)?;
                    let c = ctx.resolver.str_of(&vc)?;
                    return compare_terms(diag::Site::compare(*op), *op, &a, &c);
                }
                let Some(a) = l.value(ctx, b) else {
                    missing_operand(diag::Site::compare(*op), 1, l);
                    return None;
                };
                let Some(c) = r.value(ctx, b) else {
                    missing_operand(diag::Site::compare(*op), 2, r);
                    return None;
                };
                compare_terms(diag::Site::compare(*op), *op, &a, &c)
            }
            FExpr::In(e, list) => {
                let Some(lhs_val) = e.val(ctx, b) else {
                    missing_operand(diag::Site::Op("IN"), 1, e);
                    return None;
                };
                if is_exact_non_literal_id(ctx, &lhs_val) {
                    let mut errored = false;
                    for x in list {
                        match x.val(ctx, b) {
                            Some(mv) if mv == lhs_val => return Some(true),
                            Some(_) => {}
                            None => errored = true,
                        }
                    }
                    return (!errored).then_some(false);
                }
                let lhs = ctx.resolver.str_of(&lhs_val)?;
                in_list(&lhs, list, ctx, b)
            }
            // sameTerm is strict term identity — no numeric/lexical coercion.
            FExpr::SameTerm(l, r) => {
                let va = l.val(ctx, b)?;
                let vc = r.val(ctx, b)?;
                if va == vc {
                    return Some(true);
                }
                if is_exact_non_literal_id(ctx, &va) || is_exact_non_literal_id(ctx, &vc) {
                    return Some(false);
                }
                let a = ctx.resolver.str_of(&va)?;
                let c = ctx.resolver.str_of(&vc)?;
                Some(a == c)
            }
            FExpr::If(c, t, e) => match c.ebv3(ctx, b)? {
                true => t.ebv3(ctx, b),
                false => e.ebv3(ctx, b),
            },
            FExpr::Func(f, args) if is_boolean_builtin(*f) => func_bool(*f, args, ctx, b),
            FExpr::Exists(_) => None,
            // A value-form expression used as a boolean (a bare `true` literal, a
            // `?var`, arithmetic, COALESCE, a value function such as STR …)
            // takes the effective boolean value of its computed term; a term
            // with no EBV, or an error computing it, is an error.
            _ => term_ebv(&self.value(ctx, b)?),
        }
    }

    /// Three-valued, graph-aware effective boolean value (see [`Self::ebv3`]).
    /// `index` is the active graph, so EXISTS evaluates in the current GRAPH
    /// context.
    pub(super) fn boolean3(
        &self,
        ctx: &Ctx,
        index: &GraphIndex,
        b: &Row,
        cache: &mut ExistsCache,
    ) -> Option<bool> {
        match self {
            FExpr::Not(e) => e.boolean3(ctx, index, b, cache).map(|v| !v),
            FExpr::And(l, r) => {
                let lv = l.boolean3(ctx, index, b, cache);
                logical_and(lv, || r.boolean3(ctx, index, b, cache))
            }
            FExpr::Or(l, r) => {
                let lv = l.boolean3(ctx, index, b, cache);
                logical_or(lv, || r.boolean3(ctx, index, b, cache))
            }
            // IF in filter context: the chosen branch may itself contain EXISTS,
            // so recurse through the graph-aware path rather than `ebv3`.
            FExpr::If(c, t, e) => match c.boolean3(ctx, index, b, cache)? {
                true => t.boolean3(ctx, index, b, cache),
                false => e.boolean3(ctx, index, b, cache),
            },
            FExpr::Exists(plan) => {
                let key = plan.as_ref() as *const Plan;
                let entry = cache.entry(key).or_insert_with(|| {
                    // A BGP that shares a variable with the outer row is probed
                    // per row (bound variables become constants) rather than
                    // loaded whole: `FILTER NOT EXISTS { ?s :p ?o }` over a fat
                    // `:p` reads the few rows it is asked about.
                    let corr = match plan.as_ref() {
                        Plan::Bgp(patterns) => {
                            let seed: Vec<bool> = b.iter().map(Option::is_some).collect();
                            crate::bgp::CorrelatedProbe::new(ctx, index, patterns, &seed)
                        }
                        _ => None,
                    };
                    ExistsEntry {
                        sols: Default::default(),
                        loaded: false,
                        probe: None,
                        cell: None,
                        corr,
                        by_row: super::correlated::Correlated::new(ctx, plan),
                    }
                });
                // An expression of the group reads this row: the solutions of
                // the group evaluated alone are not the ones it has here.
                if let Some(c) = entry.by_row.as_mut().filter(|c| c.reads(b)) {
                    return Some(c.exists(ctx, index, plan, b));
                }
                if let Some(c) = entry.corr.as_ref().filter(|c| c.shares(b)) {
                    return Some(c.probe(ctx, index, b));
                }
                if !entry.loaded {
                    // A shard of a grouped query run on several threads: the
                    // solutions are made once for all of them.
                    let cell = ctx.shard.cell::<ExistsCell>(key as usize, 0);
                    let load = || std::sync::Arc::new(eval_plan_in(ctx, index, None, plan));
                    entry.sols = match &cell {
                        Some(c) => c.sols.get_or_init(load).clone(),
                        None => load(),
                    };
                    entry.cell = cell;
                    entry.loaded = true;
                }
                if entry.sols.is_empty() {
                    return Some(false);
                }
                if entry.probe.is_none() {
                    let build = || std::sync::Arc::new(build_exists_probe(b, &entry.sols));
                    entry.probe = Some(match &entry.cell {
                        Some(c) => c.probe.get_or_init(build).clone(),
                        None => build(),
                    });
                }
                Some(exists_matches(b, entry))
            }
            // Bound / Compare / In / sameTerm / Func — index-independent.
            _ => self.ebv3(ctx, b),
        }
    }

    /// The FILTER / HAVING / OPTIONAL-condition verdict: keep the row only when
    /// the expression is `true`. This is the one place an error is resolved —
    /// "a solution is eliminated when its filter expression is false **or an
    /// error**" (§17.2) — so `!error` is still an error here, not `true`.
    #[inline]
    pub(super) fn boolean(
        &self,
        ctx: &Ctx,
        index: &GraphIndex,
        b: &Row,
        cache: &mut ExistsCache,
    ) -> bool {
        self.boolean3(ctx, index, b, cache) == Some(true)
    }
}

/// `decided`, or a copy of `original` when nothing in it changed.
fn or_copy(decided: Option<FExpr>, original: &FExpr) -> Box<FExpr> {
    Box::new(decided.unwrap_or_else(|| original.clone()))
}

/// [`FExpr::decide_exists`] over a list: `None` when no member has an EXISTS.
fn decide_list(
    list: &[FExpr],
    ctx: &Ctx,
    index: &GraphIndex,
    b: &Row,
    cache: &mut ExistsCache,
) -> Option<Vec<FExpr>> {
    let decided: Vec<Option<FExpr>> = list
        .iter()
        .map(|e| e.decide_exists(ctx, index, b, cache))
        .collect();
    if decided.iter().all(Option::is_none) {
        return None;
    }
    Some(
        decided
            .into_iter()
            .zip(list)
            .map(|(d, e)| d.unwrap_or_else(|| e.clone()))
            .collect(),
    )
}

/// SPARQL logical-and over the §17.2 truth table: `F && E = E && F = F`,
/// `T && T = T`, every other combination with an error is an error. The right
/// operand is skipped only when the left is `false` (it cannot change the
/// answer); after a left error it still runs, because `E && F` is `F`.
#[inline]
fn logical_and(l: Option<bool>, r: impl FnOnce() -> Option<bool>) -> Option<bool> {
    match l {
        Some(false) => Some(false),
        Some(true) => r(),
        None => match r() {
            Some(false) => Some(false),
            _ => None,
        },
    }
}

/// SPARQL logical-or over the §17.2 truth table: `T || E = E || T = T`,
/// `F || F = F`, every other combination with an error is an error.
#[inline]
fn logical_or(l: Option<bool>, r: impl FnOnce() -> Option<bool>) -> Option<bool> {
    match l {
        Some(true) => Some(true),
        Some(false) => r(),
        None => match r() {
            Some(true) => Some(true),
            _ => None,
        },
    }
}

/// `lhs IN (list)` per §17.4.1.9: `true` as soon as a member compares equal;
/// otherwise an error if any member failed to evaluate or to compare (`=`
/// raising a type error), else `false`. (NOT IN lowers to `!(… IN …)`, which
/// §17.4.1.10 states is equivalent.)
fn in_list(lhs: &str, list: &[FExpr], ctx: &Ctx, b: &Row) -> Option<bool> {
    let mut errored = false;
    for x in list {
        match x
            .value(ctx, b)
            .and_then(|m| compare_terms(diag::Site::Op("IN"), Op::Eq, lhs, &m))
        {
            Some(true) => return Some(true),
            Some(false) => {}
            None => errored = true,
        }
    }
    (!errored).then_some(false)
}

/// `a op b` in the §17.3 value space ([`value::compare`]): `None` is a type
/// error, which is also counted for the query's warnings, as is an `=` / `!=`
/// between a string and a number whose text is that number (`"2020" = 2020` is
/// false: the answer most likely to surprise).
fn compare_terms(site: diag::Site, op: Op, a: &str, b: &str) -> Option<bool> {
    if let Some(v) = value::compare_identical(op, a, b) {
        return v;
    }
    let (ca, cb) = (value::classify(a), value::classify(b));
    let r = value::compare_classified(op, a, &ca, b, &cb);
    match (&r, &ca, &cb) {
        (None, ..) => diag::incomparable(site, a, b),
        (Some(_), value::Class::Str, value::Class::Num(_))
        | (Some(_), value::Class::Num(_), value::Class::Str) => diag::string_vs_number(site, a, b),
        _ => {}
    }
    r
}

struct FastOperand {
    tagged_id: Option<i64>,
    class: value::Class,
}

fn number_to_class(n: Number) -> value::Class {
    value::Class::Num(match n {
        Number::Int(m) => value::Num::from_int(m),
        Number::Dec(m, s) => {
            if s <= 38 {
                value::Num::from_decimal(m, s as u8)
            } else {
                value::Num::from_float64(n.to_f64())
            }
        }
        Number::Float(v) => value::Num::from_float32(v),
        Number::Double(v) => value::Num::from_float64(v),
    })
}

fn fast_operand(expr: &FExpr, ctx: &Ctx, b: &Row) -> Option<FastOperand> {
    let tv = ctx.rete.typed_values()?;
    match expr {
        FExpr::Var(v) => {
            let slot = ctx.slots.slot(v)?;
            let val = b[slot].as_ref()?;
            match val {
                crate::row::Val::Id(id) => {
                    if *id < 0 {
                        return Some(FastOperand {
                            tagged_id: Some(*id),
                            class: value::Class::Iri,
                        });
                    }
                    let nid = u32::try_from(*id).ok()?;
                    let (grp, si, local) = tv.node_group(nid)?;
                    let class = match grp {
                        crate::term_order::G_BLANK => value::Class::Blank,
                        crate::term_order::G_IRI => value::Class::Iri,
                        crate::term_order::G_TRIPLE => value::Class::Triple,
                        crate::term_order::G_TYPED => {
                            let entry = tv.lookup_section_local(si as usize, local).ok()??;
                            entry.to_class(tv.datatypes())?
                        }
                        // G_TEXT needs lexical string bytes or `diag::string_vs_number`.
                        _ => return None,
                    };
                    Some(FastOperand {
                        tagged_id: Some(*id),
                        class,
                    })
                }
                crate::row::Val::Str(s) => {
                    let c = value::classify(s);
                    matches!(
                        c,
                        value::Class::Num(_) | value::Class::Bool(_) | value::Class::Time(_)
                    )
                    .then_some(FastOperand {
                        tagged_id: None,
                        class: c,
                    })
                }
            }
        }
        FExpr::Const(c) => {
            let cl = value::classify(c);
            matches!(
                cl,
                value::Class::Num(_) | value::Class::Bool(_) | value::Class::Time(_)
            )
            .then_some(FastOperand {
                tagged_id: None,
                class: cl,
            })
        }
        FExpr::Arith(..) => expr.number(ctx, b).map(|n| FastOperand {
            tagged_id: None,
            class: number_to_class(n),
        }),
        _ => None,
    }
}

#[inline]
fn cmp_ord_op(op: Op, ord: std::cmp::Ordering) -> bool {
    use std::cmp::Ordering;
    match op {
        Op::Eq => ord == Ordering::Equal,
        Op::Ne => ord != Ordering::Equal,
        Op::Lt => ord == Ordering::Less,
        Op::Le => ord != Ordering::Greater,
        Op::Gt => ord == Ordering::Greater,
        Op::Ge => ord != Ordering::Less,
    }
}

/// Fast binary comparison using `P_VALUES` 8 KiB physical value pages without
/// touching `DICT_DATA`. Returns `None` whenever string decoding is needed
/// (`Opaque`, `G_TEXT`, unbound operand, or a type-error pair that `diag`
/// records a string sample for).
fn try_compare_typed(op: Op, l: &FExpr, r: &FExpr, ctx: &Ctx, b: &Row) -> Option<Option<bool>> {
    let fa = fast_operand(l, ctx, b)?;
    let fb = fast_operand(r, ctx, b)?;
    if fa.tagged_id.is_some() && fa.tagged_id == fb.tagged_id && matches!(op, Op::Eq | Op::Ne) {
        let is_nan = matches!(fa.class, value::Class::Num(n) if n.to_f64().is_nan());
        let eq = !is_nan;
        return Some(Some(if op == Op::Eq { eq } else { !eq }));
    }
    match (&fa.class, &fb.class) {
        (value::Class::Num(na), value::Class::Num(nb)) => match op {
            Op::Eq => Some(Some(na.cmp(nb) == Some(std::cmp::Ordering::Equal))),
            Op::Ne => Some(Some(na.cmp(nb) != Some(std::cmp::Ordering::Equal))),
            Op::Lt | Op::Le | Op::Gt | Op::Ge => {
                Some(Some(na.cmp(nb).is_some_and(|ord| cmp_ord_op(op, ord))))
            }
        },
        (value::Class::Bool(ba), value::Class::Bool(bb)) => Some(Some(cmp_ord_op(op, ba.cmp(bb)))),
        (value::Class::Time(ta), value::Class::Time(tb)) => match op {
            Op::Eq => ta.equals(tb).map(Some),
            Op::Ne => ta.equals(tb).map(|e| Some(!e)),
            Op::Lt | Op::Le | Op::Gt | Op::Ge => {
                ta.partial_cmp(tb).map(|ord| Some(cmp_ord_op(op, ord)))
            }
        },
        // Cross-family RDFterm-equal (`=` / `!=`) where at least one side is a
        // known value type (Num / Bool / Time) and neither is `Other`/`Str`:
        // always unequal in SPARQL §17.4.1.7, never a type error or warning.
        (a, c)
            if matches!(op, Op::Eq | Op::Ne)
                && (matches!(
                    a,
                    value::Class::Num(_) | value::Class::Bool(_) | value::Class::Time(_)
                ) || matches!(
                    c,
                    value::Class::Num(_) | value::Class::Bool(_) | value::Class::Time(_)
                )) =>
        {
            Some(Some(op == Op::Ne))
        }
        _ => None,
    }
}

/// Compare two `Num`/`Bool`/`Time` classes in SPARQL `ORDER BY` total order
/// (matching [`value::order_cmp`] without string tokens).
pub(super) fn cmp_typed_classes(ca: &value::Class, cb: &value::Class) -> std::cmp::Ordering {
    let rank = |c: &value::Class| match c {
        value::Class::Blank => 0u8,
        value::Class::Iri => 1,
        value::Class::Str | value::Class::Lang | value::Class::Other => 2,
        value::Class::Num(_) => 3,
        value::Class::Bool(_) => 4,
        value::Class::Time(_) => 5,
        value::Class::Dur(_) => 6,
        value::Class::Triple => 7,
    };
    rank(ca).cmp(&rank(cb)).then_with(|| match (ca, cb) {
        (value::Class::Num(x), value::Class::Num(y)) => x.order(y),
        (value::Class::Bool(x), value::Class::Bool(y)) => x.cmp(y),
        (value::Class::Time(x), value::Class::Time(y)) => x.order(y),
        _ => std::cmp::Ordering::Equal,
    })
}

/// O(1) RDF term-kind classification (`0 = Blank, 1 = Iri, 2 = Literal, 3 = Triple`)
/// for a base dictionary [`Val::Id`] on a SPARQL-ordered (`0x08`+) dictionary,
/// without decoding its string! Returns `None` for byte-ordered files, overlay
/// edit IDs, or `Val::Str`.
#[inline]
fn fast_id_term_kind(ctx: &Ctx, v: &Val) -> Option<u8> {
    let dict = ctx.rete.dictionary();
    if dict.order() != crate::term_order::TermOrder::Sparql {
        return None;
    }
    match *v {
        Val::Id(id) if id < 0 => {
            let pid = (-id - 1) as u64;
            if pid == 0 || pid > dict.predicate_count_u64() {
                return None;
            }
            Some(1) // predicate-only IRI
        }
        Val::Id(id) => {
            let node = id as u64;
            let (si, local) = dict.node_section_id_u64(node)?;
            let g = dict.section_groups(si)?;
            let blank_end = g.0[crate::term_order::G_BLANK as usize];
            if local <= blank_end {
                return Some(0);
            }
            let iri_end = blank_end + g.0[crate::term_order::G_IRI as usize];
            if local <= iri_end {
                return Some(1);
            }
            if local <= g.lit_end_u64() {
                return Some(2);
            }
            Some(3)
        }
        Val::Str(_) => None,
    }
}

/// Whether `v` is a canonical base dictionary `Val::Id` proven in O(1) via
/// `GroupCounts` to be a non-literal (`Blank`, `Iri`, or `Triple`). Such a term
/// has one unique canonical `Val::Id` across the entire query and compares purely
/// by term identity under `=`, `!=`, `IN`, and `sameTerm`.
#[inline]
fn is_exact_non_literal_id(ctx: &Ctx, v: &Val) -> bool {
    matches!(fast_id_term_kind(ctx, v), Some(0 | 1 | 3))
}

/// The builtins [`func_bool`] evaluates — the ones whose result *is* a
/// boolean. Every other builtin used as a condition takes the effective boolean
/// value of the term it returns.
fn is_boolean_builtin(f: Builtin) -> bool {
    matches!(
        f,
        Builtin::IsIri
            | Builtin::IsBlank
            | Builtin::IsLiteral
            | Builtin::IsNumeric
            | Builtin::IsTriple
            | Builtin::HasLang
            | Builtin::HasLangDir
            | Builtin::Contains
            | Builtin::StrStarts
            | Builtin::StrEnds
            | Builtin::Regex
            | Builtin::LangMatches
            | Builtin::GeoSfContains
            | Builtin::GeoSfWithin
            | Builtin::GeoSfIntersects
            | Builtin::GeoSfDisjoint
            | Builtin::GeoSfEquals
            | Builtin::Geo3Contains
            | Builtin::Geo3Within
            | Builtin::Geo3Adjacent
    )
}

/// Evaluate a value-returning built-in (string/numeric); `None` for predicates.
fn func_value(f: Builtin, args: &[FExpr], ctx: &Ctx, b: &Row) -> Option<Arc<str>> {
    let a0 = || args.first().and_then(|e| e.value(ctx, b));
    let int = |x: i128| -> Option<Arc<str>> { Some(Arc::from(num::int_term(x))) };
    // A numeric built-in's result: a value, or an overflow to report.
    let numv = |r: Result<Number, NumErr>| -> Option<Arc<str>> {
        match r {
            Ok(n) => Some(Arc::from(n.term())),
            Err(_) => {
                diag::overflow(f);
                None
            }
        }
    };
    // Unescaped lexical value of a term token (the text the SPARQL string
    // functions operate on); `make_literal` re-escapes when building results.
    let lex = |t: &str| crate::terms::lexical(t).into_owned();
    // A plain (simple) literal result.
    let s = |x: String| -> Option<Arc<str>> { Some(Arc::from(make_literal(&x, None, None))) };
    // A string-valued result carrying `lang` (when non-empty), per the SPARQL
    // "string literal" preservation rules for UCASE/LCASE/SUBSTR/STR{BEFORE,AFTER}.
    let sl = |x: String, lang: Option<&str>| -> Option<Arc<str>> {
        Some(Arc::from(make_literal(&x, lang, None)))
    };
    // Argument `i`, reporting it when it is an unbound variable.
    let arg = |i: usize| {
        let v = args.get(i).and_then(|e| e.value(ctx, b));
        if v.is_none() {
            missing_arg(f, i, args);
        }
        v
    };
    // The numeric value of argument 1 for ABS / CEIL / FLOOR / ROUND, reporting
    // a term that is not one: a literal of a numeric datatype (fn:abs and the
    // others take a numeric; a string is a type error, whatever its text).
    let n0 = || {
        let a = arg(0)?;
        let n = value::number(&a);
        if n.is_none() {
            // A valid number an `i128` cannot hold is not a type error.
            if value::numeric(&a).is_some() {
                diag::overflow(f);
            } else {
                diag::not_a_number(f, 1, &a);
            }
        }
        n
    };
    // Argument `i` as a number, reporting why it is not one.
    let n_arg = |i: usize| {
        let a = arg(i)?;
        let n = value::number(&a);
        if n.is_none() {
            if value::numeric(&a).is_some() {
                diag::overflow(f);
            } else {
                diag::not_a_number(f, i + 1, &a);
            }
        }
        n
    };
    // The xsd:dateTime parts of argument 1, reporting a value that is not one.
    let dtm = || {
        let a = a0()?;
        let r = parse_datetime(&lex(&a));
        if r.is_none() {
            diag::bad_datetime(f, &a);
        }
        r
    };
    match f {
        // STR is defined for a literal and an IRI. A blank node has no lexical
        // form (SPARQL 1.1 §17.4.2.5): the expression is an error, so the row
        // binds nothing, and the label `_:b0` never reaches a string.
        Builtin::Str => {
            let a = a0()?;
            if a.starts_with("_:") {
                diag::bad_arg(f, 1, &a);
                return None;
            }
            // A stored file's lexical form is its base64, as in the input.
            if crate::blob::is_ref_token(&a) {
                return s(lex(&ctx.rete.dictionary().expand_blob(a.to_string())));
            }
            s(lex(&a))
        }
        // RDF-star accessors return the component TERM (an IRI/literal/quoted
        // triple), not a lexical string; TRIPLE builds a quoted triple from three
        // term values. `None` (a type error) when the argument is not a quoted
        // triple, matching the SPARQL-star spec.
        Builtin::Subject => {
            crate::ingest::quoted_triple_parts(&a0()?).map(|(x, _, _)| Arc::from(x.as_str()))
        }
        Builtin::Predicate => {
            crate::ingest::quoted_triple_parts(&a0()?).map(|(_, x, _)| Arc::from(x.as_str()))
        }
        Builtin::Object => {
            crate::ingest::quoted_triple_parts(&a0()?).map(|(_, _, x)| Arc::from(x.as_str()))
        }
        // TRIPLE(s, p, o) is an error unless the subject is an IRI or blank node
        // and the predicate an IRI (SPARQL 1.2). The internal `QuotedToken`
        // skips the check; its arguments come from triples that exist, RDF-star
        // ones with a quoted subject included.
        Builtin::TripleTerm | Builtin::QuotedToken => {
            let sub = a0()?;
            let pred = args.get(1).and_then(|e| e.value(ctx, b))?;
            let obj = args.get(2).and_then(|e| e.value(ctx, b))?;
            if f == Builtin::TripleTerm {
                if sub.starts_with('"') || crate::terms::is_quoted_triple(&sub) {
                    diag::bad_arg(f, 1, &sub);
                    return None;
                }
                if !is_iri(&pred) || crate::terms::is_quoted_triple(&pred) {
                    diag::bad_arg(f, 2, &pred);
                    return None;
                }
            }
            Some(Arc::from(format!("<<{sub} {pred} {obj}>>")))
        }
        // STRLEN/UCASE/LCASE/SUBSTR/ENCODE_FOR_URI and the hashes require a STRING
        // literal argument — `string_arg` errors (→ None, a type error) on an IRI,
        // blank node, or non-string typed literal, matching SPARQL (and CONCAT,
        // which already type-checks). Without this, STRLEN(42) wrongly returned 2
        // (Oxigraph differential). `string_arg`'s tag also carries the language onto
        // the UCASE/LCASE/SUBSTR result.
        Builtin::StrLen => {
            let a = a0()?;
            string_arg_of(f, 0, &a)?;
            int(lex(&a).chars().count() as i128)
        }
        Builtin::UCase => {
            let a = a0()?;
            let lang = string_arg_of(f, 0, &a)?;
            sl(lex(&a).to_uppercase(), lang.as_deref())
        }
        Builtin::LCase => {
            let a = a0()?;
            let lang = string_arg_of(f, 0, &a)?;
            sl(lex(&a).to_lowercase(), lang.as_deref())
        }
        Builtin::Abs => numv(num::abs(n0()?)),
        Builtin::Ceil => numv(num::round(n0()?, num::Rounding::Ceil)),
        Builtin::Floor => numv(num::round(n0()?, num::Rounding::Floor)),
        // SPARQL ROUND rounds a tie toward +∞ (`floor(x + 0.5)`), unlike Rust's
        // `f64::round` which rounds a tie away from zero, so ROUND(-3.5) is -3,
        // not -4 (caught by the Oxigraph differential). Types are kept: a
        // decimal stays a decimal, an integer an integer.
        Builtin::Round => numv(num::round(n0()?, num::Rounding::Round)),
        Builtin::Trunc => numv(num::round(n0()?, num::Rounding::Trunc)),
        Builtin::Neg => numv(num::neg(n0()?)),
        // XPath math functions and the OpenMath symbols behind them.
        Builtin::MathPi
        | Builtin::MathExp
        | Builtin::MathExp10
        | Builtin::MathLog
        | Builtin::MathLog10
        | Builtin::MathPow
        | Builtin::MathSqrt
        | Builtin::MathSin
        | Builtin::MathCos
        | Builtin::MathTan
        | Builtin::MathAsin
        | Builtin::MathAcos
        | Builtin::MathAtan
        | Builtin::MathAtan2
        | Builtin::OmE
        | Builtin::OmRoot
        | Builtin::OmLog
        | Builtin::OmMin
        | Builtin::OmMax => {
            let mut nums = Vec::with_capacity(args.len());
            for i in 0..args.len() {
                nums.push(n_arg(i)?);
            }
            Some(Arc::from(mathfn::apply(f, &nums)?.term()))
        }
        Builtin::Concat => {
            // Every argument must be a string literal (else a type error); the
            // result keeps the common language tag iff all share that same
            // non-empty tag, and is a simple literal otherwise.
            let mut out = String::new();
            let mut lang: Option<Option<String>> = None;
            for (i, a) in args.iter().enumerate() {
                let v = a.value(ctx, b)?;
                let this = string_arg_of(f, i, &v)?;
                out.push_str(&lex(&v));
                lang = Some(match lang {
                    None => this,
                    Some(prev) if prev == this => prev,
                    Some(_) => None,
                });
            }
            sl(out, lang.flatten().as_deref())
        }
        Builtin::SubStr => {
            let a = a0()?;
            let lang = string_arg_of(f, 0, &a)?;
            let chars: Vec<char> = lex(&a).chars().collect();
            // The start and length are numbers (a string is a type error).
            let start = value::numeric(&args.get(1)?.value(ctx, b)?)?.max(1.0) as usize - 1;
            let it = chars.iter().skip(start);
            let out: String = match args.get(2) {
                Some(lenarg) => it
                    .take(value::numeric(&lenarg.value(ctx, b)?)?.max(0.0) as usize)
                    .collect(),
                None => it.collect(),
            };
            sl(out, lang.as_deref())
        }
        // STRBEFORE/STRAFTER: arg1 and arg2 must both be string literals and be
        // argument-compatible (arg2 simple, or sharing arg1's tag) — else a type
        // error. A found needle (or empty needle) yields a result carrying
        // arg1's language tag; a *not-found* needle yields a simple literal "".
        Builtin::StrBefore => {
            let a = a0()?;
            let c = args.get(1)?.value(ctx, b)?;
            let Some(lang) = before_after_lang(&a, &c) else {
                binary_type_error(f, args, Some(&a), Some(&c));
                return None;
            };
            let (t, needle) = (lex(&a), lex(&args.get(1)?.value(ctx, b)?));
            match (needle.is_empty(), t.find(&needle)) {
                (true, _) => sl(String::new(), lang.as_deref()),
                (false, Some(i)) => sl(t[..i].to_string(), lang.as_deref()),
                (false, None) => s(String::new()),
            }
        }
        Builtin::StrAfter => {
            let a = a0()?;
            let c = args.get(1)?.value(ctx, b)?;
            let Some(lang) = before_after_lang(&a, &c) else {
                binary_type_error(f, args, Some(&a), Some(&c));
                return None;
            };
            let (t, needle) = (lex(&a), lex(&args.get(1)?.value(ctx, b)?));
            match (needle.is_empty(), t.find(&needle)) {
                (true, _) => sl(t, lang.as_deref()),
                (false, Some(i)) => sl(t[i + needle.len()..].to_string(), lang.as_deref()),
                (false, None) => s(String::new()),
            }
        }
        // STRDT/STRLANG require a simple string arg1 (RDF 1.1): a lang-tagged or
        // otherwise-typed literal is a type error.
        Builtin::StrDt => {
            let v = simple_arg(f, &arg(0)?)?;
            let t = arg(1)?;
            let Some(dt) = iri_content(&t) else {
                diag::bad_constructor_arg(f, 2, &t);
                return None;
            };
            Some(Arc::from(make_literal(&v, None, Some(dt))))
        }
        // LANGDIR(literal) → the base direction as a plain literal (`"rtl"`),
        // `""` for a literal without one; a non-literal is an error.
        Builtin::LangDir => {
            let a = arg(0)?;
            if !a.starts_with('"') {
                diag::not_a_literal(f, &a);
                return None;
            }
            Some(Arc::from(format!(
                "\"{}\"",
                crate::terms::lang_dir(&a).unwrap_or_default()
            )))
        }
        // STRLANGDIR(string, lang, dir): a directional language string. The
        // direction must be exactly `ltr` or `rtl`.
        Builtin::StrLangDir => {
            let v = simple_arg(f, &arg(0)?)?;
            let lang = lex_string_arg(f, 2, &arg(1)?)?;
            if !is_language_tag(&lang) {
                diag::bad_arg(f, 2, &arg(1)?);
                return None;
            }
            let dir = lex_string_arg(f, 3, &arg(2)?)?;
            if dir != "ltr" && dir != "rtl" {
                diag::bad_arg(f, 3, &arg(2)?);
                return None;
            }
            Some(Arc::from(make_literal(
                &v,
                Some(&format!("{lang}--{dir}")),
                None,
            )))
        }
        Builtin::StrLang => {
            let v = simple_arg(f, &arg(0)?)?;
            // The language tag is a simple literal too: not an IRI or a blank
            // node read by its token text.
            let lang = lex_string_arg(f, 2, &arg(1)?)?;
            // An empty or malformed tag would make a malformed literal
            // (`"x"@`, `"x"@en us`): a type error instead.
            if !is_language_tag(&lang) {
                diag::bad_arg(f, 2, &arg(1)?);
                return None;
            }
            Some(Arc::from(make_literal(&v, Some(&lang), None)))
        }
        // IRI()/URI(): an IRI argument passes through; a string becomes <...>.
        Builtin::Iri => {
            let a = a0()?;
            if is_iri(&a) {
                Some(a)
            } else {
                // A string literal only: a blank node (or a number) is an error,
                // not an IRI spelled from its token.
                Some(Arc::from(format!("<{}>", lex_string_arg(f, 1, &a)?)))
            }
        }
        Builtin::EncodeForUri => {
            let a = a0()?;
            string_arg_of(f, 0, &a)?;
            s(encode_for_uri(&lex(&a)))
        }
        Builtin::Replace => {
            let a = a0()?;
            let lang = string_arg_of(f, 0, &a)?; // arg1 must be a string literal
            let text = lex(&a);
            let pat = lex_string_arg(f, 2, &args.get(1)?.value(ctx, b)?)?;
            let rep = lex_string_arg(f, 3, &args.get(2)?.value(ctx, b)?)?;
            let flags = match args.get(3) {
                Some(e) => lex_string_arg(f, 4, &e.value(ctx, b)?)?,
                None => String::new(),
            };
            let Some(out) = ctx.resolver.regex_replace(&pat, &flags, &text, &rep) else {
                diag::invalid_regex(f, &pat, &flags);
                return None;
            };
            sl(out, lang.as_deref())
        }
        Builtin::Md5 | Builtin::Sha1 | Builtin::Sha256 | Builtin::Sha384 | Builtin::Sha512 => {
            let a = a0()?;
            string_arg_of(f, 0, &a)?;
            s(hash_hex(f, &lex(&a)))
        }
        // Date/time accessors over an xsd:dateTime lexical form.
        Builtin::Year => int(i128::from(dtm()?.0)),
        Builtin::Month => int(i128::from(dtm()?.1)),
        Builtin::Day => int(i128::from(dtm()?.2)),
        Builtin::Hours => int(i128::from(dtm()?.3)),
        Builtin::Minutes => int(i128::from(dtm()?.4)),
        // SECONDS is an xsd:decimal, whole seconds included.
        Builtin::Seconds => Some(Arc::from(Number::decimal_from_f64(dtm()?.5)?.term())),
        // TZ → the timezone as a simple literal ("Z", "-08:00", or "").
        Builtin::Tz => s(dtm()?.6),
        // TIMEZONE → an xsd:dayTimeDuration; a value with no timezone errors.
        Builtin::Timezone => {
            let dur = tz_to_duration(&dtm()?.6)?;
            Some(Arc::from(make_literal(
                &dur,
                None,
                Some("http://www.w3.org/2001/XMLSchema#dayTimeDuration"),
            )))
        }
        Builtin::CastInteger
        | Builtin::CastDecimal
        | Builtin::CastFloat
        | Builtin::CastDouble
        | Builtin::CastBoolean
        | Builtin::CastString => cast_to(&a0()?, f),
        // RAND() → an xsd:double in [0, 1).
        Builtin::Rand => {
            let r = (random_u64() >> 11) as f64 / (1u64 << 53) as f64;
            Some(Arc::from(make_literal(
                &format!("{r}"),
                None,
                Some("http://www.w3.org/2001/XMLSchema#double"),
            )))
        }
        // UUID() → a urn:uuid: IRI; STRUUID() → the bare UUID as a simple literal.
        Builtin::Uuid => Some(Arc::from(format!("<urn:uuid:{}>", uuid_v4()))),
        Builtin::StrUuid => s(uuid_v4()),
        // BNODE(): a fresh blank node; BNODE("str"): a blank node keyed by the
        // string (same string → same node within a result, via a stable hash).
        Builtin::BNode => match args.first().and_then(|e| e.value(ctx, b)) {
            Some(v) => {
                use std::hash::{Hash, Hasher};
                let mut h = std::collections::hash_map::DefaultHasher::new();
                lex(&v).hash(&mut h);
                Some(Arc::from(format!("_:b{:016x}", h.finish())))
            }
            None => Some(Arc::from(format!("_:b{:016x}", random_u64()))),
        },
        // DATATYPE(literal) → the datatype IRI term (`<...>`): the explicit
        // `^^<dt>`, else `rdf:langString` for a language-tagged literal, else
        // `xsd:string` for a plain one. A non-literal (IRI/blank) is a type
        // error → `None` (FILTER sees it as false).
        Builtin::Datatype => {
            let a = arg(0)?;
            // A stored file, or a sealed one the keys open, is the base64 literal it
            // was built from; a sealed one without its key is `rete:sealed`.
            let opens = crate::seal::is_sealed_token(&a)
                && ctx
                    .rete
                    .dictionary()
                    .blobs()
                    .is_some_and(|b| b.has_key_for(&a));
            if crate::blob::is_blob_token(&a) || opens {
                return Some(Arc::from(format!("<{}>", crate::blob::XSD_BASE64)));
            }
            let Some(iri) = datatype_iri(&a) else {
                diag::not_a_literal(f, &a);
                return None;
            };
            Some(Arc::from(format!("<{iri}>")))
        }
        // LANG(literal) → its language tag as a plain literal (`"en"`), or `""`
        // for a non-language-tagged literal; non-literal → `None`.
        Builtin::Lang => {
            let a = arg(0)?;
            let Some(l) = lang_of(&a) else {
                diag::not_a_literal(f, &a);
                return None;
            };
            Some(Arc::from(format!("\"{l}\"")))
        }
        // GeoSPARQL relations in value position (e.g. `BIND(geof:sfWithin(..) AS ?x)`)
        // → a typed xsd:boolean; a type error → None (unbound).
        Builtin::GeoSfContains
        | Builtin::GeoSfWithin
        | Builtin::GeoSfIntersects
        | Builtin::GeoSfDisjoint
        | Builtin::GeoSfEquals => {
            let r = geo_relation(f, &a0()?, &args.get(1)?.value(ctx, b)?)?;
            Some(Arc::from(bool_literal(r)))
        }
        // geof:distance(g1, g2, unitIRI) → xsd:double.
        Builtin::GeoDistance => {
            let unit = geo_unit(&args.get(2)?.value(ctx, b)?)?;
            let d = crate::geo::distance(
                &wkt_arg(&a0()?)?,
                &wkt_arg(&args.get(1)?.value(ctx, b)?)?,
                unit,
            )?;
            Some(Arc::from(make_literal(
                &fmt_plain(d),
                None,
                Some(XSD_DOUBLE),
            )))
        }
        // geof:envelope(g) → the bounding box as a geo:wktLiteral POLYGON.
        Builtin::GeoEnvelope => {
            let wkt = crate::geo::envelope_wkt(&wkt_arg(&a0()?)?)?;
            Some(Arc::from(make_literal(
                &wkt,
                None,
                Some(crate::geo::GEO_WKT),
            )))
        }
        // geo3 3D relations in value position → xsd:boolean.
        Builtin::Geo3Contains | Builtin::Geo3Within | Builtin::Geo3Adjacent => {
            let gap = args.get(2).and_then(|e| e.value(ctx, b));
            let r = geo3_relation(f, &a0()?, &args.get(1)?.value(ctx, b)?, gap)?;
            Some(Arc::from(bool_literal(r)))
        }
        // geo3:distance3D(g1, g2) → xsd:double (min AABB gap, literal's own unit).
        // Stored files (crate::blob). blobSize / blobType answer an inline
        // base64Binary literal too; blobRef only a stored one.
        Builtin::BlobSize => {
            let a = a0()?;
            if let Some((len, _)) = crate::blob::ref_len_mime(&a) {
                return int(len as i128);
            }
            let l = crate::blob::base64_lexical(&a)?;
            let pad = l.bytes().rev().take_while(|&c| c == b'=').count();
            int((l.len() / 4 * 3).saturating_sub(pad) as i128)
        }
        Builtin::BlobType => {
            let a = a0()?;
            if let Some((_, mime)) = crate::blob::ref_len_mime(&a) {
                return s(mime);
            }
            let l = crate::blob::base64_lexical(&a)?;
            // as much as sniff reads, so an inline file and a stored copy agree
            let n = crate::blob::SNIFF_HEAD.div_ceil(3) * 4;
            let head = crate::blob::b64_decode(&l[..l.len().min(n)])?;
            s(crate::blob::sniff(&head).to_string())
        }
        // isSealed(?x): is the term a sealed value (with or without its key).
        Builtin::IsSealed => {
            let a = a0()?;
            Some(Arc::from(bool_literal(crate::seal::is_sealed_token(&a))))
        }
        Builtin::BlobRef => {
            let t = a0()?;
            if let Some(r) = crate::seal::SealedRef::parse_token(&t) {
                let (at, len) = ctx.rete.dictionary().blobs()?.sealed_range(&r)?;
                return s(format!(
                    "off={at}&len={len}&type={}&seal=rsl1&slot={}&rel={}",
                    r.mime.replace('+', "%2B"),
                    r.slot,
                    r.rel
                ));
            }
            let r = crate::blob::BlobRef::parse_token(&t)?;
            let (at, len) = ctx.rete.dictionary().blobs()?.range(&r)?;
            s(format!(
                "off={at}&len={len}&type={}",
                r.mime.replace('+', "%2B")
            ))
        }
        Builtin::Geo3Distance => {
            let d =
                crate::geo3::distance(&geo3_arg(&a0()?)?, &geo3_arg(&args.get(1)?.value(ctx, b)?)?);
            Some(Arc::from(make_literal(
                &fmt_plain(d),
                None,
                Some(XSD_DOUBLE),
            )))
        }
        _ => None,
    }
}

const XSD_DOUBLE: &str = "http://www.w3.org/2001/XMLSchema#double";

/// A `geo:wktLiteral` (leniently: also a plain/`xsd:string`) literal term →
/// [`crate::geo::Geometry`]. `None` for a non-literal, an other-typed literal
/// (e.g. `geo:gmlLiteral`), or malformed WKT — all type errors.
fn wkt_arg(token: &str) -> Option<crate::geo::Geometry> {
    if !token.starts_with('"') {
        return None;
    }
    match datatype_iri(token).as_deref() {
        Some(crate::geo::GEO_WKT) | Some(XSD_STRING) | None => {}
        Some(_) => return None,
    }
    crate::geo::parse_wkt(&crate::terms::lexical(token))
}

/// Evaluate a GeoSPARQL relation builtin on two term tokens.
fn geo_relation(f: Builtin, t1: &str, t2: &str) -> Option<bool> {
    let rel = match f {
        Builtin::GeoSfContains => crate::geo::Rel::Contains,
        Builtin::GeoSfWithin => crate::geo::Rel::Within,
        Builtin::GeoSfIntersects => crate::geo::Rel::Intersects,
        Builtin::GeoSfDisjoint => crate::geo::Rel::Disjoint,
        Builtin::GeoSfEquals => crate::geo::Rel::Equals,
        _ => return None,
    };
    crate::geo::relate(rel, &wkt_arg(t1)?, &wkt_arg(t2)?)
}

/// A 3D geometry literal (`geo3:wktLiteral3D` / `geo3:box3dLiteral`, leniently also
/// `geo:wktLiteral` / plain string) → its AABB. `None` for any other term (type error).
fn geo3_arg(token: &str) -> Option<crate::geo3::Aabb> {
    if !token.starts_with('"') {
        return None;
    }
    match datatype_iri(token).as_deref() {
        Some(crate::geo3::WKT3)
        | Some(crate::geo3::BOX3D)
        | Some(crate::geo::GEO_WKT)
        | Some(XSD_STRING)
        | None => {}
        Some(_) => return None,
    }
    crate::geo3::parse(&crate::terms::lexical(token))
}

/// Evaluate a geo3 relation builtin on two geometry terms (+ optional gap for adjacency).
fn geo3_relation(f: Builtin, t1: &str, t2: &str, gap: Option<Arc<str>>) -> Option<bool> {
    let rel = match f {
        Builtin::Geo3Contains => crate::geo3::Rel3::Contains,
        Builtin::Geo3Within => crate::geo3::Rel3::Within,
        Builtin::Geo3Adjacent => crate::geo3::Rel3::Adjacent,
        _ => return None,
    };
    let g = gap.and_then(|t| as_number(&t)).unwrap_or(0.0);
    Some(crate::geo3::relate(rel, &geo3_arg(t1)?, &geo3_arg(t2)?, g))
}

/// A units IRI term (`<…/metre>` / `<…/degree>`) → [`crate::geo::Unit`].
fn geo_unit(token: &str) -> Option<crate::geo::Unit> {
    match iri_content(token)? {
        crate::geo::UOM_METRE => Some(crate::geo::Unit::Metre),
        crate::geo::UOM_DEGREE => Some(crate::geo::Unit::Degree),
        _ => None,
    }
}

/// The datatype IRI of a literal term (see [`Builtin::Datatype`]). Returns the
/// IRI content without angle brackets; the call site adds them.
use crate::terms::{
    iri_content, is_iri, lang_tag as lang_of, literal_datatype as datatype_iri, make_literal,
};

const XSD_STRING: &str = "http://www.w3.org/2001/XMLSchema#string";

/// If `token` is a *string* literal — plain, `xsd:string`, or language-tagged —
/// returns its language tag (`None` when untagged). Returns the outer `None`
/// for a non-string term (IRI, blank, or non-string typed literal), which the
/// string built-ins treat as a type error.
fn string_arg(token: &str) -> Option<Option<String>> {
    if !is_iri(token) && token.starts_with('"') {
        if let Some(l) = lang_of(token).filter(|l| !l.is_empty()) {
            // RDF 1.2: the base direction travels with the tag (`ar--rtl`), so
            // two strings are compatible only with the same direction and a
            // string function keeps the direction on its result.
            return Some(Some(match crate::terms::lang_dir(token) {
                Some(d) => format!("{l}--{d}"),
                None => l,
            }));
        }
        if datatype_iri(token).as_deref() == Some(XSD_STRING) {
            return Some(None);
        }
    }
    None
}

/// The unescaped lexical value of `token` iff it is a *simple* string literal
/// (no language tag, datatype `xsd:string` or none); `None` otherwise. STRDT
/// and STRLANG require this of their first argument (RDF 1.1).
fn simple_string(token: &str) -> Option<String> {
    match string_arg(token) {
        Some(None) => Some(crate::terms::lexical(token).into_owned()),
        _ => None,
    }
}

/// SPARQL 1.1 §17.4.3 "argument compatibility" for the binary string functions
/// CONTAINS, STRSTARTS, STRENDS, STRBEFORE and STRAFTER. `text` is arg1 (the
/// haystack), `pat` is arg2 (the needle). The pair is compatible — and this
/// returns `true` — iff **both** are string literals AND either `pat` is a simple
/// literal or `xsd:string` (no language tag), or `text` and `pat` carry the same
/// language tag. Equivalently, an incompatible pair is one where `pat` has a
/// language tag that differs from `text`'s: a plain / `xsd:string` `pat` is always
/// compatible, and only the *pattern*'s tag (against the text's) matters — a
/// tagged `text` with a simple `pat` stays compatible, but a simple `text` with a
/// tagged `pat` does not. A `false` result is a type error at every call site (row
/// eliminated in a FILTER; unbound in value position).
fn args_compatible(text: &str, pat: &str) -> bool {
    let (Some(l_text), Some(l_pat)) = (string_arg(text), string_arg(pat)) else {
        return false; // a non-string argument is itself a type error
    };
    l_pat.is_none() || l_pat == l_text
}

/// STRBEFORE/STRAFTER: both arguments must be string literals and be
/// argument-compatible ([`args_compatible`]). Returns the tag to put on the
/// result (`arg1`'s), or `None` for a type error.
fn before_after_lang(arg1: &str, arg2: &str) -> Option<Option<String>> {
    if !args_compatible(arg1, arg2) {
        return None;
    }
    // args_compatible guarantees arg1 is a string literal, so this is `Some`.
    string_arg(arg1)
}

/// Parse an `xsd:dateTime` lexical form `[-]YYYY-MM-DDThh:mm:ss[.fff][TZ]` into
/// `(year, month, day, hour, minute, second, timezone)`. The timezone is the
/// raw suffix (`"Z"`, `"-08:00"`, …) or `""` when absent.
#[allow(clippy::type_complexity)]
fn parse_datetime(lex: &str) -> Option<(i64, u32, u32, u32, u32, f64, String)> {
    let (neg, rest) = match lex.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, lex),
    };
    let (date, timetz) = rest.split_once('T')?;
    let mut dp = date.split('-');
    let year: i64 = dp.next()?.parse().ok()?;
    let month: u32 = dp.next()?.parse().ok()?;
    let day: u32 = dp.next()?.parse().ok()?;
    let (time, tz) = if let Some(i) = timetz.find('Z') {
        (&timetz[..i], &timetz[i..])
    } else if let Some(i) = timetz.rfind(['+', '-']) {
        (&timetz[..i], &timetz[i..])
    } else {
        (timetz, "")
    };
    let mut tp = time.split(':');
    let hour: u32 = tp.next()?.parse().ok()?;
    let minute: u32 = tp.next()?.parse().ok()?;
    let second: f64 = tp.next()?.parse().ok()?;
    let year = if neg { -year } else { year };
    Some((year, month, day, hour, minute, second, tz.to_string()))
}

/// Convert a dateTime timezone suffix to an `xsd:dayTimeDuration` lexical form
/// (`"Z"` → `PT0S`, `"-08:00"` → `-PT8H`). `None` (a type error) when there is
/// no timezone, which is what `TIMEZONE` returns for an unzoned value.
fn tz_to_duration(tz: &str) -> Option<String> {
    if tz.is_empty() {
        return None;
    }
    if tz == "Z" {
        return Some("PT0S".to_string());
    }
    let sign = tz.starts_with('-');
    let h: u32 = tz.get(1..3)?.parse().ok()?;
    let m: u32 = tz.get(4..6)?.parse().ok()?;
    if h == 0 && m == 0 {
        return Some("PT0S".to_string());
    }
    let mut out = String::new();
    if sign {
        out.push('-');
    }
    out.push_str("PT");
    if h > 0 {
        out.push_str(&format!("{h}H"));
    }
    if m > 0 {
        out.push_str(&format!("{m}M"));
    }
    Some(out)
}

/// The effective boolean value of a term (SPARQL 1.1 §17.2.2), or `None` (a
/// type error) for a term that has no EBV: an IRI, a blank node, a
/// language-tagged literal, or a literal of any other datatype. A boolean or
/// numeric literal whose lexical form is invalid for its datatype (e.g.
/// `"abc"^^xsd:integer`) has EBV `false`, not an error.
fn term_ebv(token: &str) -> Option<bool> {
    if !token.starts_with('"') {
        return None;
    }
    match datatype_iri(token).as_deref() {
        Some("http://www.w3.org/2001/XMLSchema#boolean") => Some(matches!(
            crate::terms::lexical(token).as_ref(),
            "true" | "1"
        )),
        Some(dt) if is_numeric_ebv_dt(dt) => {
            Some(value::numeric(token).is_some_and(|n| n != 0.0 && !n.is_nan()))
        }
        Some(XSD_STRING) => Some(!crate::terms::lexical(token).is_empty()),
        _ => None,
    }
}

/// `isNumeric` (§17.4.2.4): a literal whose datatype is numeric (including the
/// types derived from `xsd:decimal`) and whose lexical form is valid for it.
fn is_numeric_term(token: &str) -> bool {
    if !token.starts_with('"') {
        return false;
    }
    let Some(dt) = datatype_iri(token) else {
        return false;
    };
    let Some(local) = dt.strip_prefix("http://www.w3.org/2001/XMLSchema#") else {
        return false;
    };
    if !is_numeric_ebv_dt(&dt) {
        return false;
    }
    let lex = crate::terms::lexical(token);
    match local {
        "decimal" => is_decimal_lexical(&lex),
        "float" | "double" => parse_xsd_double(&lex).is_some(),
        // xsd:integer and every type derived from it.
        _ => is_int_lexical(&lex),
    }
}

/// XSD numeric datatypes, including those derived from `xsd:decimal`, for the
/// EBV rule ("a numeric type or a typed literal with a datatype derived from a
/// numeric type", §17.2.2).
fn is_numeric_ebv_dt(dt: &str) -> bool {
    dt.strip_prefix("http://www.w3.org/2001/XMLSchema#")
        .is_some_and(|local| {
            matches!(
                local,
                "integer"
                    | "decimal"
                    | "float"
                    | "double"
                    | "int"
                    | "long"
                    | "short"
                    | "byte"
                    | "nonNegativeInteger"
                    | "nonPositiveInteger"
                    | "negativeInteger"
                    | "positiveInteger"
                    | "unsignedInt"
                    | "unsignedLong"
                    | "unsignedShort"
                    | "unsignedByte"
            )
        })
}

/// 8 random bytes as a `u64` (0 on the unlikely RNG failure — keeps the builtin
/// total rather than erroring).
fn random_u64() -> u64 {
    let mut buf = [0u8; 8];
    let _ = getrandom::getrandom(&mut buf);
    u64::from_le_bytes(buf)
}

/// A random version-4 UUID in canonical `8-4-4-4-12` hex form.
fn uuid_v4() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant 1
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

/// Numeric value of a term for **arithmetic** (`+ - * /`): a literal of a
/// numeric datatype — `xsd:integer`, `decimal`, `float`, `double` or one
/// derived from them, such as `xsd:int` — with a valid lexical form; a string
/// (or other non-numeric) literal is a type error (`None`).
fn arith_number(token: &str) -> Option<Number> {
    value::number(token)
}

/// The XSD numeric datatype IRIs accepted as a numeric *source* for a cast.
fn is_numeric_dt(dt: Option<&str>) -> bool {
    matches!(
        dt,
        Some(
            "http://www.w3.org/2001/XMLSchema#integer"
                | "http://www.w3.org/2001/XMLSchema#decimal"
                | "http://www.w3.org/2001/XMLSchema#float"
                | "http://www.w3.org/2001/XMLSchema#double"
        )
    )
}

fn is_int_lexical(s: &str) -> bool {
    let body = s.strip_prefix(['+', '-']).unwrap_or(s);
    !body.is_empty() && body.bytes().all(|b| b.is_ascii_digit())
}

fn is_decimal_lexical(s: &str) -> bool {
    let body = s.strip_prefix(['+', '-']).unwrap_or(s);
    let (int, frac) = body.split_once('.').unwrap_or((body, ""));
    let digits = |x: &str| x.bytes().all(|b| b.is_ascii_digit());
    (!int.is_empty() || !frac.is_empty()) && digits(int) && digits(frac)
}

/// Parse an XSD double/float lexical form to `f64` (handling `INF`/`-INF`/`NaN`,
/// rejecting the `inf` / `infinity` / `nan` spellings Rust would accept).
fn parse_xsd_double(s: &str) -> Option<f64> {
    value::xsd_double(s)
}

/// XSD constructor casts (`xsd:integer(x)`, …). String sources are validated
/// against the target's lexical space (an invalid form is a type error →
/// `None`); numeric/boolean *typed* sources convert by value. The harness
/// compares numerics by value, so only validity and the numeric value matter.
fn cast_to(token: &str, target: Builtin) -> Option<Arc<str>> {
    const NS: &str = "http://www.w3.org/2001/XMLSchema#";
    let dt = datatype_iri(token);
    let is_string_src = dt.as_deref() == Some(XSD_STRING);
    let is_numeric_src = is_numeric_dt(dt.as_deref())
        || (dt.as_deref().is_some_and(|d| d.starts_with(NS)) && value::numeric(token).is_some());
    let is_bool_src = dt.as_deref() == Some("http://www.w3.org/2001/XMLSchema#boolean");
    let raw = crate::terms::lexical(token);
    let src = raw.trim();
    let typed = |lex: String, ty: &str| {
        Some(Arc::from(make_literal(
            &lex,
            None,
            Some(&format!("{NS}{ty}")),
        )))
    };
    // The numeric value of a numeric- or boolean-typed source (`true` → 1).
    let bool_true = src == "true" || src == "1";
    let numeric_src = || -> Option<Number> {
        if is_numeric_src {
            value::number(token)
        } else if is_bool_src {
            Some(Number::Int(i128::from(bool_true)))
        } else {
            None
        }
    };
    let number = |n: Number| Some(Arc::from(n.term()));
    match target {
        // Numeric/boolean sources canonicalize (0.0 → "0", "0"^^xsd:boolean →
        // "false"); a string literal or IRI keeps its lexical value. A number
        // is written as XPath's `fn:string` does; an integer past an `i128`
        // keeps its text.
        Builtin::CastString if is_numeric_src => typed(
            value::number(token).map_or_else(|| src.to_string(), Number::string_form),
            "string",
        ),
        Builtin::CastString if is_bool_src => {
            typed(if bool_true { "true" } else { "false" }.into(), "string")
        }
        Builtin::CastString if dt.is_some() || is_iri(token) => typed(raw.into_owned(), "string"),
        Builtin::CastBoolean if is_bool_src => {
            typed(if bool_true { "true" } else { "false" }.into(), "boolean")
        }
        Builtin::CastBoolean if is_string_src => match src {
            "true" | "1" => typed("true".into(), "boolean"),
            "false" | "0" => typed("false".into(), "boolean"),
            _ => None,
        },
        Builtin::CastBoolean if is_numeric_src => typed(
            if value::numeric(token).is_some_and(|n| n != 0.0 && !n.is_nan()) {
                "true"
            } else {
                "false"
            }
            .into(),
            "boolean",
        ),
        Builtin::CastInteger => {
            let n = if is_string_src {
                num::parse_integer(src)?
            } else {
                match numeric_src()? {
                    Number::Int(i) => i,
                    d @ Number::Dec(..) => match num::round(d, num::Rounding::Trunc) {
                        Ok(Number::Dec(q, _)) => q,
                        _ => return None,
                    },
                    // NaN and the infinities have no integer.
                    n => {
                        let v = n.to_f64().trunc();
                        if !v.is_finite() || v.abs() >= 1.7e38 {
                            return None;
                        }
                        v as i128
                    }
                }
            };
            number(Number::Int(n))
        }
        Builtin::CastDecimal => {
            let n = if is_string_src {
                if !is_decimal_lexical(src) {
                    return None;
                }
                num::parse_decimal(src)?
            } else {
                match numeric_src()? {
                    Number::Int(i) => Number::Dec(i, 0),
                    d @ Number::Dec(..) => d,
                    // The shortest digits that read back as the value, as other
                    // engines do: `xsd:decimal(0.1e0)` is `0.1`.
                    Number::Float(f) if f.is_finite() => num::parse_decimal(&format!("{f}"))?,
                    Number::Double(d) => Number::decimal_from_f64(d)?,
                    Number::Float(_) => return None,
                }
            };
            number(n)
        }
        Builtin::CastFloat | Builtin::CastDouble => {
            let is_float = matches!(target, Builtin::CastFloat);
            let n = if is_string_src {
                let v = parse_xsd_double(src)?;
                if is_float {
                    Number::Float(if v.is_finite() {
                        src.parse().ok()?
                    } else {
                        v as f32
                    })
                } else {
                    Number::Double(v)
                }
            } else {
                let n = numeric_src()?;
                if is_float {
                    Number::Float(n.to_f32())
                } else {
                    Number::Double(n.to_f64())
                }
            };
            number(n)
        }
        _ => None,
    }
}

/// Format an `f64` as a plain decimal lexical (no forced scientific notation);
/// whole values print without a trailing `.0`.
fn fmt_plain(v: f64) -> String {
    if v == v.trunc() && v.is_finite() {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

/// `"true"`/`"false"` typed as `xsd:boolean` — a boolean expression's value in
/// value position (e.g. `BIND(?a IN (1,2) AS ?x)`).
fn bool_literal(v: bool) -> String {
    let lex = if v { "true" } else { "false" };
    format!("\"{lex}\"^^<http://www.w3.org/2001/XMLSchema#boolean>")
}

/// Percent-encode for `ENCODE_FOR_URI`: unreserved characters (RFC 3986
/// `ALPHA / DIGIT / - . _ ~`) pass through; everything else becomes `%XX` over
/// the UTF-8 bytes.
fn encode_for_uri(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &byte in s.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Lowercase hex digest for the SPARQL hash built-ins, over the UTF-8 bytes of
/// the lexical value.
fn hash_hex(f: Builtin, s: &str) -> String {
    use sha2::Digest;
    let bytes = s.as_bytes();
    match f {
        Builtin::Md5 => format!("{:x}", md5::Md5::digest(bytes)),
        Builtin::Sha1 => format!("{:x}", sha1::Sha1::digest(bytes)),
        Builtin::Sha256 => format!("{:x}", sha2::Sha256::digest(bytes)),
        Builtin::Sha384 => format!("{:x}", sha2::Sha384::digest(bytes)),
        Builtin::Sha512 => format!("{:x}", sha2::Sha512::digest(bytes)),
        _ => unreachable!("hash_hex called with non-hash builtin"),
    }
}

/// Evaluate a boolean built-in (type checks / string predicates) to `true`,
/// `false`, or `None` — a SPARQL **error** (an unbound or ill-typed argument,
/// an invalid regex). The error is the caller's to resolve (§17.2): a FILTER
/// drops the row, `!` keeps it an error, BIND leaves the variable unbound.
fn func_bool(f: Builtin, args: &[FExpr], ctx: &Ctx, b: &Row) -> Option<bool> {
    let val = |i: usize| args.get(i).and_then(|e| e.value(ctx, b));
    // CONTAINS/STRSTARTS/STRENDS take two string-literal args that must also be
    // argument-compatible (SPARQL 1.1 §17.4.3). A non-string OR an incompatible
    // pair is a type error (like CONCAT, which type-checks). The error is also
    // reported to the diagnostics sink (cold path only), exactly once, here at
    // its origin — an enclosing `!` / `&&` / `||` propagates it without
    // reporting it again. A plain no-match on valid strings feeds the
    // case-sensitivity hint once.
    let two = |g: fn(&str, &str) -> bool, bit: u8| {
        let (a, c) = (val(0), val(1));
        match (&a, &c) {
            (Some(a), Some(c)) if args_compatible(a, c) => {
                let r = g(&lexical(a), &lexical(c));
                if !r {
                    no_match(ctx, f, bit, args);
                }
                Some(r)
            }
            _ => {
                binary_type_error(f, args, a.as_deref(), c.as_deref());
                None
            }
        }
    };
    match f {
        // The type tests never fail on a bound term; an unbound or erroring
        // argument is an error like any other function's (§17.2).
        // On a SPARQL-ordered (`0x08`+) dictionary, `GroupCounts` answers all
        // four RDF term-kind predicates directly from `Val::Id` in O(1) without
        // decoding any string!
        Builtin::IsIri | Builtin::IsBlank | Builtin::IsLiteral | Builtin::IsTriple => {
            let v = args.first()?.val(ctx, b)?;
            if let Some(kind) = fast_id_term_kind(ctx, &v) {
                return Some(match f {
                    Builtin::IsBlank => kind == 0,
                    Builtin::IsIri => kind == 1,
                    Builtin::IsLiteral => kind == 2,
                    _ => kind == 3,
                });
            }
            let t = ctx.resolver.str_of(&v)?;
            Some(match f {
                Builtin::IsIri => t.starts_with('<') && !t.starts_with("<<"),
                Builtin::IsBlank => t.starts_with("_:"),
                Builtin::IsLiteral => t.starts_with('"'),
                _ => crate::terms::is_quoted_triple(&t),
            })
        }
        // isNumeric: a literal of a numeric datatype WITH a valid lexical form
        // (§17.4.2.4), not any literal whose text parses as a number, which
        // made isNumeric("10") true for an xsd:string.
        Builtin::IsNumeric => val(0).map(|t| is_numeric_term(&t)),
        // SPARQL 1.2 hasLANG / hasLANGDIR: whether a term is a literal with a
        // language tag / a base direction; false for any other bound term.
        Builtin::HasLang | Builtin::HasLangDir => {
            let t = val(0)?;
            if !t.starts_with('"') {
                return Some(false);
            }
            Some(if f == Builtin::HasLang {
                crate::terms::lang_tag(&t).is_some_and(|l| !l.is_empty())
            } else {
                crate::terms::lang_dir(&t).is_some()
            })
        }
        Builtin::Contains => two(|a, c| a.contains(c), diag::MISS_CONTAINS),
        Builtin::StrStarts => two(|a, c| a.starts_with(c), diag::MISS_STRSTARTS),
        Builtin::StrEnds => two(|a, c| a.ends_with(c), diag::MISS_STRENDS),
        // REGEX(text, pattern [, flags]) — SPARQL flags i/m/s/x map to inline
        // regex flags. An invalid pattern is an error (and a diagnostic).
        // The matcher is compiled once per query (memoized); literal patterns
        // skip the regex engine entirely.
        Builtin::Regex => {
            let (text, pat) = (val(0), val(1));
            match (&text, &pat) {
                // The text argument must be a string literal — a non-string is a
                // type error, matching SPARQL and CONTAINS above.
                (Some(text), Some(pat))
                    if string_arg(text).is_some() && string_arg(pat).is_some() =>
                {
                    // The flags are a string literal as well: an IRI or a blank
                    // node is no flag string.
                    let flags = match args.get(2) {
                        None => String::new(),
                        Some(e) => lex_string_arg(f, 3, &e.value(ctx, b)?)?.to_string(),
                    };
                    let pat = lexical(pat);
                    match ctx.resolver.regex_try(&pat, &flags, &lexical(text)) {
                        Some(true) => Some(true),
                        Some(false) => {
                            if !flags.contains('i') {
                                no_match(ctx, f, diag::MISS_REGEX, args);
                            }
                            Some(false)
                        }
                        None => {
                            diag::invalid_regex(f, &pat, &flags);
                            None
                        }
                    }
                }
                _ => {
                    regex_type_error(f, args, text.as_deref(), pat.as_deref());
                    None
                }
            }
        }
        // LANGMATCHES(tag, range): basic-filtering language-range match
        // (case-insensitive; "*" matches any non-empty tag).
        Builtin::LangMatches => {
            let (tag, range) = (val(0)?, val(1)?);
            Some(lang_matches(
                &lex_string_arg(f, 1, &tag)?,
                &lex_string_arg(f, 2, &range)?,
            ))
        }
        // GeoSPARQL topological relations: a malformed / non-geometry argument
        // is a type error.
        Builtin::GeoSfContains
        | Builtin::GeoSfWithin
        | Builtin::GeoSfIntersects
        | Builtin::GeoSfDisjoint
        | Builtin::GeoSfEquals => geo_relation(f, &val(0)?, &val(1)?),
        // geo3 3D relations (a malformed argument is a type error).
        Builtin::Geo3Contains | Builtin::Geo3Within | Builtin::Geo3Adjacent => {
            geo3_relation(f, &val(0)?, &val(1)?, val(2))
        }
        // Not a boolean builtin: callers route those through `is_boolean_builtin`
        // and take the EBV of the value instead.
        _ => None,
    }
}

/// A string predicate returned `false` on valid string arguments: report it to
/// the diagnostics sink once per function per query (a bit test per row after
/// that), for the case-sensitivity hint.
#[inline]
fn no_match(ctx: &Ctx, f: Builtin, bit: u8, args: &[FExpr]) {
    let seen = ctx.miss_mask.get();
    if seen & bit == 0 {
        ctx.miss_mask.set(seen | bit);
        if let Some(needle) = args.get(1) {
            diag::note_no_match(f, needle);
        }
    }
}

/// BCP 47 shape of a language tag (RDF 1.1 `LANGTAG`): a primary subtag of
/// letters, then any number of `-` subtags of letters and digits.
fn is_language_tag(tag: &str) -> bool {
    let mut parts = tag.split('-');
    let first = parts.next().unwrap_or("");
    !first.is_empty()
        && first.bytes().all(|b| b.is_ascii_alphabetic())
        && parts.all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// The unescaped lexical value of `token` iff it is a string literal (plain,
/// `xsd:string` or language-tagged); otherwise the argument is reported at
/// 1-based `pos` and the call is a type error. For the arguments a string
/// function reads by text (a pattern, flags, a language range), where an IRI or
/// a blank node would otherwise be read by its token: `_:b0`.
fn lex_string_arg(f: Builtin, pos: usize, token: &str) -> Option<String> {
    if string_arg(token).is_some() {
        Some(crate::terms::lexical(token).into_owned())
    } else {
        diag::bad_arg(f, pos, token);
        None
    }
}

/// [`simple_string`] for argument 1 of STRDT / STRLANG, reporting a term that
/// is not a simple literal.
#[inline]
fn simple_arg(f: Builtin, token: &str) -> Option<String> {
    let v = simple_string(token);
    if v.is_none() {
        diag::bad_constructor_arg(f, 1, token);
    }
    v
}

/// `a op c` with XSD type promotion; an error for a zero divisor (integers and
/// decimals) or a result that does not fit (the caller reports it).
#[inline]
fn arith(op: ArithOp, a: Number, c: Number) -> Result<Number, NumErr> {
    match op {
        ArithOp::Add => num::add(a, c),
        ArithOp::Sub => num::sub(a, c),
        ArithOp::Mul => num::mul(a, c),
        ArithOp::Div => num::div(a, c),
    }
}

/// One operand of `+ - * /` as a number (with its term, for the division-by-
/// zero sample), reporting an unbound variable or a non-numeric term.
#[inline]
fn arith_operand(
    op: ArithOp,
    pos: usize,
    e: &FExpr,
    ctx: &Ctx,
    b: &Row,
) -> Option<(Number, Arc<str>)> {
    let Some(t) = e.value(ctx, b) else {
        missing_operand(diag::Site::arith(op), pos, e);
        return None;
    };
    match arith_number(&t) {
        Some(n) => Some((n, t)),
        None => {
            // A valid number an `i128` cannot hold is not a type error.
            if value::numeric(&t).is_some() {
                diag::overflow(diag::Site::arith(op));
            } else {
                diag::not_a_number(diag::Site::arith(op), pos, &t);
            }
            None
        }
    }
}

/// An operand evaluated to nothing: report it when it is a bare variable
/// (unbound in this row); a nested expression reports its own error.
fn missing_operand(site: diag::Site, pos: usize, e: &FExpr) {
    if let FExpr::Var(v) = e {
        diag::unbound(site, pos, v);
    }
}

/// An argument evaluated to nothing: report it when it is a bare variable
/// (unbound in this row). A nested expression that failed is not reported
/// here — the nested function reports its own error.
fn missing_arg(f: Builtin, i: usize, args: &[FExpr]) {
    if let Some(FExpr::Var(v)) = args.get(i) {
        diag::unbound(f, i + 1, v);
    }
}

/// Why CONTAINS / STRSTARTS / STRENDS raised a type error.
#[cold]
#[inline(never)]
fn binary_type_error(f: Builtin, args: &[FExpr], a: Option<&str>, c: Option<&str>) {
    let mut both_strings = true;
    for (i, v) in [a, c].into_iter().enumerate() {
        match v {
            None => {
                both_strings = false;
                missing_arg(f, i, args);
            }
            Some(t) if string_arg(t).is_none() => {
                both_strings = false;
                diag::bad_arg(f, i + 1, t);
            }
            Some(_) => {}
        }
    }
    if let (true, Some(a), Some(c)) = (both_strings, a, c) {
        diag::lang_mismatch(f, a, c);
    }
}

/// Why REGEX raised a type error (non-string text, or a missing argument).
#[cold]
#[inline(never)]
fn regex_type_error(f: Builtin, args: &[FExpr], text: Option<&str>, pat: Option<&str>) {
    match text {
        None => missing_arg(f, 0, args),
        Some(t) if string_arg(t).is_none() => diag::bad_arg(f, 1, t),
        Some(_) => {}
    }
    if pat.is_none() {
        missing_arg(f, 1, args);
    }
}

/// [`string_arg`] for argument `pos` (0-based) of the value function `f`,
/// reporting a non-string to the diagnostics sink.
#[inline]
fn string_arg_of(f: Builtin, pos: usize, token: &str) -> Option<Option<String>> {
    let r = string_arg(token);
    if r.is_none() {
        diag::bad_arg(f, pos + 1, token);
    }
    r
}

/// RFC 4647 basic-filtering match of a language `tag` against a `range`.
fn lang_matches(tag: &str, range: &str) -> bool {
    if range == "*" {
        return !tag.is_empty();
    }
    let (tag, range) = (tag.to_ascii_lowercase(), range.to_ascii_lowercase());
    tag == range || tag.starts_with(&format!("{range}-"))
}

/// A precomputed ORDER BY sort key: unbound (`None`, also an expression that
/// errored) sorts before every bound value (§15.1); bound values in the
/// [`value::order_cmp`] order — blank nodes, IRIs, literals (numbers by value,
/// strings by code point, …). Each key is classified once at construction so a
/// comparison never re-parses.
///
/// A value of a `0x08` file in an order-exact dictionary group is not decoded
/// at all: [`SortKey::Slot`] carries its section and id, and two keys of one
/// section compare as the ids do. Across sections (a subject column holds
/// shared and subject-only ids) one of the two is decoded, once, and placed
/// among the other section's ids by a rank (one chunk read), so a key that
/// stays (the bounds of a top-k) is decoded once and every other row compares
/// against it as an id. The ids and the engine's order agree by construction
/// (`term_order`, SPEC.md section 5), so the sorted rows are the rows the
/// decode path sorts.
pub(super) enum SortKey {
    Unbound,
    Bound(value::OrderKey),
    Slot {
        section: u8,
        id: u64,
        /// The tagged value, for the decode a cross-section comparison needs.
        val: crate::row::Val,
        decoded: std::cell::OnceCell<Option<value::OrderKey>>,
        /// This key's rank in each dictionary section: how many terms of the
        /// section sort before it (see [`SortKey::rank_in`]).
        ranks: [std::cell::OnceCell<Option<u64>>; 4],
    },
    /// Group 3 (`G_TYPED`) literal decoded from an 8 KiB `VALUES_DATA` page
    /// without touching `DICT_DATA`.
    Typed {
        section: u8,
        local_id: u32,
        class: value::Class,
        val: crate::row::Val,
        decoded: std::cell::OnceCell<Option<value::OrderKey>>,
    },
}

impl SortKey {
    pub(super) fn of(v: Option<Arc<str>>) -> Self {
        match v {
            None => SortKey::Unbound,
            Some(s) => SortKey::Bound(value::OrderKey::new(s)),
        }
    }

    /// The key of a bound value: by id when the dictionary can say where it
    /// sorts, else via `P_VALUES` binary pages for Group 3 literals, else decoded.
    pub(super) fn of_val(ctx: &Ctx, val: &crate::row::Val) -> Self {
        if let Some((section, id)) = ctx.resolver.order_slot(val) {
            return SortKey::Slot {
                section,
                id,
                val: val.clone(),
                decoded: std::cell::OnceCell::new(),
                ranks: Default::default(),
            };
        }
        if let (Some(tv), crate::row::Val::Id(id)) = (ctx.rete.typed_values(), val) {
            if let Ok(nid) = u32::try_from(*id) {
                if let Some((crate::term_order::G_TYPED, si, local)) = tv.node_group(nid) {
                    if let Ok(Some(entry)) = tv.lookup_section_local(si as usize, local) {
                        if let Some(class) = entry.to_class(tv.datatypes()) {
                            return SortKey::Typed {
                                section: si,
                                local_id: local,
                                class,
                                val: val.clone(),
                                decoded: std::cell::OnceCell::new(),
                            };
                        }
                    }
                }
            }
        }
        SortKey::of(ctx.resolver.str_of(val))
    }

    /// The key as a decoded value; `None` for an unbound one.
    fn decoded(&self, ctx: &Ctx) -> Option<&value::OrderKey> {
        match self {
            SortKey::Unbound => None,
            SortKey::Bound(k) => Some(k),
            SortKey::Slot { val, decoded, .. } | SortKey::Typed { val, decoded, .. } => decoded
                .get_or_init(|| ctx.resolver.str_of(val).map(value::OrderKey::new))
                .as_ref(),
        }
    }

    /// Has this key been decoded already (a bound that stays, not a row passing)?
    fn is_decoded(&self) -> bool {
        match self {
            SortKey::Slot { decoded, .. } | SortKey::Typed { decoded, .. } => {
                decoded.get().is_some()
            }
            _ => true,
        }
    }

    /// How many terms of dictionary section `section` sort before this key,
    /// decoding it once and reading the one chunk it routes to; cached.
    fn rank_in(&self, section: u8, ctx: &Ctx) -> Option<u64> {
        let SortKey::Slot { ranks, .. } = self else {
            return None;
        };
        *ranks[section as usize & 3].get_or_init(|| {
            let k = self.decoded(ctx)?;
            ctx.resolver.rank_in(section, &k.token)
        })
    }

    pub(super) fn cmp(&self, other: &SortKey, ctx: &Ctx) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self, other) {
            (SortKey::Unbound, SortKey::Unbound) => Ordering::Equal,
            (SortKey::Unbound, _) => Ordering::Less,
            (_, SortKey::Unbound) => Ordering::Greater,
            (
                SortKey::Slot {
                    section: sa, id: a, ..
                },
                SortKey::Slot {
                    section: sb, id: b, ..
                },
            ) => {
                if sa == sb {
                    return a.cmp(b);
                }
                // Two sections. The pivot is the key that is decoded already
                // (the other is a row passing a bound), else `other`: its rank
                // among the first one's ids says on which side that id falls.
                if self.is_decoded() && !other.is_decoded() {
                    if let Some(r) = self.rank_in(*sb, ctx) {
                        return if *b <= r {
                            Ordering::Greater
                        } else {
                            Ordering::Less
                        };
                    }
                } else if let Some(r) = other.rank_in(*sa, ctx) {
                    return if *a <= r {
                        Ordering::Less
                    } else {
                        Ordering::Greater
                    };
                }
                Self::cmp_decoded(self, other, ctx)
            }
            (
                SortKey::Typed {
                    section: sa,
                    local_id: la,
                    class: ca,
                    ..
                },
                SortKey::Typed {
                    section: sb,
                    local_id: lb,
                    class: cb,
                    ..
                },
            ) => {
                let ord = cmp_typed_classes(ca, cb);
                if ord != Ordering::Equal {
                    return ord;
                }
                if sa == sb {
                    // Group 3 terms within one `0x08` dictionary section are
                    // sorted bytewise by token (`a.cmp(b)`), matching `order_cmp`'s
                    // tie-breaker without reading `DICT_DATA`.
                    return la.cmp(lb);
                }
                Self::cmp_decoded(self, other, ctx)
            }
            (
                SortKey::Typed { .. },
                SortKey::Slot {
                    section: sb,
                    id: lb,
                    ..
                },
            ) => {
                if *sb == 3 {
                    return Ordering::Greater; // predicates are IRIs (rank 1 < 3..=5)
                }
                if let (Some(tv), Ok(lb32)) = (ctx.rete.typed_values(), u32::try_from(*lb)) {
                    if let Some(grp) = tv.section_local_group(*sb as usize, lb32) {
                        return if grp == crate::term_order::G_TRIPLE {
                            Ordering::Less
                        } else {
                            Ordering::Greater
                        };
                    }
                }
                Self::cmp_decoded(self, other, ctx)
            }
            (SortKey::Slot { .. }, SortKey::Typed { .. }) => other.cmp(self, ctx).reverse(),
            (a, b) => Self::cmp_decoded(a, b, ctx),
        }
    }

    /// Compare two keys as decoded values (unbound first), the engine's order.
    fn cmp_decoded(a: &SortKey, b: &SortKey, ctx: &Ctx) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (a.decoded(ctx), b.decoded(ctx)) {
            (Some(x), Some(y)) => x.cmp(y),
            (None, None) => Ordering::Equal,
            (None, _) => Ordering::Less,
            (_, None) => Ordering::Greater,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dictionary::DictionaryBuilder;
    use crate::file::{write_file_v05 as write_file, Rete};
    use crate::index::GraphIndexBuilder;
    use crate::row::{Ctx, Slots, Val};

    const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
    const GEO: &str = "http://www.opengis.net/ont/geosparql#";

    fn lit(value: &str, datatype: &str) -> String {
        format!("\"{value}\"^^<{datatype}>")
    }

    fn fixture() -> Rete {
        let triples = [("<s>", "<p>", "\"value\"")];
        let mut builder = DictionaryBuilder::new();
        for (s, p, o) in triples {
            builder.observe(s, p, o);
        }
        let dict = builder.build();
        let mut index = GraphIndexBuilder::new();
        for (s, p, o) in triples {
            index.push(dict.encode(s, p, o).unwrap());
        }
        Rete::open(&write_file(&dict, &index.build(), false, &[], 0)).unwrap()
    }

    fn call(ctx: &Ctx, builtin: Builtin, args: &[&str]) -> Option<String> {
        let args = args
            .iter()
            .map(|v| FExpr::Const((*v).to_string()))
            .collect::<Vec<_>>();
        func_value(builtin, &args, ctx, &ctx.slots.empty_row()).map(|v| v.to_string())
    }

    /// Nested arithmetic evaluated on numbers writes the literal it wrote
    /// when the inner operation went through its own literal first.
    #[test]
    fn nested_arithmetic_on_numbers_writes_the_same_literal() {
        let rete = fixture();
        let mut slots = Slots::new();
        let (a, d) = (slots.add("a"), slots.add("d"));
        let ctx = Ctx::new(&rete, slots);
        let dec = |x: String| lit(&x, &format!("{XSD}decimal"));
        let c = |x: &str| Box::new(FExpr::Const(lit(x, &format!("{XSD}integer"))));
        let v = |n: &str| Box::new(FExpr::Var(n.into()));
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        for i in 0..20_000 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let mut row = ctx.slots.empty_row();
            let price = format!("{}.{:02}", seed % 100_000, (seed >> 20) % 100);
            let disc = format!("0.{:02}", (seed >> 30) % 100);
            row[a] = Some(Val::Str(Arc::from(dec(price))));
            row[d] = Some(Val::Str(Arc::from(dec(disc))));
            for (outer, inner) in [
                (ArithOp::Mul, ArithOp::Sub),
                (ArithOp::Div, ArithOp::Add),
                (ArithOp::Add, ArithOp::Mul),
                (ArithOp::Sub, ArithOp::Div),
            ] {
                // ?a outer (1 inner ?d), and the same with the inner
                // operation written out as a constant first.
                let nested = FExpr::Arith(inner, c("1"), v("d"));
                let whole = FExpr::Arith(outer, v("a"), Box::new(nested.clone()));
                let stepwise = nested.value(&ctx, &row).and_then(|t| {
                    FExpr::Arith(outer, v("a"), Box::new(FExpr::Const(t.to_string())))
                        .value(&ctx, &row)
                });
                assert_eq!(
                    whole.value(&ctx, &row),
                    stepwise,
                    "row {i}: {outer:?} {inner:?}"
                );
            }
        }
        // An error is still an error, on either path.
        let mut row = ctx.slots.empty_row();
        row[a] = Some(Val::Str(Arc::from("\"text\"")));
        let bad = FExpr::Arith(
            ArithOp::Mul,
            v("a"),
            Box::new(FExpr::Arith(ArithOp::Sub, c("1"), v("d"))),
        );
        assert_eq!(bad.value(&ctx, &row), None);
        row[a] = Some(Val::Str(Arc::from(lit("4", &format!("{XSD}integer")))));
        row[d] = Some(Val::Str(Arc::from(lit("1", &format!("{XSD}integer")))));
        let div0 = FExpr::Arith(
            ArithOp::Div,
            v("a"),
            Box::new(FExpr::Arith(ArithOp::Sub, c("1"), v("d"))),
        );
        assert_eq!(div0.value(&ctx, &row), None);
    }

    #[test]
    fn expression_values_boolean_errors_and_sort_keys() {
        let rete = fixture();
        let mut slots = Slots::new();
        let x = slots.add("x");
        slots.add("unset");
        let ctx = Ctx::new(&rete, slots);
        let mut row = ctx.slots.empty_row();
        row[x] = Some(Val::Str(Arc::from(lit("2", &format!("{XSD}integer")))));

        let var = FExpr::Var("x".into());
        assert!(var.value(&ctx, &row).unwrap().contains("2"));
        assert_eq!(FExpr::Var("missing".into()).value(&ctx, &row), None);
        for (op, expected) in [
            (ArithOp::Add, 5.0),
            (ArithOp::Sub, -1.0),
            (ArithOp::Mul, 6.0),
            (ArithOp::Div, 2.0 / 3.0),
        ] {
            let expr = FExpr::Arith(
                op,
                Box::new(var.clone()),
                Box::new(FExpr::Const(lit("3", &format!("{XSD}integer")))),
            );
            let actual = as_number(&expr.value(&ctx, &row).unwrap()).unwrap();
            assert!((actual - expected).abs() < 1e-12);
        }
        assert_eq!(
            FExpr::Arith(
                ArithOp::Div,
                Box::new(var.clone()),
                Box::new(FExpr::Const("0".into()))
            )
            .value(&ctx, &row),
            None
        );
        assert_eq!(
            FExpr::Coalesce(vec![
                FExpr::Var("missing".into()),
                FExpr::Const("ok".into())
            ])
            .value(&ctx, &row)
            .as_deref(),
            Some("ok")
        );

        let yes = FExpr::Const(lit("true", &format!("{XSD}boolean")));
        let no = FExpr::Const(lit("false", &format!("{XSD}boolean")));
        assert_eq!(
            FExpr::If(
                Box::new(yes.clone()),
                Box::new(FExpr::Const("then".into())),
                Box::new(FExpr::Const("else".into()))
            )
            .value(&ctx, &row)
            .as_deref(),
            Some("then")
        );
        assert_eq!(
            FExpr::If(
                Box::new(FExpr::Const("<iri-has-no-ebv>".into())),
                Box::new(FExpr::Const("then".into())),
                Box::new(FExpr::Const("else".into()))
            )
            .value(&ctx, &row),
            None
        );
        assert!(FExpr::Bound("x".into()).ebv3(&ctx, &row).unwrap());
        assert!(!FExpr::Bound("unset".into()).ebv3(&ctx, &row).unwrap());
        assert!(FExpr::Not(Box::new(no.clone())).ebv3(&ctx, &row).unwrap());
        assert!(FExpr::And(Box::new(yes.clone()), Box::new(yes.clone()))
            .ebv3(&ctx, &row)
            .unwrap());
        assert!(FExpr::Or(Box::new(no.clone()), Box::new(yes.clone()))
            .ebv3(&ctx, &row)
            .unwrap());
        assert!(FExpr::Compare(
            Op::Lt,
            Box::new(FExpr::Const("2".into())),
            Box::new(FExpr::Const("3".into()))
        )
        .ebv3(&ctx, &row)
        .unwrap());
        assert!(FExpr::In(
            Box::new(FExpr::Const("2".into())),
            vec![FExpr::Const("1".into()), FExpr::Const("2".into())]
        )
        .ebv3(&ctx, &row)
        .unwrap());
        assert!(FExpr::SameTerm(
            Box::new(FExpr::Const("\"x\"".into())),
            Box::new(FExpr::Const("\"x\"".into()))
        )
        .ebv3(&ctx, &row)
        .unwrap());
        assert!(FExpr::If(
            Box::new(no),
            Box::new(FExpr::Const("0".into())),
            Box::new(yes)
        )
        .ebv3(&ctx, &row)
        .unwrap());

        let unbound = SortKey::of(None);
        let one = SortKey::of(Some(Arc::from("1")));
        let two = SortKey::of(Some(Arc::from("2")));
        let text = SortKey::of(Some(Arc::from("z")));
        assert_eq!(unbound.cmp(&unbound, &ctx), std::cmp::Ordering::Equal);
        assert_eq!(unbound.cmp(&one, &ctx), std::cmp::Ordering::Less);
        assert_eq!(one.cmp(&unbound, &ctx), std::cmp::Ordering::Greater);
        assert_eq!(one.cmp(&two, &ctx), std::cmp::Ordering::Less);
        // Text sorts before numbers (ORDER BY between kinds, value::order_cmp).
        assert_eq!(text.cmp(&two, &ctx), std::cmp::Ordering::Less);
    }

    /// SPARQL 1.1 §17.2 / §17.3 / §17.4.1: an error is a value of its own that
    /// survives `!`, follows the three-valued `||` / `&&` tables, makes IF's
    /// condition an error, is skipped by COALESCE, and is resolved only by the
    /// FILTER verdict (`boolean`) — not collapsed to `false` at the function.
    #[test]
    fn errors_propagate_until_the_spec_resolves_them() {
        let rete = fixture();
        let mut slots = Slots::new();
        slots.add("unset");
        let ctx = Ctx::new(&rete, slots);
        let row = ctx.slots.empty_row();
        let c = |s: &str| Box::new(FExpr::Const(s.to_string()));
        let t = || c(&lit("true", &format!("{XSD}boolean")));
        let f = || c(&lit("false", &format!("{XSD}boolean")));
        // CONTAINS on an IRI: a type error.
        let e = || {
            Box::new(FExpr::Func(
                Builtin::Contains,
                vec![FExpr::Const("<iri>".into()), FExpr::Const("\"i\"".into())],
            ))
        };
        let ebv = |x: FExpr| x.ebv3(&ctx, &row);

        assert_eq!(ebv(*e()), None);
        // fn:not of an error is an error — `!CONTAINS(?iri, …)` is NOT true.
        assert_eq!(ebv(FExpr::Not(e())), None);
        assert_eq!(ebv(FExpr::Not(Box::new(FExpr::Not(e())))), None);

        // The §17.2 truth table, every row that involves an error.
        assert_eq!(ebv(FExpr::Or(t(), e())), Some(true));
        assert_eq!(ebv(FExpr::Or(e(), t())), Some(true));
        assert_eq!(ebv(FExpr::Or(f(), e())), None);
        assert_eq!(ebv(FExpr::Or(e(), f())), None);
        assert_eq!(ebv(FExpr::Or(e(), e())), None);
        assert_eq!(ebv(FExpr::And(t(), e())), None);
        assert_eq!(ebv(FExpr::And(e(), t())), None);
        assert_eq!(ebv(FExpr::And(f(), e())), Some(false));
        assert_eq!(ebv(FExpr::And(e(), f())), Some(false));
        assert_eq!(ebv(FExpr::And(e(), e())), None);
        assert_eq!(ebv(FExpr::Not(Box::new(FExpr::And(e(), f())))), Some(true));

        // IF: an error in the condition is an error; only one branch is taken.
        let pick = |cond: Box<FExpr>| FExpr::If(cond, c("\"y\""), c("\"n\"")).value(&ctx, &row);
        assert_eq!(pick(e()), None);
        assert_eq!(pick(Box::new(FExpr::Not(e()))), None);
        assert_eq!(pick(t()).as_deref(), Some("\"y\""));
        // …and a boolean builtin is a valid condition (it used to error).
        let contains = Box::new(FExpr::Func(
            Builtin::Contains,
            vec![FExpr::Const("\"abc\"".into()), FExpr::Const("\"b\"".into())],
        ));
        assert_eq!(pick(contains).as_deref(), Some("\"y\""));

        // COALESCE skips an error; BOUND never errors.
        let div0 = FExpr::Arith(ArithOp::Div, c("1"), c("0"));
        assert_eq!(
            FExpr::Coalesce(vec![div0.clone(), FExpr::Const("\"x\"".into())])
                .value(&ctx, &row)
                .as_deref(),
            Some("\"x\"")
        );
        assert_eq!(FExpr::Coalesce(vec![div0.clone()]).value(&ctx, &row), None);
        assert_eq!(
            ebv(FExpr::Not(Box::new(FExpr::Bound("unset".into())))),
            Some(true)
        );

        // A type test of an unbound variable is an error like any function's.
        let unset = || FExpr::Var("unset".into());
        assert_eq!(
            ebv(FExpr::Not(Box::new(FExpr::Func(
                Builtin::IsIri,
                vec![unset()]
            )))),
            None
        );
        assert_eq!(
            ebv(FExpr::Not(Box::new(FExpr::SameTerm(
                Box::new(unset()),
                c("\"a\"")
            )))),
            None
        );

        // IN / NOT IN (§17.4.1.9-10): 2 IN (1/0, 2) is true, 2 IN (3, 1/0) an
        // error, 2 IN () false; NOT IN is !(IN).
        let two = || c("2");
        let isin = |list: Vec<FExpr>| FExpr::In(two(), list);
        assert_eq!(ebv(isin(vec![div0.clone(), *two()])), Some(true));
        assert_eq!(ebv(isin(vec![*two(), div0.clone()])), Some(true));
        assert_eq!(ebv(isin(vec![*c("3"), div0.clone()])), None);
        assert_eq!(ebv(isin(vec![])), Some(false));
        assert_eq!(
            ebv(FExpr::Not(Box::new(isin(vec![*c("3"), div0.clone()])))),
            None
        );
        assert_eq!(
            ebv(FExpr::Not(Box::new(isin(vec![div0.clone(), *two()])))),
            Some(false)
        );
        assert_eq!(ebv(FExpr::In(Box::new(unset()), vec![])), None);

        // In value position an error is an error (unbound), not "false".
        assert_eq!(FExpr::Not(e()).value(&ctx, &row), None);
        assert_eq!(
            FExpr::Or(e(), t()).value(&ctx, &row).as_deref(),
            Some(&*bool_literal(true))
        );

        // EBV (§17.2.2): an ill-typed boolean / numeric literal is false, a
        // derived numeric type counts, a language-tagged literal has no EBV.
        assert_eq!(term_ebv(&lit("abc", &format!("{XSD}integer"))), Some(false));
        assert_eq!(
            term_ebv(&lit("maybe", &format!("{XSD}boolean"))),
            Some(false)
        );
        assert_eq!(term_ebv(&lit("5", &format!("{XSD}int"))), Some(true));
        assert_eq!(term_ebv("\"x\"@en"), None);
        // A value function used as a condition takes the EBV of its value.
        assert_eq!(
            ebv(FExpr::Func(
                Builtin::StrLen,
                vec![FExpr::Const("\"\"".into())]
            )),
            Some(false)
        );
    }

    /// Boolean built-ins have a value outside FILTER (§17.4.2 / §17.4.3 return
    /// xsd:boolean), and isNumeric needs a numeric datatype with a valid
    /// lexical form (§17.4.2.4).
    #[test]
    fn boolean_builtins_have_values_and_is_numeric_is_strict() {
        let rete = fixture();
        let mut slots = Slots::new();
        slots.add("unset");
        let ctx = Ctx::new(&rete, slots);
        let row = ctx.slots.empty_row();
        let f = |b: Builtin, args: &[&str]| {
            FExpr::Func(
                b,
                args.iter().map(|a| FExpr::Const(a.to_string())).collect(),
            )
        };
        let t = bool_literal(true);
        let fl = bool_literal(false);

        // In value position: a typed boolean, or unbound on an error.
        assert_eq!(
            f(Builtin::IsIri, &["<x>"]).value(&ctx, &row).as_deref(),
            Some(&*t)
        );
        assert_eq!(
            f(Builtin::IsLiteral, &["<x>"]).value(&ctx, &row).as_deref(),
            Some(&*fl)
        );
        assert_eq!(
            f(Builtin::Contains, &["\"abc\"", "\"b\""])
                .value(&ctx, &row)
                .as_deref(),
            Some(&*t)
        );
        assert_eq!(
            f(Builtin::Contains, &["<x>", "\"b\""]).value(&ctx, &row),
            None
        );
        assert_eq!(
            FExpr::Func(Builtin::IsBlank, vec![FExpr::Var("unset".into())]).value(&ctx, &row),
            None
        );
        // So COALESCE sees a value, and skips only the error.
        assert_eq!(
            FExpr::Coalesce(vec![
                f(Builtin::StrStarts, &["\"abc\"", "\"z\""]),
                FExpr::Const(t.clone())
            ])
            .value(&ctx, &row)
            .as_deref(),
            Some(&*fl)
        );
        assert_eq!(
            FExpr::Coalesce(vec![
                f(Builtin::Regex, &["<x>", "\"z\""]),
                FExpr::Const(t.clone())
            ])
            .value(&ctx, &row)
            .as_deref(),
            Some(&*t)
        );

        // isNumeric: datatype AND lexical form.
        let num = |lex: &str, dt: &str| {
            func_bool(
                Builtin::IsNumeric,
                &[FExpr::Const(lit(lex, &format!("{XSD}{dt}")))],
                &ctx,
                &row,
            )
        };
        assert_eq!(num("12", "integer"), Some(true));
        assert_eq!(num("-1.5", "decimal"), Some(true));
        assert_eq!(num("1e3", "double"), Some(true));
        assert_eq!(num("INF", "float"), Some(true));
        assert_eq!(num("7", "int"), Some(true));
        assert_eq!(num("10", "string"), Some(false));
        assert_eq!(num("abc", "integer"), Some(false));
        assert_eq!(num("1.5", "integer"), Some(false));
        assert_eq!(
            func_bool(
                Builtin::IsNumeric,
                &[FExpr::Const("\"10\"".into())],
                &ctx,
                &row
            ),
            Some(false)
        );
        assert_eq!(
            func_bool(
                Builtin::IsNumeric,
                &[FExpr::Const("<x>".into())],
                &ctx,
                &row
            ),
            Some(false)
        );
    }

    #[test]
    fn value_builtins_cover_strings_dates_hashes_casts_and_rdf_star() {
        let rete = fixture();
        let ctx = Ctx::new(&rete, Slots::new());
        let string = lit("Straße", &format!("{XSD}string"));
        let lang = "\"Hello World\"@en";
        let int = lit("-3", &format!("{XSD}integer"));
        let decimal = lit("2.4", &format!("{XSD}decimal"));

        for (builtin, args) in [
            (Builtin::Str, vec!["<http://ex/a>"]),
            (Builtin::StrLen, vec![string.as_str()]),
            (Builtin::UCase, vec![lang]),
            (Builtin::LCase, vec![lang]),
            (Builtin::Abs, vec![int.as_str()]),
            (Builtin::Ceil, vec![decimal.as_str()]),
            (Builtin::Floor, vec![decimal.as_str()]),
            (Builtin::Round, vec![decimal.as_str()]),
            (Builtin::Concat, vec!["\"a\"@en", "\"b\"@en"]),
            (Builtin::SubStr, vec![lang, "2", "3"]),
            (Builtin::StrBefore, vec![lang, "\" World\""]),
            (Builtin::StrAfter, vec![lang, "\"Hello \""]),
            (Builtin::StrDt, vec!["\"7\"", "<http://ex/type>"]),
            (Builtin::StrLang, vec!["\"hello\"", "\"de\""]),
            (Builtin::Iri, vec!["\"http://ex/a\""]),
            (Builtin::EncodeForUri, vec!["\"a b/ä\""]),
            (
                Builtin::Replace,
                vec!["\"Abba\"", "\"b+\"", "\"X\"", "\"i\""],
            ),
            (Builtin::Md5, vec!["\"abc\""]),
            (Builtin::Sha1, vec!["\"abc\""]),
            (Builtin::Sha256, vec!["\"abc\""]),
            (Builtin::Sha384, vec!["\"abc\""]),
            (Builtin::Sha512, vec!["\"abc\""]),
        ] {
            assert!(call(&ctx, builtin, &args).is_some(), "{builtin:?}");
        }
        assert!(call(&ctx, Builtin::StrBefore, &[lang, "\"missing\""])
            .unwrap()
            .starts_with("\"\""));
        assert!(call(&ctx, Builtin::StrAfter, &[lang, "\"\""])
            .unwrap()
            .contains("Hello World"));
        assert_eq!(call(&ctx, Builtin::StrLen, &["<iri>"]), None);
        assert_eq!(call(&ctx, Builtin::Concat, &["\"ok\"", "<iri>"]), None);
        assert_eq!(
            call(&ctx, Builtin::Replace, &["\"x\"", "\"[\"", "\"y\""]),
            None
        );

        let dt = lit("-2024-07-14T12:34:56.5-08:30", &format!("{XSD}dateTime"));
        for builtin in [
            Builtin::Year,
            Builtin::Month,
            Builtin::Day,
            Builtin::Hours,
            Builtin::Minutes,
            Builtin::Seconds,
            Builtin::Timezone,
            Builtin::Tz,
        ] {
            assert!(call(&ctx, builtin, &[&dt]).is_some(), "{builtin:?}");
        }
        assert!(call(
            &ctx,
            Builtin::Timezone,
            &[&lit("2024-01-01T00:00:00Z", &format!("{XSD}dateTime"))]
        )
        .is_some());
        assert_eq!(
            call(
                &ctx,
                Builtin::Timezone,
                &[&lit("2024-01-01T00:00:00", &format!("{XSD}dateTime"))]
            ),
            None
        );

        let string_true = lit("true", &format!("{XSD}string"));
        let bool_true = lit("true", &format!("{XSD}boolean"));
        for builtin in [
            Builtin::CastInteger,
            Builtin::CastDecimal,
            Builtin::CastFloat,
            Builtin::CastDouble,
            Builtin::CastBoolean,
            Builtin::CastString,
        ] {
            let source = if builtin == Builtin::CastBoolean {
                &string_true
            } else {
                &bool_true
            };
            assert!(call(&ctx, builtin, &[source]).is_some(), "{builtin:?}");
        }
        assert_eq!(
            call(
                &ctx,
                Builtin::CastInteger,
                &[&lit("1.2", &format!("{XSD}string"))]
            ),
            None
        );
        assert!(call(&ctx, Builtin::Rand, &[]).is_some());
        assert!(call(&ctx, Builtin::Uuid, &[])
            .unwrap()
            .starts_with("<urn:uuid:"));
        assert!(call(&ctx, Builtin::StrUuid, &[]).is_some());
        assert!(call(&ctx, Builtin::BNode, &["\"stable\""])
            .unwrap()
            .starts_with("_:b"));
        assert!(call(&ctx, Builtin::BNode, &[]).unwrap().starts_with("_:b"));
        assert_eq!(
            call(&ctx, Builtin::Datatype, &[lang]).unwrap(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#langString>"
        );
        assert_eq!(call(&ctx, Builtin::Lang, &[lang]).unwrap(), "\"en\"");
        assert_eq!(call(&ctx, Builtin::Datatype, &["<iri>"]), None);

        let triple = "<<<s> <p> \"o\">>";
        assert_eq!(
            call(&ctx, Builtin::Subject, &[triple]).as_deref(),
            Some("<s>")
        );
        assert_eq!(
            call(&ctx, Builtin::Predicate, &[triple]).as_deref(),
            Some("<p>")
        );
        assert_eq!(
            call(&ctx, Builtin::Object, &[triple]).as_deref(),
            Some("\"o\"")
        );
        assert_eq!(call(&ctx, Builtin::Subject, &["<s>"]), None);
        assert_eq!(
            call(&ctx, Builtin::TripleTerm, &["<s>", "<p>", "\"o\""]).as_deref(),
            Some(triple)
        );
    }

    #[test]
    fn boolean_and_geo_builtins_cover_success_and_type_errors() {
        let rete = fixture();
        let ctx = Ctx::new(&rete, Slots::new());
        let row = ctx.slots.empty_row();
        // `eval` is the three-valued result (`None` = a SPARQL error);
        // `boolean` is the FILTER verdict (true only on `Some(true)`).
        let eval = |builtin, args: &[&str]| {
            func_bool(
                builtin,
                &args
                    .iter()
                    .map(|v| FExpr::Const((*v).to_string()))
                    .collect::<Vec<_>>(),
                &ctx,
                &row,
            )
        };
        let boolean = |builtin, args: &[&str]| eval(builtin, args) == Some(true);
        assert!(boolean(Builtin::IsIri, &["<iri>"]));
        assert!(boolean(Builtin::IsBlank, &["_:b"]));
        assert!(boolean(Builtin::IsLiteral, &["\"x\""]));
        assert!(boolean(
            Builtin::IsNumeric,
            &[&lit("42", &format!("{XSD}integer"))]
        ));
        assert!(boolean(Builtin::IsTriple, &["<<<s> <p> <o>>>"]));
        assert!(boolean(Builtin::Contains, &["\"abc\"", "\"b\""]));
        assert!(boolean(Builtin::StrStarts, &["\"abc\"", "\"a\""]));
        assert!(boolean(Builtin::StrEnds, &["\"abc\"", "\"c\""]));
        assert_eq!(eval(Builtin::Contains, &["<iri>", "\"i\""]), None);
        assert!(boolean(Builtin::Regex, &["\"Abc\"", "\"^a\"", "\"i\""]));
        assert_eq!(eval(Builtin::Regex, &["<iri>", "\"i\""]), None);
        assert!(boolean(Builtin::LangMatches, &["\"en-GB\"", "\"EN\""]));
        assert!(boolean(Builtin::LangMatches, &["\"de\"", "\"*\""]));
        assert_eq!(eval(Builtin::LangMatches, &["\"\"", "\"*\""]), Some(false));

        let wkt = |s: &str| lit(s, &format!("{GEO}wktLiteral"));
        let point = wkt("POINT(1 1)");
        let same = wkt("POINT(1 1)");
        let far = wkt("POINT(5 5)");
        assert!(boolean(Builtin::GeoSfEquals, &[&point, &same]));
        assert!(boolean(Builtin::GeoSfDisjoint, &[&point, &far]));
        assert_eq!(eval(Builtin::GeoSfWithin, &["<iri>", &point]), None);
        assert!(call(&ctx, Builtin::GeoSfEquals, &[&point, &same]).is_some());
        assert!(call(
            &ctx,
            Builtin::GeoDistance,
            &[
                &point,
                &far,
                "<http://www.opengis.net/def/uom/OGC/1.0/metre>"
            ]
        )
        .is_some());
        assert!(call(&ctx, Builtin::GeoEnvelope, &[&point]).is_some());
        assert_eq!(call(&ctx, Builtin::GeoEnvelope, &["<iri>"]), None);
        assert_eq!(
            call(&ctx, Builtin::GeoDistance, &[&point, &far, "<bad-unit>"]),
            None
        );

        // geo3 (3D extension): AABB topology + distance over POINT Z / BOX3D.
        let wkt3 = |s: &str| lit(s, "https://w3id.org/rete/geo3#wktLiteral3D");
        let box3d = |s: &str| lit(s, "https://w3id.org/rete/geo3#box3dLiteral");
        let big = box3d("BOX3D(0 0 0, 10 10 10)");
        let inner = box3d("BOX3D(2 2 2, 4 4 4)");
        let p000 = wkt3("POINT Z(0 0 0)");
        let p_far = wkt3("POINT Z(3 4 12)"); // distance 13 from origin
        assert!(boolean(Builtin::Geo3Contains, &[&big, &inner]));
        assert_eq!(eval(Builtin::Geo3Contains, &[&inner, &big]), Some(false));
        assert!(boolean(Builtin::Geo3Within, &[&inner, &big]));
        // adjacency: two boxes 3 apart on Z — not touching, adjacent within gap 3
        let a = box3d("BOX3D(0 0 0, 1 1 1)");
        let b = box3d("BOX3D(0 0 3, 1 1 4)");
        assert_eq!(eval(Builtin::Geo3Adjacent, &[&a, &b]), Some(false));
        assert!(boolean(Builtin::Geo3Adjacent, &[&a, &b, "3"]));
        assert_eq!(eval(Builtin::Geo3Adjacent, &["<iri>", &b]), None);
        // distance3D → xsd:double "13"
        let d = call(&ctx, Builtin::Geo3Distance, &[&p000, &p_far]).unwrap();
        assert!(d.contains("13"), "distance3D result: {d}");
        assert_eq!(call(&ctx, Builtin::Geo3Distance, &[&p000, "<iri>"]), None);
    }

    #[test]
    fn lexical_numeric_cast_datetime_and_comparison_helpers_reject_bad_inputs() {
        assert_eq!(arith_number("\"2\""), None);
        assert_eq!(arith_number("2"), Some(Number::Int(2)));
        assert!(is_numeric_dt(Some(&format!("{XSD}double"))));
        assert!(!is_numeric_dt(Some(&format!("{XSD}string"))));
        assert!(is_int_lexical("-12"));
        assert!(!is_int_lexical("+"));
        assert!(is_decimal_lexical(".5"));
        assert!(!is_decimal_lexical("1.2.3"));
        assert_eq!(parse_xsd_double("INF"), Some(f64::INFINITY));
        assert_eq!(parse_xsd_double("-INF"), Some(f64::NEG_INFINITY));
        assert!(parse_xsd_double("NaN").unwrap().is_nan());
        assert_eq!(parse_xsd_double("inf"), None);
        assert_eq!(parse_xsd_double("nope"), None);
        assert_eq!(fmt_plain(2.0), "2");
        assert_eq!(fmt_plain(2.5), "2.5");
        assert_eq!(bool_literal(true), lit("true", &format!("{XSD}boolean")));
        assert_eq!(encode_for_uri("a b/ä"), "a%20b%2F%C3%A4");
        assert_eq!(hash_hex(Builtin::Md5, "abc").len(), 32);
        assert_eq!(parse_datetime("invalid"), None);
        assert_eq!(tz_to_duration(""), None);
        assert_eq!(tz_to_duration("+00:00").as_deref(), Some("PT0S"));
        assert_eq!(tz_to_duration("+01:30").as_deref(), Some("PT1H30M"));
        assert_eq!(term_ebv(&lit("true", &format!("{XSD}boolean"))), Some(true));
        assert_eq!(term_ebv(&lit("0", &format!("{XSD}integer"))), Some(false));
        assert_eq!(term_ebv("<iri>"), None);
        let cmp = |op: Op, a: &str, b: &str| compare_terms(diag::Site::compare(op), op, a, b);
        let int = |x: &str| lit(x, &format!("{XSD}integer"));
        // The bare numbers the lowering itself produces (unary minus's `0`).
        assert_eq!(cmp(Op::Eq, "2", "2.0"), Some(true));
        assert_eq!(cmp(Op::Ne, "\"a\"", "\"b\""), Some(true));
        assert_eq!(cmp(Op::Le, "\"a\"", "\"b\""), Some(true));
        assert_eq!(cmp(Op::Gt, &int("3"), &int("2")), Some(true));
        assert_eq!(cmp(Op::Ge, &int("3"), &int("3")), Some(true));
        assert_eq!(
            cmp(Op::Eq, &int("2"), &lit("2.0", &format!("{XSD}decimal"))),
            Some(true)
        );
        // A string is not a number: unequal under `=`, a type error under `<`.
        assert_eq!(cmp(Op::Eq, "\"2\"", &int("2")), Some(false));
        assert_eq!(cmp(Op::Lt, "\"2\"", &int("3")), None);
        assert_eq!(cmp(Op::Eq, "\"01\"", "\"1\""), Some(false));
        assert!(lang_matches("en-US", "en"));
        assert!(!lang_matches("english", "en"));
    }

    /// The string built-ins operate on the WHOLE unescaped lexical value. The
    /// boolean predicates used to scan a literal token only up to its first `"`
    /// — escaped or not — so `CONTAINS("He said \"hi\" loudly", "loudly")` was
    /// false and the text after an embedded quote was invisible to CONTAINS /
    /// STRSTARTS / STRENDS / REGEX / LANGMATCHES. STRLEN and the other
    /// value-returning functions already read the full value; they are pinned
    /// here so the two paths cannot drift apart again.
    #[test]
    fn string_builtins_read_past_embedded_quotes_and_escapes() {
        let rete = fixture();
        let ctx = Ctx::new(&rete, Slots::new());
        let row = ctx.slots.empty_row();
        // `eval` is the three-valued result (`None` = a SPARQL error);
        // `boolean` is the FILTER verdict (true only on `Some(true)`).
        let eval = |builtin, args: &[&str]| {
            func_bool(
                builtin,
                &args
                    .iter()
                    .map(|v| FExpr::Const((*v).to_string()))
                    .collect::<Vec<_>>(),
                &ctx,
                &row,
            )
        };
        let boolean = |builtin, args: &[&str]| eval(builtin, args) == Some(true);
        // N-Triples token for the value `Theory of "Quantum" Gases` (25 chars).
        let quoted = r#""Theory of \"Quantum\" Gases""#;
        // Text before, inside, and after the embedded quotes.
        for needle in [
            "\"Theory\"",
            "\"Quantum\"",
            "\"Gases\"",
            "\"\\\"Quantum\\\" G\"",
        ] {
            assert!(boolean(Builtin::Contains, &[quoted, needle]), "{needle}");
        }
        assert!(boolean(
            Builtin::StrStarts,
            &[quoted, "\"Theory of \\\"Q\""]
        ));
        assert!(boolean(Builtin::StrEnds, &[quoted, "\"\\\" Gases\""]));
        assert!(boolean(Builtin::Regex, &[quoted, "\"gases$\"", "\"i\""]));
        assert!(boolean(
            Builtin::Regex,
            &[quoted, "\"^Theory of .Quantum. Gases$\""]
        ));
        // The needle `Quantum"` (an escaped quote of its own) is in the value…
        assert!(boolean(Builtin::Contains, &[quoted, "\"Quantum\\\"\""]));
        // …while the backslash of the escape is not: `Theory of \` was exactly
        // the truncated value the old scan produced.
        assert_eq!(
            eval(Builtin::Contains, &[quoted, "\"Theory of \\\\\""]),
            Some(false)
        );
        assert_eq!(
            call(&ctx, Builtin::StrBefore, &[quoted, "\"Gases\""]).as_deref(),
            Some(r#""Theory of \"Quantum\" ""#)
        );
        assert_eq!(
            call(&ctx, Builtin::StrAfter, &[quoted, "\"Quantum\""]).as_deref(),
            Some(r#""\" Gases""#)
        );
        assert_eq!(
            call(
                &ctx,
                Builtin::Replace,
                &[quoted, "\"Gases\"", "\"Liquids\""]
            )
            .as_deref(),
            Some(r#""Theory of \"Quantum\" Liquids""#)
        );
        assert_eq!(
            call(&ctx, Builtin::UCase, &[quoted]).as_deref(),
            Some(r#""THEORY OF \"QUANTUM\" GASES""#)
        );
        assert_eq!(
            call(&ctx, Builtin::SubStr, &[quoted, "12", "7"]).as_deref(),
            Some("\"Quantum\"")
        );
        assert_eq!(
            call(&ctx, Builtin::Concat, &[quoted, "\"!\""]).as_deref(),
            Some(r#""Theory of \"Quantum\" Gases!""#)
        );
        assert_eq!(
            call(&ctx, Builtin::StrLen, &[quoted]).as_deref(),
            Some(&*lit("25", &format!("{XSD}integer"))),
            "STRLEN counted the full value before the fix and must keep doing so"
        );

        // Backslash and newline escapes resolve to the characters they denote.
        let escaped = r#""a\\b\nc""#; // the value `a\b<newline>c`
        assert!(boolean(Builtin::Contains, &[escaped, "\"\\\\b\""]));
        assert!(boolean(Builtin::StrEnds, &[escaped, "\"\\nc\""]));
        assert!(boolean(Builtin::Regex, &[escaped, "\"^a.b.c$\"", "\"s\""]));
        assert!(boolean(Builtin::Regex, &[escaped, "\"^c$\"", "\"m\""]));
        assert_eq!(
            call(&ctx, Builtin::StrLen, &[escaped]).as_deref(),
            Some(&*lit("5", &format!("{XSD}integer")))
        );
        assert_eq!(
            call(&ctx, Builtin::EncodeForUri, &[escaped]).as_deref(),
            Some("\"a%5Cb%0Ac\"")
        );

        // A language tag or datatype suffix is never part of the value, and an
        // embedded quote does not make the suffix look like the value's end.
        let tagged = r#""He said \"Quantum\" loudly"@en"#;
        assert!(boolean(Builtin::Contains, &[tagged, "\"loudly\""]));
        assert_eq!(eval(Builtin::Contains, &[tagged, "\"@en\""]), Some(false));
        assert!(boolean(Builtin::StrEnds, &[tagged, "\"loudly\"@en"]));
        assert!(boolean(Builtin::LangMatches, &["\"en-GB\"", "\"en\""]));
        assert_eq!(
            call(&ctx, Builtin::StrAfter, &[tagged, "\"said \""]).as_deref(),
            Some(r#""\"Quantum\" loudly"@en"#),
            "the tag survives on the result, not inside the value"
        );
        assert_eq!(
            call(&ctx, Builtin::StrLen, &[tagged]).as_deref(),
            Some(&*lit("24", &format!("{XSD}integer")))
        );
        let typed = format!(r#""He said \"Quantum\" loudly"^^<{XSD}string>"#);
        assert!(boolean(Builtin::Contains, &[&typed, "\"loudly\""]));
        assert_eq!(eval(Builtin::Contains, &[&typed, "\"^^\""]), Some(false));
        assert!(boolean(Builtin::Regex, &[&typed, "\"loudly$\""]));
        assert_eq!(
            call(&ctx, Builtin::StrBefore, &[&typed, "\" loudly\""]).as_deref(),
            Some(r#""He said \"Quantum\"""#)
        );
        // A non-string datatype is still a type error for the string predicates.
        let int = lit("42", &format!("{XSD}integer"));
        assert_eq!(eval(Builtin::Contains, &[&int, "\"4\""]), None);
    }

    /// SPARQL 1.1 §17.4.3 argument compatibility for the binary string functions.
    /// The pattern (arg2) is compatible iff it is simple/`xsd:string`, or it
    /// shares arg1's language tag; an incompatible pattern is a type error
    /// (row eliminated in FILTER, unbound in value position). Only the pattern's
    /// tag against the text's matters — a tagged text with a simple pattern stays
    /// valid, a simple text with a tagged pattern does not.
    #[test]
    fn binary_string_functions_enforce_argument_compatibility() {
        let rete = fixture();
        let ctx = Ctx::new(&rete, Slots::new());
        let row = ctx.slots.empty_row();
        // `eval` is the three-valued result (`None` = a SPARQL error);
        // `boolean` is the FILTER verdict (true only on `Some(true)`).
        let eval = |builtin, args: &[&str]| {
            func_bool(
                builtin,
                &args
                    .iter()
                    .map(|v| FExpr::Const((*v).to_string()))
                    .collect::<Vec<_>>(),
                &ctx,
                &row,
            )
        };
        let boolean = |builtin, args: &[&str]| eval(builtin, args) == Some(true);

        let en = r#""hello world"@en"#; // text, language-tagged
        let xstr = format!(r#""hello world"^^<{XSD}string>"#); // text, xsd:string

        // --- CONTAINS across every compatibility branch ---------------------
        // simple text / simple pattern → compatible, matches.
        assert!(boolean(
            Builtin::Contains,
            &["\"hello world\"", "\"world\""]
        ));
        // tagged text / simple pattern → compatible (the CAUTION case), matches.
        assert!(boolean(Builtin::Contains, &[en, "\"world\""]));
        // simple text / tagged pattern → INCOMPATIBLE (asymmetry) → type error.
        assert_eq!(
            None,
            eval(Builtin::Contains, &["\"hello world\"", "\"world\"@en"])
        );
        // same language tag → compatible, matches.
        assert!(boolean(Builtin::Contains, &[en, "\"world\"@en"]));
        // different language tags (en vs fr) → INCOMPATIBLE → type error.
        assert_eq!(eval(Builtin::Contains, &[en, "\"world\"@fr"]), None);
        // xsd:string text / xsd:string pattern → compatible, matches.
        assert!(boolean(
            Builtin::Contains,
            &[&xstr, &lit("world", &format!("{XSD}string"))]
        ));
        // tagged text / xsd:string pattern → compatible (pattern untagged), matches.
        assert!(boolean(
            Builtin::Contains,
            &[en, &lit("world", &format!("{XSD}string"))]
        ));
        // xsd:string text / tagged pattern → INCOMPATIBLE (text untagged) → type error.
        assert_eq!(eval(Builtin::Contains, &[&xstr, "\"world\"@en"]), None);

        // --- STRSTARTS / STRENDS share the same helper ----------------------
        assert!(boolean(Builtin::StrStarts, &[en, "\"hello\""])); // simple pattern ok
        assert!(boolean(Builtin::StrStarts, &[en, "\"hello\"@en"])); // same tag ok
        assert_eq!(eval(Builtin::StrStarts, &[en, "\"hello\"@fr"]), None); // diff tag → error
        assert!(boolean(Builtin::StrEnds, &[en, "\"world\"@en"])); // same tag ok
        assert_eq!(eval(Builtin::StrEnds, &[en, "\"world\"@de"]), None); // diff tag → error
        assert_eq!(
            None,
            eval(Builtin::StrEnds, &["\"hello world\"", "\"world\"@en"])
        ); // simple/tagged → error

        // --- STRBEFORE / STRAFTER: incompatible → unbound (None); compatible →
        //     a result that carries arg1's language tag ----------------------
        // Incompatible pattern → type error (None) in value position.
        assert_eq!(call(&ctx, Builtin::StrBefore, &[en, "\"world\"@fr"]), None);
        assert_eq!(call(&ctx, Builtin::StrAfter, &[en, "\"hello \"@de"]), None);
        assert_eq!(
            call(
                &ctx,
                Builtin::StrBefore,
                &["\"hello world\"", "\"world\"@en"]
            ),
            None
        );
        // Simple pattern against tagged text → compatible; result keeps @en.
        assert_eq!(
            call(&ctx, Builtin::StrBefore, &[en, "\"world\""]).as_deref(),
            Some(r#""hello "@en"#)
        );
        // Same-tag pattern → compatible; result keeps @en.
        assert_eq!(
            call(&ctx, Builtin::StrAfter, &[en, "\"hello \"@en"]).as_deref(),
            Some(r#""world"@en"#)
        );
    }
}
