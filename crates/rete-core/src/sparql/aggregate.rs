//! GROUP BY / aggregate evaluation (SPEC.md §8). Grouping runs directly on
//! integer slot rows: group keys are `Val`s (so key hashing never resolves a
//! term), and an aggregate resolves only the values it actually needs — the
//! dictionary decode and numeric parse are memoized by the per-query resolver,
//! so a repeated literal is decoded once, not once per row.
//!
//! **Streaming.** Rows are folded through per-group [`Accum`]s one at a time, so
//! resident memory is O(number of groups × aggregates), NOT O(number of rows).
//! A `COUNT(*)` with no `GROUP BY` is a single counter — O(1) — regardless of how
//! many solutions the pattern yields. Only inherently-retaining aggregates
//! (`COUNT(DISTINCT)`, `GROUP_CONCAT`) hold per-group state, and only proportional
//! to their distinct/concatenated values.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use crate::row::{Ctx, Row, Val};

use super::distinct::DistinctSet;
use super::num::{self, Number};
use super::value::OrderKey;
use super::{lexical, Agg, ExistsCache, GroupSpec};
use crate::index::GraphIndex;

/// A single aggregate's running state — updated per row, finalized once per group.
/// Slot is resolved once at construction; `None` = the variable isn't in scope.
///
/// **Rows without a value.** A row whose column is unbound (out of an
/// OPTIONAL, or a `pre` expression that errored) is left out by every
/// aggregate: it is not counted, not summed, not concatenated, and is neither
/// the minimum nor the maximum. `SUM` and `GROUP_CONCAT` of a group with no
/// value at all are `0` and `""`, as for an empty group; `AVG` is `0`; `MIN`,
/// `MAX` and `SAMPLE` are unbound.
///
/// This departs from the letter of SPARQL 1.1 §18.5.1, where
/// `ListEval((unbound), μ) = (error)` and one error element makes `SUM`,
/// `AVG`, `GROUP_CONCAT` and `MIN` an error. rete followed that from 0.3.3 to
/// 0.7.9: `SELECT ?t (COUNT(?d) AS ?n) (MIN(?kd) AS ?best)` with `?kd` out of
/// an OPTIONAL then reported 833 designs and no best value, silently. SQL
/// leaves such rows out, and it is what a query like that means.
///
/// **Values of the wrong kind** are still errors, and an error makes the
/// aggregate unbound for that group: a bound value that is not a number in
/// `SUM` / `AVG` (§18.5.1.3-4, W3C `agg-err-01`), one that is not a string
/// literal in `GROUP_CONCAT` (§18.5.1.7).
enum Accum {
    /// COUNT(*) — every row counts (distinct-* is treated as plain count, as before).
    CountStar(u64),
    Count {
        slot: Option<usize>,
        distinct: bool,
        n: u64,
        /// `COUNT(DISTINCT …)`: bounded in memory, spills sorted runs past the
        /// file's [`spill_threshold`](crate::Rete::spill_threshold).
        seen: DistinctSet,
    },
    Sum {
        slot: Option<usize>,
        sum: Number,
        err: bool,
    },
    Avg {
        slot: Option<usize>,
        sum: Number,
        /// Elements that are not errors — `Count(M)`.
        count: u64,
        /// `Sum(M)` is an error: an error element, or a non-numeric value.
        err: bool,
    },
    Sample {
        slot: Option<usize>,
        done: bool,
        val: Option<Arc<str>>,
    },
    GroupConcat {
        slot: Option<usize>,
        sep: String,
        distinct: bool,
        parts: Vec<String>,
        seen: HashSet<String>,
        err: bool,
    },
    MinMax {
        slot: Option<usize>,
        want_min: bool,
        best: Option<MinMaxCand>,
        err: bool,
    },
}

struct MinMaxCand {
    val: Val,
    typed: Option<(u8, u32, super::value::Class)>,
    decoded: Option<OrderKey>,
}

impl MinMaxCand {
    fn of_val(ctx: &Ctx, val: &Val) -> Option<Self> {
        if let (Some(tv), Val::Id(id)) = (ctx.rete.typed_values(), val) {
            if let Ok(nid) = u32::try_from(*id) {
                if let Some((crate::term_order::G_TYPED, si, local)) = tv.node_group(nid) {
                    if let Ok(Some(entry)) = tv.lookup_section_local(si as usize, local) {
                        if let Some(class) = entry.to_class(tv.datatypes()) {
                            return Some(MinMaxCand {
                                val: val.clone(),
                                typed: Some((si, local, class)),
                                decoded: None,
                            });
                        }
                    }
                }
            }
        }
        let s = ctx.resolver.str_of(val)?;
        Some(MinMaxCand {
            val: val.clone(),
            typed: None,
            decoded: Some(OrderKey::new(s)),
        })
    }

