//! `rete:nearest` / `vec:nearest` — quantized IVF vector similarity search
//! inside SPARQL, over `P_VECTORS` (`tag::VECTORS`, `VECTOR_LEAVES`, `VECTOR_DATA`).
//!
//! ```sparql
//! (?s ?score) <https://w3id.org/rete/fn#nearest> ("[0.1, 0.2, ...]" 10)
//! (?s ?score) <https://w3id.org/rete/fn#nearest> ("[0.1, 0.2, ...]" 10 8)
//! (?s ?score ?vec) <https://w3id.org/rete/fn#nearest> (:embedding "[0.1, 0.2, ...]" 10)
//! ```

use std::collections::HashMap;
use std::sync::Arc;

use spargebra::term::{NamedNodePattern, TermPattern, TriplePattern as SpTriplePattern};

use super::eval::{certain_bound, eval_plan_iter, RowIter};
use super::{Plan, SparqlError};
use crate::bgp::PatternTerm;
use crate::guard;
use crate::index::GraphIndex;
use crate::row::{merge_rows, Ctx, Row, Val};
use crate::vector_index::{parse_json_vector, VectorIndex, RETE_VECTOR_DT};

/// Primary property-function IRI for vector ANN search.
pub const RETE_NEAREST_IRI: &str = "https://w3id.org/rete/fn#nearest";
/// Apache Jena-style alias IRI for vector ANN search.
pub const VEC_NEAREST_IRI: &str = "http://jena.apache.org/vec#nearest";

const RDF_FIRST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#first";
const RDF_REST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#rest";
const RDF_NIL: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#nil";
const XSD_STRING: &str = "http://www.w3.org/2001/XMLSchema#string";
const XSD_INTEGER: &str = "http://www.w3.org/2001/XMLSchema#integer";
const XSD_DOUBLE: &str = "http://www.w3.org/2001/XMLSchema#double";

/// Default `k` when only a vector literal is supplied on the right-hand side.
const DEFAULT_K: usize = 10;
/// Maximum bound rows collected before falling back to an unrestricted search + join.
const RESTRICT_MAX_ROWS: usize = 4096;

/// Out-of-band error marker for `pending_error`.
pub(crate) const ERROR_MARK: &str = "\u{1}rete:nearest\u{1}";

const FORMS: &str = "(?s ?score) rete:nearest (\"[...]\" k [nprobe]) | \
     (?s ?score) rete:nearest (<pred> \"[...]\" k [nprobe]), \
     with ?s, (?s ?score) or (?s ?score ?vec) on the left";

/// One lowered `rete:nearest` / `vec:nearest` magic-property pattern.
#[derive(Debug, Clone)]
pub struct VectorQuerySpec {
    /// Matched subject: variable or constant IRI token.
    pub subject: PatternTerm,
    /// Optional variable bound to the similarity / distance `xsd:double` score.
    pub score: Option<String>,
    /// Optional variable bound to the matched vector literal term.
    pub literal: Option<String>,
    /// Optional predicate IRI (`<http://...>`) restricting which embeddings match.
    pub prop: Option<String>,
    /// Parsed query embedding vector.
    pub query_vec: Vec<f32>,
    /// Number of nearest neighbors requested (`k >= 1`).
    pub k: usize,
    /// Optional explicit IVF partition probe count (`nprobe >= 1`).
    pub nprobe: Option<usize>,
}

fn err(msg: impl std::fmt::Display) -> SparqlError {
    SparqlError::TextQuery(format!("rete:nearest: {msg}"))
}

pub(super) fn is_vector_query_predicate(iri: &str) -> bool {
    iri == RETE_NEAREST_IRI || iri == VEC_NEAREST_IRI
}

fn is_named(t: &TermPattern, iri: &str) -> bool {
    matches!(t, TermPattern::NamedNode(n) if n.as_str() == iri)
}

fn read_list(
    head: &TermPattern,
    patterns: &[SpTriplePattern],
    consumed: &mut [bool],
) -> Result<Vec<TermPattern>, String> {
    let mut items = Vec::new();
    let mut at = head.clone();
    for _ in 0..8 {
        if is_named(&at, RDF_NIL) {
            return Ok(items);
        }
        let TermPattern::BlankNode(b) = &at else {
            return Err("an argument list is malformed".into());
        };
        let find = |pred: &str| {
            patterns.iter().position(|t| {
                matches!(&t.subject, TermPattern::BlankNode(x) if x == b)
                    && matches!(&t.predicate, NamedNodePattern::NamedNode(n) if n.as_str() == pred)
            })
        };
        let (Some(f), Some(r)) = (find(RDF_FIRST), find(RDF_REST)) else {
            return Err("an argument list is malformed".into());
        };
        consumed[f] = true;
        consumed[r] = true;
        items.push(patterns[f].object.clone());
        at = patterns[r].object.clone();
    }
    Err("an argument list has too many elements".into())
}

fn var_of(t: &TermPattern) -> Option<String> {
    match t {
        TermPattern::Variable(v) => Some(v.as_str().to_string()),
        _ => None,
    }
}