    fn ensure_decoded(&mut self, ctx: &Ctx) -> Option<&OrderKey> {
        if self.decoded.is_none() {
            let s = ctx.resolver.str_of(&self.val)?;
            self.decoded = Some(OrderKey::new(s));
        }
        self.decoded.as_ref()
    }

    fn cmp(&mut self, other: &mut Self, ctx: &Ctx) -> std::cmp::Ordering {
        if self.val == other.val {
            return std::cmp::Ordering::Equal;
        }
        if let (Some((sa, la, ca)), Some((sb, lb, cb))) = (&self.typed, &other.typed) {
            let ord = super::expr::cmp_typed_classes(ca, cb);
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            if sa == sb {
                return la.cmp(lb);
            }
        }
        match (self.ensure_decoded(ctx), other.ensure_decoded(ctx)) {
            (Some(a), Some(b)) => a.cmp(b),
            (None, None) => std::cmp::Ordering::Equal,
            (None, _) => std::cmp::Ordering::Less,
            (_, None) => std::cmp::Ordering::Greater,
        }
    }

    fn into_string(self, ctx: &Ctx) -> Option<String> {
        match self.decoded {
            Some(k) => Some(k.token.to_string()),
            None => ctx.resolver.str_once(&self.val),
        }
    }
}

impl Accum {
    fn new(agg: &Agg, ctx: &Ctx) -> Accum {
        let slot = |v: &str| ctx.slots.slot(v);
        match agg {
            Agg::CountStar { .. } => Accum::CountStar(0),
            Agg::Count(v, d) => Accum::Count {
                slot: slot(v),
                distinct: *d,
                n: 0,
                seen: DistinctSet::new(ctx.rete.spill_threshold()),
            },
            Agg::Sum(v) => Accum::Sum {
                slot: slot(v),
                sum: Number::Int(0),
                err: false,
            },
            Agg::Avg(v) => Accum::Avg {
                slot: slot(v),
                sum: Number::Int(0),
                count: 0,
                err: false,
            },
            Agg::Sample(v) => Accum::Sample {
                slot: slot(v),
                done: false,
                val: None,
            },
            Agg::GroupConcat(v, sep, d) => Accum::GroupConcat {
                slot: slot(v),
                sep: sep.clone(),
                distinct: *d,
                parts: Vec::new(),
                seen: HashSet::new(),
                err: false,
            },
            Agg::Min(v) => Accum::MinMax {
                slot: slot(v),
                want_min: true,
                best: None,
                err: false,
            },
            Agg::Max(v) => Accum::MinMax {
                slot: slot(v),
                want_min: false,
                best: None,
                err: false,
            },
        }
    }

    /// The slot this aggregate reads, when it reads one.
    #[cfg_attr(not(feature = "parallel"), allow(dead_code))]
    fn slot_mut(&mut self) -> Option<&mut Option<usize>> {
        match self {
            Accum::CountStar(_) => None,
            Accum::Count { slot, .. }
            | Accum::Sum { slot, .. }
            | Accum::Avg { slot, .. }
            | Accum::Sample { slot, .. }
            | Accum::GroupConcat { slot, .. }
            | Accum::MinMax { slot, .. } => Some(slot),
        }
    }

    fn update(&mut self, ctx: &Ctx, row: &Row) {
        match self {
            Accum::CountStar(n) => *n += 1,
            Accum::Count {
                slot,
                distinct,
                n,
                seen,
            } => {
                if let Some(v) = slot.and_then(|s| row[s].as_ref()) {
                    if *distinct {
                        seen.insert(v);
                    } else {
                        *n += 1;
                    }
                }
            }
            // A row without a value is left out; a value op:numeric-add
            // rejects is an error.
            Accum::Sum { slot, sum, err } => {
                if *err {
                    return;
                }
                let Some(v) = slot.and_then(|s| row[s].as_ref()) else {
                    return;
                };
                match ctx.resolver.num(v) {
                    Some(x) => add_into(sum, x, err),
                    None => *err = true,
                }
            }
            Accum::Avg {
                slot,
                sum,
                count,
                err,
            } => match slot.and_then(|s| row[s].as_ref()) {
                // A row without a value: left out.
                None => {}
                Some(v) => {
                    *count += 1;
                    if *err {
                        return;
                    }
                    match ctx.resolver.num(v) {
                        Some(x) => add_into(sum, x, err),
                        None => *err = true, // op:numeric-add rejects it
                    }
                }
            },
            Accum::Sample { slot, done, val } => {
                if !*done {
                    if let Some(v) = slot.and_then(|s| row[s].as_ref()) {
                        *done = true;
                        *val = ctx.resolver.str_of(v);
                    }
                }
            }
            Accum::GroupConcat {
                slot,
                distinct,
                parts,
                seen,
                err,
                ..
            } => {
                if *err {
                    return;
                }
                // GROUP_CONCAT is CONCAT over the elements (SPARQL 1.1
                // §18.5.1.7), and CONCAT takes string literals only: an IRI, a
                // blank node, a number or any other typed literal makes the
                // aggregate an error, as in Oxigraph. (`str_of` itself stays as
                // it is: MIN and MAX order every kind of term.) The result is a
                // simple literal, as SPARQL 1.1 says (Oxigraph keeps a language tag
                // the elements share; the W3C tests agg-groupconcat-4 and -6 want it
                // plain).
                // A row without a value is left out.
                let Some(v) = slot.and_then(|s| row[s].as_ref()) else {
                    return;
                };
                let part = ctx.resolver.str_of(v).and_then(|t| {
                    let tag = match crate::terms::literal_parts(&t)? {
                        (_, "") => None,
                        (_, sfx) if sfx.starts_with('@') => Some(sfx[1..].to_string()),
                        (_, "^^<http://www.w3.org/2001/XMLSchema#string>") => None,
                        _ => return None,
                    };
                    Some((lexical(&t), tag))
                });
                match part {
                    Some((p, tag)) => {
                        // DISTINCT compares whole terms: "a" and "a"@en differ.
                        let key = match &tag {
                            Some(l) => format!("{p}@{l}"),
                            None => p.clone(),
                        };
                        if !*distinct || seen.insert(key) {
                            parts.push(p);
                        }
                    }
                    None => {
                        *err = true;
                        parts.clear();
                        seen.clear();
                    }
                }
            }
            Accum::MinMax {
                slot,
                want_min,
                best,
                err,
            } => {
                if *err {
                    return;
                }
                // A row without a value is neither the minimum nor the maximum.
                let Some(v) = slot.and_then(|s| row[s].as_ref()) else {
                    return;
                };
                if best.as_ref().is_some_and(|cur| &cur.val == v) {
                    return;
                }
                // The ORDER BY order (§18.5.1.5-6): numbers by value, strings by
                // code point — "10" < "9" — never a string read as a number.
                let Some(mut cand) = MinMaxCand::of_val(ctx, v) else {
                    return;
                };
                let take = match best.as_mut() {
                    None => true,
                    Some(cur) => {
                        let o = cand.cmp(cur, ctx);
                        if *want_min {
                            o == std::cmp::Ordering::Less
                        } else {
                            o == std::cmp::Ordering::Greater
                        }
                    }
                };
                if take {
                    *best = Some(cand);
                }
            }
        }
    }

    /// The group's final value in the aggregate's result slot (`None` = unbound,
    /// e.g. a type error or an out-of-scope variable).
    fn finalize(self, ctx: &Ctx) -> Option<String> {
        match self {
            Accum::CountStar(n) => Some(num::int_term(i128::from(n))),
            Accum::Count {
                slot,
                distinct,
                n,
                seen,
            } => {
                if slot.is_none() {
                    return Some(num::int_term(0)); // COUNT of an out-of-scope var is 0
                }
                let c = if distinct { seen.count() } else { n };
                Some(num::int_term(i128::from(c)))
            }
            // A value that is not a number makes the aggregate an error
            // (unbound); a group with no value sums to 0 (§18.5.1.3).
            Accum::Sum { sum, err, .. } => (!err).then(|| sum.term()),
            Accum::Avg {
                sum, count, err, ..
            } => {
                if count == 0 {
                    // Count(M) = 0: an empty group, or one no row of which has
                    // a value — AVG is 0 either way (§18.5.1.4).
                    return Some(num::int_term(0));
                }
                if err {
                    return None; // Sum(M) is an error, and so is Sum / Count
                }
                average(sum, count)
            }
            Accum::Sample { val, .. } => val.map(|t| t.to_string()),
            Accum::GroupConcat {
                sep, parts, err, ..
            } => {
                // A simple literal (no datatype or language tag); empty group → "".
                (!err).then(|| crate::terms::make_literal(&parts.join(&sep), None, None))
            }
            Accum::MinMax { best, .. } => best.and_then(|c| c.into_string(ctx)),
        }
    }
}

/// Group `rows` and compute aggregates, producing one row per group (group-by
/// slots keep their values; each aggregate's result lands in its result slot).
/// Rows are consumed as an iterator and folded per group — never all held at once.
/// `index` is the active graph, which an EXISTS in an aggregate's argument or a
/// GROUP BY expression reads.
pub(super) fn aggregate<I>(ctx: &Ctx, index: &GraphIndex, rows: I, g: &GroupSpec) -> Vec<Row>
where
    I: IntoIterator<Item = Row>,
{
    let groups =
        fold_groups(ctx, with_pre(ctx, index, rows, g), g, usize::MAX, None).expect("no group cap");
    let groups = groups
        .into_iter()
        .map(|(key, accs)| (key, accs.into_iter().map(|a| a.finalize(ctx)).collect()));
    emit_groups(ctx, g, groups)
}