fn vector_literal_of(t: &TermPattern) -> Option<String> {
    match t {
        TermPattern::Literal(l) => {
            let dt = l.datatype().as_str();
            if l.language().is_none() && (dt == XSD_STRING || dt == RETE_VECTOR_DT) {
                Some(l.value().to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn pos_usize_of(t: &TermPattern, what: &str) -> Result<usize, String> {
    match t {
        TermPattern::Literal(l) if l.datatype().as_str() == XSD_INTEGER => {
            match l.value().parse::<usize>() {
                Ok(n) if n > 0 => Ok(n),
                _ => Err(format!("{what} must be a positive integer")),
            }
        }
        _ => Err(format!("{what} must be an integer literal")),
    }
}

pub(super) type Extracted = (Vec<VectorQuerySpec>, Vec<SpTriplePattern>);

/// Extract `rete:nearest` / `vec:nearest` triples (and their RDF argument lists)
/// from a BGP. Returns `Ok(None)` when none are present.
pub(super) fn extract(patterns: &[SpTriplePattern]) -> Result<Option<Extracted>, SparqlError> {
    let is_vq = |t: &SpTriplePattern| matches!(&t.predicate, NamedNodePattern::NamedNode(n) if is_vector_query_predicate(n.as_str()));
    if !patterns.iter().any(is_vq) {
        return Ok(None);
    }
    let bad = |why: &str| err(format!("{why}; accepted forms: {FORMS}"));
    let mut consumed = vec![false; patterns.len()];
    let mut specs = Vec::new();

    for (i, tp) in patterns.iter().enumerate() {
        if !is_vq(tp) {
            continue;
        }
        consumed[i] = true;
        let left: Vec<TermPattern> = match &tp.subject {
            TermPattern::BlankNode(_) => {
                read_list(&tp.subject, patterns, &mut consumed).map_err(|e| bad(&e))?
            }
            t => vec![t.clone()],
        };
        if left.is_empty() || left.len() > 3 {
            return Err(bad("the left side must have 1 to 3 elements"));
        }
        let subject = match &left[0] {
            TermPattern::Variable(v) => PatternTerm::Var(v.as_str().to_string()),
            TermPattern::NamedNode(n) => PatternTerm::Const(n.to_string()),
            _ => return Err(bad("the subject must be a variable or an IRI")),
        };
        let score = match left.get(1) {
            None => None,
            Some(t) => Some(var_of(t).ok_or_else(|| bad("the score must be a variable"))?),
        };
        let literal = match left.get(2) {
            None => None,
            Some(t) => Some(var_of(t).ok_or_else(|| bad("the vector literal must be a variable"))?),
        };

        let mut names: Vec<String> = score.iter().chain(&literal).cloned().collect();
        if let PatternTerm::Var(v) = &subject {
            names.push(v.clone());
        }
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        if sorted.len() != names.len() {
            return Err(bad(
                "the subject, score and vector literal must be distinct variables",
            ));
        }

        let args: Vec<TermPattern> = match &tp.object {
            TermPattern::BlankNode(_) => {
                read_list(&tp.object, patterns, &mut consumed).map_err(|e| bad(&e))?
            }
            t => vec![t.clone()],
        };
        let mut rest = args.as_slice();
        let mut prop = None;
        if let Some(TermPattern::NamedNode(n)) = rest.first() {
            prop = Some(n.to_string());
            rest = &rest[1..];
        }
        let (vec_term, k_term, nprobe_term) = match rest {
            [v] => (v, None, None),
            [v, k] => (v, Some(k), None),
            [v, k, np] => (v, Some(k), Some(np)),
            _ => {
                return Err(bad(
                    "the right side is not one of the accepted argument lists",
                ))
            }
        };
        let raw_vec = vector_literal_of(vec_term)
            .ok_or_else(|| bad("the query vector must be a JSON float-array literal"))?;
        let query_vec = parse_json_vector(&raw_vec)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                bad("the query vector is not a non-empty JSON array of finite numbers")
            })?;
        let k = match k_term {
            Some(t) => pos_usize_of(t, "k").map_err(|e| bad(&e))?,
            None => DEFAULT_K,
        };
        let nprobe = match nprobe_term {
            Some(t) => Some(pos_usize_of(t, "nprobe").map_err(|e| bad(&e))?),
            None => None,
        };
        specs.push(VectorQuerySpec {
            subject,
            score,
            literal,
            prop,
            query_vec,
            k,
            nprobe,
        });
    }

    let rest = patterns
        .iter()
        .zip(&consumed)
        .filter(|(_, &used)| !used)
        .map(|(t, _)| t.clone())
        .collect();
    Ok(Some((specs, rest)))
}

fn check<'a>(ctx: &'a Ctx<'a>, index: &GraphIndex) -> Result<&'a VectorIndex, String> {
    let rete = ctx.rete;
    if rete.has_delta() {
        return Err(
            "this is an edited view (a delta laid over the file) and the vector index cannot see uncommitted edits"
                .into(),
        );
    }
    if !rete.has_vector_index() {
        return Err(
            "this file has no vector index; build one with `rete build --vector-index`".into(),
        );
    }
    if !std::ptr::eq(index, rete.default_index()) {
        return Err(
            "the vector index covers only the default graph, not named graphs or union views"
                .into(),
        );
    }
    rete.vector_index()
        .ok_or_else(|| "the vector index could not be read".into())
}

fn fail<'q>(ctx: &Ctx, msg: &str) -> RowIter<'q> {
    ctx.rete
        .record_service_error(&format!("{ERROR_MARK}rete:nearest: {msg}"));
    Box::new(std::iter::empty())
}

fn format_score(x: f64) -> String {
    let v = if x.is_finite() { x } else { 0.0 };
    format!("\"{v}\"^^<{XSD_DOUBLE}>")
}

/// Evaluate `spec` over `index`, optionally restricting candidates to sorted
/// `restrict` subject IDs.
pub(super) fn iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    spec: &'q VectorQuerySpec,
    restrict: Option<&[u32]>,
) -> RowIter<'q> {
    let vi = match check(ctx, index) {
        Ok(vi) => vi,
        Err(e) => return fail(ctx, &e),
    };
    if guard::check() {
        return Box::new(std::iter::empty());
    }
    let dict = ctx.rete.dictionary();
    let pred_id = match &spec.prop {
        Some(p) => match dict.predicate_id(p) {
            Some(id) => Some(id),
            None => return Box::new(std::iter::empty()),
        },
        None => None,
    };

    let mut only: Option<Vec<u32>> = restrict.map(<[u32]>::to_vec);
    if let PatternTerm::Const(c) = &spec.subject {
        let Some(sid) = dict.subject_id(c) else {
            return Box::new(std::iter::empty());
        };
        if let Some(existing) = &only {
            if existing.binary_search(&sid).is_err() {
                return Box::new(std::iter::empty());
            }
        }
        only = Some(vec![sid]);
    }

    let dedup_subjects = spec.literal.is_none();
    let hits = match vi.search(
        &spec.query_vec,
        spec.k,
        spec.nprobe,
        pred_id,
        only.as_deref(),
        dedup_subjects,
    ) {
        Ok(h) => h,
        Err(e) => return fail(ctx, e),
    };

    let subj_slot = match &spec.subject {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };
    let score_slot = spec.score.as_ref().and_then(|v| ctx.slots.slot(v));
    let lit_slot = spec.literal.as_ref().and_then(|v| ctx.slots.slot(v));

    let mut rows = Vec::with_capacity(hits.len());
    for h in hits {
        let mut r = ctx.slots.empty_row();
        if let Some(s) = subj_slot {
            r[s] = Some(Val::Id(i64::from(dict.subject_node(h.subj_id))));
        }
        if let Some(sc) = score_slot {
            r[sc] = Some(Val::Str(Arc::from(format_score(h.score).as_str())));
        }
        if let Some(l) = lit_slot {
            r[l] = Some(Val::Id(i64::from(dict.object_node(h.obj_id))));
        }
        rows.push(r);
    }
    Box::new(rows.into_iter())
}

/// Evaluate `l ⋈ Plan::VectorQuery(spec)` when `l` certainly binds `?s`.
pub(super) fn join_bound<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    spec: &'q VectorQuerySpec,
) -> Option<RowIter<'q>> {
    let PatternTerm::Var(sv) = &spec.subject else {
        return None;
    };
    let slot = ctx.slots.slot(sv)?;
    if !certain_bound(ctx, l, ctx.slots.len())[slot] || ctx.shard.active() {
        return None;
    }
    let mut left = eval_plan_iter(ctx, index, nf, l);
    let mut head: Vec<Row> = Vec::new();
    let exhausted = loop {
        if head.len() > RESTRICT_MAX_ROWS {
            break false;
        }
        if guard::check() {
            return Some(Box::new(std::iter::empty()));
        }
        match left.next() {
            Some(r) => head.push(r),
            None => break true,
        }
    };
    let dict = ctx.rete.dictionary();
    let restrict: Option<Vec<u32>> = exhausted.then(|| {
        let mut ids: Vec<u32> = head
            .iter()
            .filter_map(|r| match r[slot] {
                Some(Val::Id(n)) if n >= 0 => dict.node_as_subject_id(n as u32),
                _ => None,
            })
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    });
    let hits: Vec<Row> = guard::collect_held(iter(ctx, index, spec, restrict.as_deref()));
    let mut by_subject: HashMap<Val, Vec<usize>> = HashMap::new();
    for (i, h) in hits.iter().enumerate() {
        if let Some(v) = &h[slot] {
            by_subject.entry(v.clone()).or_default().push(i);
        }
    }
    let rows = head.into_iter().chain(left).flat_map(move |lr| {
        let found: Vec<Row> = match &lr[slot] {
            Some(v) => by_subject
                .get(v)
                .map(|ix| {
                    ix.iter()
                        .filter_map(|&i| merge_rows(&lr, &hits[i]))
                        .collect()
                })
                .unwrap_or_default(),
            None => Vec::new(),
        };
        found.into_iter()
    });
    Some(Box::new(rows))
}