/// Materialize the synthetic columns of aggregates over expressions on `row`
/// (`SUM(?a * 2)` reads a hidden column holding `?a * 2`). An expression that
/// errors leaves its column unbound (SPARQL error semantics); an EXISTS in one
/// is decided against `index` (`FExpr::value_in`).
pub(super) fn apply_pre(
    ctx: &Ctx,
    index: &GraphIndex,
    row: &mut Row,
    g: &GroupSpec,
    cache: &mut ExistsCache,
) {
    for (var, expr) in &g.pre {
        if let Some(slot) = ctx.slots.slot(var) {
            row[slot] = expr.val_in(ctx, index, row, cache);
        }
    }
}

/// `rows`, each with its synthetic columns in place ([`apply_pre`]) before it
/// is grouped, so an aggregate reads one exactly like a plain slot.
fn with_pre<'a, I>(
    ctx: &'a Ctx,
    index: &'a GraphIndex,
    rows: I,
    g: &'a GroupSpec,
) -> impl Iterator<Item = Row> + 'a
where
    I: IntoIterator<Item = Row>,
    I::IntoIter: 'a,
{
    let mut cache = ExistsCache::new();
    rows.into_iter().map(move |mut r| {
        apply_pre(ctx, index, &mut r, g, &mut cache);
        r
    })
}

/// The slots a fold reads: the group-by variables and the arguments of the
/// aggregates, each once. A row cut down to these, in this order, is all the
/// fold needs ([`aggregate_folded`]).
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) fn fold_slots(ctx: &Ctx, g: &GroupSpec) -> Vec<usize> {
    let mut keep: Vec<usize> = Vec::new();
    let mut add = |v: &str| {
        if let Some(s) = ctx.slots.slot(v) {
            if !keep.contains(&s) {
                keep.push(s);
            }
        }
    };
    for v in &g.by {
        add(v);
    }
    for (_, agg) in &g.aggs {
        match agg {
            Agg::CountStar { .. } => {}
            Agg::Count(v, _)
            | Agg::Sum(v)
            | Agg::Avg(v)
            | Agg::Min(v)
            | Agg::Max(v)
            | Agg::Sample(v)
            | Agg::GroupConcat(v, _, _) => add(v),
        }
    }
    keep
}

/// [`aggregate`] over rows cut down to the slots `keep` ([`fold_slots`]), in
/// that order, their synthetic columns already in place ([`apply_pre`]): the
/// worker threads of a query run as shards evaluated them, and this is the one
/// fold of their rows.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) fn aggregate_folded<I>(ctx: &Ctx, rows: I, g: &GroupSpec, keep: &[usize]) -> Vec<Row>
where
    I: IntoIterator<Item = Row>,
{
    let groups = fold_groups(ctx, rows, g, usize::MAX, Some(keep)).expect("no group cap");
    let groups = groups
        .into_iter()
        .map(|(key, accs)| (key, accs.into_iter().map(|a| a.finalize(ctx)).collect()));
    emit_groups(ctx, g, groups)
}

/// Fold `rows` into their groups' running aggregates. `None` once there are
/// more than `max_groups` groups (the caller gives up on what it was doing).
fn fold_groups<I>(
    ctx: &Ctx,
    rows: I,
    g: &GroupSpec,
    max_groups: usize,
    cut: Option<&[usize]>,
) -> Option<BTreeMap<Vec<Option<Val>>, Vec<Accum>>>
where
    I: IntoIterator<Item = Row>,
{
    // `cut`: the rows hold only these slots, in this order, and their
    // synthetic columns are in place.
    let at = |slot: usize| match cut {
        Some(keep) => keep.iter().position(|&k| k == slot),
        None => Some(slot),
    };
    let by_slots: Vec<Option<usize>> =
        g.by.iter()
            .map(|v| ctx.slots.slot(v).and_then(at))
            .collect();
    let new_accs = || -> Vec<Accum> {
        g.aggs
            .iter()
            .map(|(_, a)| {
                let mut acc = Accum::new(a, ctx);
                if cut.is_some() {
                    if let Some(slot) = acc.slot_mut() {
                        *slot = slot.and_then(at);
                    }
                }
                acc
            })
            .collect()
    };

    // BTreeMap keeps group order deterministic (by integer id / value order).
    let mut groups: BTreeMap<Vec<Option<Val>>, Vec<Accum>> = BTreeMap::new();
    for r in rows {
        let key: Vec<Option<Val>> = by_slots
            .iter()
            .map(|s| s.and_then(|i| r[i].clone()))
            .collect();
        let accs = groups.entry(key).or_insert_with(new_accs);
        for acc in accs.iter_mut() {
            acc.update(ctx, &r);
        }
        if groups.len().is_multiple_of(1024) && crate::guard::rows_held(groups.len()) {
            break;
        }
        if groups.len() > max_groups {
            return None;
        }
    }
    // A grouped query with no rows still yields one (empty/zero) group.
    if g.by.is_empty() && groups.is_empty() {
        groups.insert(Vec::new(), new_accs());
    }
    Some(groups)
}

/// One output row per group: the key in the group-by slots, each aggregate's
/// final value (`None` = unbound) in its result slot.
fn emit_groups(
    ctx: &Ctx,
    g: &GroupSpec,
    groups: impl Iterator<Item = (Vec<Option<Val>>, Vec<Option<String>>)>,
) -> Vec<Row> {
    let by_slots: Vec<Option<usize>> = g.by.iter().map(|v| ctx.slots.slot(v)).collect();
    let mut out = Vec::new();
    for (key, finals) in groups {
        let mut row = ctx.slots.empty_row();
        for (slot, val) in by_slots.iter().zip(key) {
            if let (Some(i), Some(v)) = (slot, val) {
                row[*i] = Some(v);
            }
        }
        for ((res_var, _), val) in g.aggs.iter().zip(finals) {
            if let Some(slot) = ctx.slots.slot(res_var) {
                if let Some(val) = val {
                    // Canonicalize so the computed value joins/dedups exactly like
                    // an equal dictionary term would.
                    row[slot] = Some(ctx.resolver.canon_term(&val));
                }
            }
        }
        out.push(row);
    }
    out
}

// --- Partial aggregation -----------------------------------------------------
//
// A grouped query run as shards on several threads (`par_agg`) folds each
// shard into its own groups, in its own context, and the shards' groups are
// then merged in shard order. Shard order is scan order, so every aggregate
// sees its group's rows in the order the single-threaded fold does — which is
// what SAMPLE (the first value), GROUP_CONCAT (the values in order) and the
// first-of-equals rule of MIN/MAX depend on. SUM and AVG add the shards'
// sums: for the same shards always the same number, and the same number as
// the single fold whenever the additions are exact (integers below 2^53).

/// A group-key or aggregate value that can cross threads ([`Val`] holds an
/// `Arc`).
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) enum SVal {
    Id(i64),
    Str(Box<str>),
}

/// An aggregate's running state, detached from its context so it can cross
/// threads and be merged with the same aggregate's state from another shard.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) enum Partial {
    /// `COUNT(*)` and `COUNT(?v)`.
    Count(u64),
    Sum {
        sum: Number,
        err: bool,
    },
    Avg {
        sum: Number,
        count: u64,
        err: bool,
    },
    Sample(Option<Box<str>>),
    Concat {
        sep: String,
        parts: Vec<String>,
        err: bool,
    },
    MinMax {
        want_min: bool,
        best: Option<Box<str>>,
        err: bool,
    },
}

/// One shard's groups, in key order.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) type PartialGroups = Vec<(Vec<Option<SVal>>, Vec<Partial>)>;

/// Can every aggregate of `g` be folded per shard and merged? Not the ones
/// that keep a set of the values seen: `COUNT(DISTINCT …)` (its set may have
/// spilled to disk) and `GROUP_CONCAT(DISTINCT …)`.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) fn mergeable(g: &GroupSpec) -> bool {
    g.aggs.iter().all(|(_, a)| match a {
        Agg::CountStar { .. } => true,
        Agg::Count(_, distinct) => !distinct,
        Agg::GroupConcat(_, _, distinct) => !distinct,
        Agg::Sum(_) | Agg::Avg(_) | Agg::Min(_) | Agg::Max(_) | Agg::Sample(_) => true,
    })
}

impl Accum {
    /// Only for the aggregates [`mergeable`] accepts.
    #[cfg_attr(not(feature = "parallel"), allow(dead_code))]
    fn into_partial(self, ctx: &Ctx) -> Partial {
        match self {
            Accum::CountStar(n) => Partial::Count(n),
            Accum::Count { n, .. } => Partial::Count(n),
            Accum::Sum { sum, err, .. } => Partial::Sum { sum, err },
            Accum::Avg {
                sum, count, err, ..
            } => Partial::Avg { sum, count, err },
            Accum::Sample { val, .. } => Partial::Sample(val.map(|v| Box::from(&*v))),
            Accum::GroupConcat {
                sep, parts, err, ..
            } => Partial::Concat { sep, parts, err },
            Accum::MinMax {
                want_min,
                best,
                err,
                ..
            } => Partial::MinMax {
                want_min,
                best: best.and_then(|c| c.into_string(ctx)).map(Box::from),
                err,
            },
        }
    }
}

#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
impl Partial {
    /// Fold in `next`, the same aggregate's state over the rows that follow
    /// this one's.
    fn merge(&mut self, next: Partial) {
        match (self, next) {
            (Partial::Count(a), Partial::Count(b)) => *a += b,
            (Partial::Sum { sum, err }, Partial::Sum { sum: s, err: e }) => {
                add_into(sum, s, err);
                *err |= e;
            }
            (
                Partial::Avg { sum, count, err },
                Partial::Avg {
                    sum: s,
                    count: c,
                    err: e,
                },
            ) => {
                add_into(sum, s, err);
                *count += c;
                *err |= e;
            }
            (Partial::Sample(a), Partial::Sample(b)) => {
                if a.is_none() {
                    *a = b;
                }
            }
            (
                Partial::Concat { parts, err, .. },
                Partial::Concat {
                    parts: p, err: e, ..
                },
            ) => {
                *err |= e;
                if *err {
                    parts.clear();
                } else {
                    parts.extend(p);
                }
            }
            (
                Partial::MinMax {
                    want_min,
                    best,
                    err,
                },
                Partial::MinMax {
                    best: b, err: e, ..
                },
            ) => {
                *err |= e;
                if *err {
                    *best = None;
                    return;
                }
                let Some(b) = b else { return };
                let take = match best.as_deref() {
                    None => true,
                    Some(cur) => {
                        let o = OrderKey::new(Arc::from(&*b)).cmp(&OrderKey::new(Arc::from(cur)));
                        if *want_min {
                            o == std::cmp::Ordering::Less
                        } else {
                            o == std::cmp::Ordering::Greater
                        }
                    }
                };
                if take {
                    *best = Some(b);
                }
            }
            // The two sides are the same aggregate of the same query.
            _ => unreachable!("partial aggregates of different kinds"),
        }
    }

    /// As [`Accum::finalize`].
    fn finalize(self) -> Option<String> {
        match self {
            Partial::Count(n) => Some(num::int_term(i128::from(n))),
            Partial::Sum { sum, err } => (!err).then(|| sum.term()),
            Partial::Avg { sum, count, err } => {
                if count == 0 {
                    return Some(num::int_term(0));
                }
                if err {
                    return None;
                }
                average(sum, count)
            }
            Partial::Sample(val) => val.map(String::from),
            Partial::Concat { sep, parts, err } => {
                (!err).then(|| crate::terms::make_literal(&parts.join(&sep), None, None))
            }
            Partial::MinMax { best, .. } => best.map(String::from),
        }
    }
}

/// Fold one shard's rows into its groups. `None` when the shard alone has
/// more than `max_groups` groups.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(super) fn aggregate_partial<I>(
    ctx: &Ctx,
    index: &GraphIndex,
    rows: I,
    g: &GroupSpec,
    max_groups: usize,
) -> Option<PartialGroups>
where
    I: IntoIterator<Item = Row>,
{
    let groups = fold_groups(ctx, with_pre(ctx, index, rows, g), g, max_groups, None)?;
    Some(
        groups
            .into_iter()
            .map(|(key, accs)| {
                let key = key
                    .into_iter()
                    .map(|v| {
                        v.map(|v| match v {
                            Val::Id(i) => SVal::Id(i),
                            Val::Str(s) => SVal::Str(Box::from(&*s)),
                        })
                    })
                    .collect();
                (key, accs.into_iter().map(|a| a.into_partial(ctx)).collect())
            })
            .collect(),
    )
}

/// The shards' groups, merged in shard order.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
#[derive(Default)]
pub(super) struct Merger {
    groups: BTreeMap<Vec<Option<Val>>, Vec<Partial>>,
}

#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
impl Merger {
    /// Fold in the next shard's groups.
    pub(super) fn absorb(&mut self, shard: PartialGroups) {
        for (key, partials) in shard {
            let key: Vec<Option<Val>> = key
                .into_iter()
                .map(|v| {
                    v.map(|v| match v {
                        SVal::Id(i) => Val::Id(i),
                        SVal::Str(s) => Val::Str(Arc::from(&*s)),
                    })
                })
                .collect();
            match self.groups.entry(key) {
                std::collections::btree_map::Entry::Vacant(e) => {
                    e.insert(partials);
                }
                std::collections::btree_map::Entry::Occupied(mut e) => {
                    for (have, next) in e.get_mut().iter_mut().zip(partials) {
                        have.merge(next);
                    }
                }
            }
        }
    }

    /// The query's group rows, as [`aggregate`] returns them.
    pub(super) fn finish(mut self, ctx: &Ctx, g: &GroupSpec) -> Vec<Row> {
        // Every shard of an ungrouped aggregate yields the one empty-key group
        // (zeroes when it had no rows), so the key is here already unless
        // there was no shard at all.
        if g.by.is_empty() && self.groups.is_empty() {
            let zero = g
                .aggs
                .iter()
                .map(|(_, a)| Accum::new(a, ctx).into_partial(ctx))
                .collect();
            self.groups.insert(Vec::new(), zero);
        }
        let groups = self
            .groups
            .into_iter()
            .map(|(key, ps)| (key, ps.into_iter().map(Partial::finalize).collect()));
        emit_groups(ctx, g, groups)
    }
}

/// `*sum += x`, an overflow making the aggregate an error.
fn add_into(sum: &mut Number, x: Number, err: &mut bool) {
    match num::add(*sum, x) {
        Ok(s) => *sum = s,
        Err(_) => {
            super::diag::overflow(super::diag::Site::Op("SUM"));
            *err = true;
        }
    }
}

/// `sum / count` (AVG): an integer or decimal sum gives a decimal.
fn average(sum: Number, count: u64) -> Option<String> {
    num::div(sum, Number::Int(i128::from(count)))
        .ok()
        .map(Number::term)
}

#[cfg(test)]
/// Test helper: fold `members` through a single [`Accum`] — the batch view of the
/// streaming path, so the assertions below exercise the exact per-row logic.
fn compute_agg(ctx: &Ctx, agg: &Agg, members: &[Row]) -> Option<String> {
    let mut acc = Accum::new(agg, ctx);
    for m in members {
        acc.update(ctx, m);
    }
    acc.finalize(ctx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dictionary::DictionaryBuilder;
    use crate::file::{write_file_v05 as write_file, Rete};
    use crate::index::GraphIndexBuilder;
    use crate::row::{Slots, Val};
    use crate::sparql::{ArithOp, FExpr};

    fn fixture() -> Rete {
        let triples = [("<s>", "<p>", "\"dictionary value\"")];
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

    fn val(s: &str) -> Option<Val> {
        Some(Val::Str(Arc::from(s)))
    }

    fn context(rete: &Rete) -> Ctx<'_> {
        let mut slots = Slots::new();
        for name in ["g", "v", "text", "pre", "result"] {
            slots.add(name);
        }
        Ctx::new(rete, slots)
    }

    fn row(ctx: &Ctx, group: &str, number: Option<&str>, text: Option<&str>) -> Row {
        let mut row = ctx.slots.empty_row();
        row[ctx.slots.slot("g").unwrap()] = val(group);
        row[ctx.slots.slot("v").unwrap()] = number.and_then(val);
        row[ctx.slots.slot("text").unwrap()] = text.and_then(val);
        row
    }

    #[test]
    fn aggregate_functions_cover_empty_distinct_numeric_and_error_semantics() {
        let rete = fixture();
        let ctx = context(&rete);
        // `bound`: every column bound. `rows`: the same plus one row whose
        // columns are unbound, which every aggregate leaves out.
        let bound = vec![
            row(&ctx, "\"a\"", Some("1"), Some("\"z\"")),
            row(&ctx, "\"a\"", Some("2"), Some("\"a\"")),
            row(&ctx, "\"a\"", Some("2"), Some("\"a\"")),
        ];
        let mut rows = bound.clone();
        rows.push(row(&ctx, "\"a\"", None, None));

        assert_eq!(
            compute_agg(&ctx, &Agg::CountStar { distinct: false }, &rows),
            Some(num::int_term(4))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Count("v".into(), false), &rows),
            Some(num::int_term(3))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Count("v".into(), true), &rows),
            Some(num::int_term(2))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Count("missing".into(), true), &rows),
            Some(num::int_term(0))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Sum("v".into()), &bound),
            Some(num::int_term(5))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Avg("v".into()), &bound),
            Some(num::div(Number::Int(5), Number::Int(3)).unwrap().term())
        );
        // The row without a value is left out: the same sum, the same average.
        assert_eq!(
            compute_agg(&ctx, &Agg::Sum("v".into()), &rows),
            Some(num::int_term(5))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Avg("v".into()), &rows),
            Some(num::div(Number::Int(5), Number::Int(3)).unwrap().term())
        );
        // An out-of-scope variable has no value in any row: SUM and AVG are
        // 0, as for an empty group.
        assert_eq!(
            compute_agg(&ctx, &Agg::Sum("missing".into()), &rows),
            Some(num::int_term(0))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Avg("missing".into()), &rows),
            Some(num::int_term(0))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Sample("text".into()), &rows),
            Some("\"z\"".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Sample("missing".into()), &rows),
            None
        );
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("text".into(), "|".into(), false),
                &bound
            ),
            Some("\"z|a|a\"".into())
        );
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("text".into(), "|".into(), true),
                &bound
            ),
            Some("\"z|a\"".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Min("v".into()), &bound),
            Some("1".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Max("v".into()), &bound),
            Some("2".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Min("text".into()), &bound),
            Some("\"a\"".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Max("text".into()), &bound),
            Some("\"z\"".into())
        );
        // GROUP_CONCAT and MIN leave the row without a value out too, and
        // answer as they do on `bound`.
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("text".into(), "|".into(), false),
                &rows
            ),
            Some("\"z|a|a\"".into())
        );
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("text".into(), "|".into(), true),
                &rows
            ),
            Some("\"z|a\"".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Min("v".into()), &rows),
            Some("1".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Min("text".into()), &rows),
            Some("\"a\"".into())
        );
        // No value in any row: "" for GROUP_CONCAT, nothing for MIN and MAX.
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("missing".into(), "|".into(), true),
                &rows
            ),
            Some("\"\"".into())
        );
        for agg in [Agg::Min("missing".into()), Agg::Max("missing".into())] {
            assert_eq!(compute_agg(&ctx, &agg, &rows), None, "{agg:?}");
        }
        assert_eq!(
            compute_agg(&ctx, &Agg::Max("v".into()), &rows),
            Some("2".into())
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Max("text".into()), &rows),
            Some("\"z\"".into())
        );

        // An EMPTY group is not an error: SUM and AVG are 0, GROUP_CONCAT is
        // "", COUNT is 0, MIN / MAX / SAMPLE have nothing to return.
        assert_eq!(
            compute_agg(&ctx, &Agg::Avg("v".into()), &[]),
            Some(num::int_term(0))
        );
        assert_eq!(
            compute_agg(&ctx, &Agg::Sum("missing".into()), &[]),
            Some(num::int_term(0))
        );
        assert_eq!(
            compute_agg(
                &ctx,
                &Agg::GroupConcat("text".into(), "|".into(), false),
                &[]
            ),
            Some("\"\"".into())
        );
        assert_eq!(compute_agg(&ctx, &Agg::Max("v".into()), &[]), None);
        // A bound value op:numeric-add rejects is an error (§18.5.1.3/4),
        // with or without rows that have no value beside it.
        let mut invalid = vec![row(&ctx, "\"a\"", Some("\"oops\""), None)];
        assert_eq!(compute_agg(&ctx, &Agg::Avg("v".into()), &invalid), None);
        assert_eq!(compute_agg(&ctx, &Agg::Sum("v".into()), &invalid), None);
        invalid.push(row(&ctx, "\"a\"", None, None));
        invalid.push(row(&ctx, "\"a\"", Some("1"), None));
        assert_eq!(compute_agg(&ctx, &Agg::Avg("v".into()), &invalid), None);
        assert_eq!(compute_agg(&ctx, &Agg::Sum("v".into()), &invalid), None);
    }

    #[test]
    fn grouping_preserves_keys_materializes_pre_expressions_and_emits_empty_group() {
        let rete = fixture();
        let ctx = context(&rete);
        let rows = vec![
            row(&ctx, "\"b\"", Some("2"), None),
            row(&ctx, "\"a\"", Some("1"), None),
            row(&ctx, "\"a\"", Some("3"), None),
        ];
        let spec = GroupSpec {
            by: vec!["g".into()],
            aggs: vec![("result".into(), Agg::Sum("pre".into()))],
            pre: vec![(
                "pre".into(),
                FExpr::Arith(
                    ArithOp::Mul,
                    Box::new(FExpr::Var("v".into())),
                    Box::new(FExpr::Const("2".into())),
                ),
            )],
        };
        let grouped = aggregate(&ctx, rete.default_index(), rows, &spec);
        assert_eq!(grouped.len(), 2);
        let g = ctx.slots.slot("g").unwrap();
        let result = ctx.slots.slot("result").unwrap();
        assert_eq!(
            &*ctx
                .resolver
                .str_of(grouped[0][g].as_ref().unwrap())
                .unwrap(),
            "\"a\""
        );
        assert_eq!(
            ctx.resolver.num(grouped[0][result].as_ref().unwrap()),
            Some(Number::Int(8))
        );
        assert_eq!(
            &*ctx
                .resolver
                .str_of(grouped[1][g].as_ref().unwrap())
                .unwrap(),
            "\"b\""
        );
        assert_eq!(
            ctx.resolver.num(grouped[1][result].as_ref().unwrap()),
            Some(Number::Int(4))
        );

        let empty = GroupSpec {
            by: vec![],
            aggs: vec![("result".into(), Agg::CountStar { distinct: true })],
            pre: vec![],
        };
        let grouped = aggregate(&ctx, rete.default_index(), Vec::new(), &empty);
        assert_eq!(grouped.len(), 1);
        assert_eq!(
            ctx.resolver.num(grouped[0][result].as_ref().unwrap()),
            Some(Number::Int(0))
        );
    }
}
