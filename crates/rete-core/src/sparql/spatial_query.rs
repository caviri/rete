//! Spatial magic properties (`fn#spatialIntersects`, `fn#spatialWithin`,
//! `fn#spatialNear`) and GeoSPARQL `FILTER` pushdown over `P_SPATIAL`
//! (`tag::SPATIAL`, `SPATIAL_LEAVES`, `SPATIAL_DATA`).
//!
//! ```sparql
//! (?s ?geom) <https://w3id.org/rete/fn#spatialIntersects> "POLYGON((...))"^^geo:wktLiteral
//! (?s ?geom) <https://w3id.org/rete/fn#spatialWithin> "POLYGON((...))"^^geo:wktLiteral
//! (?s ?geom ?dist) <https://w3id.org/rete/fn#spatialNear> ("POINT(2.35 48.85)"^^geo:wktLiteral 5000 20)
//! ```
//!
//! All spatial evaluations decode binary WKB directly from `SPATIAL_DATA` and
//! emit integer dictionary IDs into [`Row`], fetching zero unmatching WKT
//! dictionary chunks!

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use spargebra::term::{NamedNodePattern, TermPattern, TriplePattern as SpTriplePattern};

use super::eval::{certain_bound, eval_plan_iter, expr_has_exists, RowIter};
use super::{Builtin, ExistsCache, FExpr, Op, Plan, SparqlError};
use crate::bgp::{eval_bgp_rows, PatternTerm, ProbeJoin, ProbePlan, TriplePattern};
use crate::geo::{self, Geometry, Rel, Unit};
use crate::guard;
use crate::index::GraphIndex;
use crate::row::{merge_rows, Ctx, Row, Val};
use crate::spatial_index::{BBox, SpatialHit, SpatialIndex};
use crate::terms;

/// Magic property IRI for 2D R-tree intersection search.
pub const SPATIAL_INTERSECTS_IRI: &str = "https://w3id.org/rete/fn#spatialIntersects";
/// Magic property IRI for 2D R-tree containment (`?geom` within query shape).
pub const SPATIAL_WITHIN_IRI: &str = "https://w3id.org/rete/fn#spatialWithin";
/// Magic property IRI for great-circle haversine radius search in metres.
pub const SPATIAL_NEAR_IRI: &str = "https://w3id.org/rete/fn#spatialNear";

const RDF_FIRST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#first";
const RDF_REST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#rest";
const RDF_NIL: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#nil";
const XSD_STRING: &str = "http://www.w3.org/2001/XMLSchema#string";
const XSD_INTEGER: &str = "http://www.w3.org/2001/XMLSchema#integer";
const XSD_DECIMAL: &str = "http://www.w3.org/2001/XMLSchema#decimal";
const XSD_FLOAT: &str = "http://www.w3.org/2001/XMLSchema#float";
const XSD_DOUBLE: &str = "http://www.w3.org/2001/XMLSchema#double";

const RESTRICT_MAX_ROWS: usize = 4096;

/// Out-of-band error marker for `pending_error`.
pub(crate) const ERROR_MARK: &str = "\u{1}rete:spatial\u{1}";

/// Query target of a spatial magic property.
#[derive(Debug, Clone)]
pub enum SpatialOp {
    /// `fn#spatialIntersects` against a parsed WKT geometry.
    IntersectsGeom(Geometry),
    /// `fn#spatialIntersects` against a 2D bounding box.
    IntersectsBBox(BBox),
    /// `fn#spatialWithin` against a parsed WKT geometry.
    WithinGeom(Geometry),
    /// `fn#spatialWithin` against a 2D bounding box.
    WithinBBox(BBox),
    /// `fn#spatialNear` within `radius_m` metres of `point_or_geom`.
    Near {
        /// Query center geometry.
        geom: Geometry,
        /// Search radius in metres (`>= 0`).
        radius_m: f64,
    },
}

/// One lowered spatial magic-property pattern.
#[derive(Debug, Clone)]
pub struct SpatialQuerySpec {
    /// Matched subject: variable or constant IRI token.
    pub subject: PatternTerm,
    /// Optional variable bound to the matched geometry literal term.
    pub geom_var: Option<String>,
    /// Optional variable bound to the distance in metres (`fn#spatialNear` only).
    pub dist_var: Option<String>,
    /// Optional predicate IRI (`<http://...>`) restricting which triples match.
    pub prop: Option<String>,
    /// Spatial predicate and query envelope/geometry.
    pub op: SpatialOp,
    /// Optional result cap.
    pub limit: Option<usize>,
}

fn err(msg: impl std::fmt::Display) -> SparqlError {
    SparqlError::TextQuery(format!("rete:spatial: {msg}"))
}

pub(super) fn is_spatial_query_predicate(iri: &str) -> bool {
    matches!(
        iri,
        SPATIAL_INTERSECTS_IRI | SPATIAL_WITHIN_IRI | SPATIAL_NEAR_IRI
    )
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

fn wkt_or_string_of(t: &TermPattern) -> Option<String> {
    match t {
        TermPattern::Literal(l) => {
            let dt = l.datatype().as_str();
            if l.language().is_none() && (dt == XSD_STRING || dt == geo::GEO_WKT) {
                Some(l.value().to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn number_of(t: &TermPattern) -> Option<f64> {
    match t {
        TermPattern::Literal(l) => {
            let dt = l.datatype().as_str();
            if matches!(dt, XSD_INTEGER | XSD_DECIMAL | XSD_FLOAT | XSD_DOUBLE) {
                l.value().parse::<f64>().ok().filter(|v| v.is_finite())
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

/// Parse `"min_x, min_y, max_x, max_y"`, `"min_x min_y max_x max_y"`, or
/// `"BOX(min_x min_y, max_x max_y)"` into a [`BBox`].
fn parse_bbox_text(input: &str) -> Option<BBox> {
    let mut s = input.trim();
    if let Some(rest) = s
        .strip_prefix("BOX(")
        .or_else(|| s.strip_prefix("box("))
        .and_then(|r| r.strip_suffix(')'))
    {
        s = rest.trim();
    }
    let nums: Vec<f64> = s
        .split(|c: char| c == ',' || c.is_ascii_whitespace())
        .filter(|tok| !tok.is_empty())
        .map(|tok| tok.parse::<f64>().ok().filter(|v| v.is_finite()))
        .collect::<Option<Vec<_>>>()?;
    if nums.len() != 4 {
        return None;
    }
    let b = BBox {
        min_x: nums[0],
        min_y: nums[1],
        max_x: nums[2],
        max_y: nums[3],
    };
    b.is_valid().then_some(b)
}

enum ShapeOrBox {
    Geom(Geometry),
    Box(BBox),
}

fn parse_wkt_or_bbox(s: &str) -> Option<ShapeOrBox> {
    if let Some(g) = geo::parse_wkt(s) {
        if BBox::from_geometry(&g).is_some() {
            return Some(ShapeOrBox::Geom(g));
        }
    }
    parse_bbox_text(s).map(ShapeOrBox::Box)
}

pub(super) type Extracted = (Vec<SpatialQuerySpec>, Vec<SpTriplePattern>);

/// Extract `fn#spatialIntersects`, `fn#spatialWithin`, and `fn#spatialNear`
/// triples (and their RDF argument lists) from a BGP.
pub(super) fn extract(patterns: &[SpTriplePattern]) -> Result<Option<Extracted>, SparqlError> {
    fn pred_of(t: &SpTriplePattern) -> Option<&str> {
        match &t.predicate {
            NamedNodePattern::NamedNode(n) if is_spatial_query_predicate(n.as_str()) => {
                Some(n.as_str())
            }
            _ => None,
        }
    }
    if !patterns.iter().any(|t| pred_of(t).is_some()) {
        return Ok(None);
    }
    let mut consumed = vec![false; patterns.len()];
    let mut specs = Vec::new();

    for (i, tp) in patterns.iter().enumerate() {
        let Some(pred_iri) = pred_of(tp) else {
            continue;
        };
        let is_near = pred_iri == SPATIAL_NEAR_IRI;
        consumed[i] = true;

        let left: Vec<TermPattern> = match &tp.subject {
            TermPattern::BlankNode(_) => {
                read_list(&tp.subject, patterns, &mut consumed).map_err(err)?
            }
            t => vec![t.clone()],
        };
        let max_left = if is_near { 3 } else { 2 };
        if left.is_empty() || left.len() > max_left {
            return Err(err(format!(
                "the left side of <{pred_iri}> must have 1 to {max_left} elements"
            )));
        }
        let subject = match &left[0] {
            TermPattern::Variable(v) => PatternTerm::Var(v.as_str().to_string()),
            TermPattern::NamedNode(n) => PatternTerm::Const(n.to_string()),
            _ => return Err(err("the subject must be a variable or an IRI")),
        };
        let geom_var = match left.get(1) {
            None => None,
            Some(t) => {
                Some(var_of(t).ok_or_else(|| err("the geometry output must be a variable"))?)
            }
        };
        let dist_var = match left.get(2) {
            None => None,
            Some(t) => {
                Some(var_of(t).ok_or_else(|| err("the distance output must be a variable"))?)
            }
        };

        let mut names: Vec<String> = geom_var.iter().chain(&dist_var).cloned().collect();
        if let PatternTerm::Var(v) = &subject {
            names.push(v.clone());
        }
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        if sorted.len() != names.len() {
            return Err(err(
                "the output variables on the left side must be distinct",
            ));
        }

        let args: Vec<TermPattern> = match &tp.object {
            TermPattern::BlankNode(_) => {
                read_list(&tp.object, patterns, &mut consumed).map_err(err)?
            }
            t => vec![t.clone()],
        };
        let mut rest = args.as_slice();
        let mut prop = None;
        if let Some(TermPattern::NamedNode(n)) = rest.first() {
            prop = Some(n.to_string());
            rest = &rest[1..];
        }

        let (op, limit) = if is_near {
            let (pt_term, rad_term, lim_term) = match rest {
                [pt, rad] => (pt, rad, None),
                [pt, rad, lim] => (pt, rad, Some(lim)),
                _ => {
                    return Err(err(
                        "spatialNear expects (point_wkt radius_m [limit]) or (<pred> point_wkt radius_m [limit])",
                    ))
                }
            };
            let wkt = wkt_or_string_of(pt_term)
                .ok_or_else(|| err("spatialNear point must be a WKT literal"))?;
            let geom = geo::parse_wkt(&wkt)
                .filter(|g| BBox::from_geometry(g).is_some())
                .ok_or_else(|| err("spatialNear point is not valid non-empty WKT"))?;
            let radius_m = number_of(rad_term).filter(|&r| r >= 0.0).ok_or_else(|| {
                err("spatialNear radius_m must be a non-negative numeric literal")
            })?;
            let limit = match lim_term {
                Some(l) => Some(pos_usize_of(l, "limit").map_err(err)?),
                None => None,
            };
            (SpatialOp::Near { geom, radius_m }, limit)
        } else {
            let is_within = pred_iri == SPATIAL_WITHIN_IRI;
            // Accept `(wkt_or_bbox [limit])` OR `(min_x min_y max_x max_y [limit])`.
            if rest.len() == 4 || rest.len() == 5 {
                let nums: Option<Vec<f64>> = rest[..4].iter().map(number_of).collect();
                let nums =
                    nums.ok_or_else(|| err("4-argument bbox requires numeric coordinates"))?;
                let bb = BBox {
                    min_x: nums[0],
                    min_y: nums[1],
                    max_x: nums[2],
                    max_y: nums[3],
                };
                if !bb.is_valid() {
                    return Err(err("bounding box has min > max"));
                }
                let limit = match rest.get(4) {
                    Some(l) => Some(pos_usize_of(l, "limit").map_err(err)?),
                    None => None,
                };
                let op = if is_within {
                    SpatialOp::WithinBBox(bb)
                } else {
                    SpatialOp::IntersectsBBox(bb)
                };
                (op, limit)
            } else {
                let (shape_term, lim_term) = match rest {
                    [sh] => (sh, None),
                    [sh, lim] => (sh, Some(lim)),
                    _ => {
                        return Err(err(
                            "expected a WKT/bbox literal or ([<pred>] wkt_or_bbox [limit])",
                        ))
                    }
                };
                let raw = wkt_or_string_of(shape_term)
                    .ok_or_else(|| err("spatial shape must be a WKT or bbox literal"))?;
                let parsed = parse_wkt_or_bbox(&raw)
                    .ok_or_else(|| err("spatial shape is neither valid WKT nor a 2D bbox"))?;
                let limit = match lim_term {
                    Some(l) => Some(pos_usize_of(l, "limit").map_err(err)?),
                    None => None,
                };
                let op = match (is_within, parsed) {
                    (false, ShapeOrBox::Geom(g)) => SpatialOp::IntersectsGeom(g),
                    (false, ShapeOrBox::Box(b)) => SpatialOp::IntersectsBBox(b),
                    (true, ShapeOrBox::Geom(g)) => SpatialOp::WithinGeom(g),
                    (true, ShapeOrBox::Box(b)) => SpatialOp::WithinBBox(b),
                };
                (op, limit)
            }
        };

        specs.push(SpatialQuerySpec {
            subject,
            geom_var,
            dist_var,
            prop,
            op,
            limit,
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

fn check<'a>(ctx: &'a Ctx<'a>, index: &GraphIndex) -> Result<&'a SpatialIndex, String> {
    let rete = ctx.rete;
    if rete.has_delta() {
        return Err(
            "this is an edited view (a delta laid over the file) and the spatial index cannot see uncommitted edits"
                .into(),
        );
    }
    if !rete.has_spatial_index() {
        return Err(
            "this file has no spatial index; build one with `rete build --spatial-index`".into(),
        );
    }
    if !std::ptr::eq(index, rete.default_index()) {
        return Err(
            "the spatial index covers only the default graph, not named graphs or union views"
                .into(),
        );
    }
    rete.spatial_index()
        .ok_or_else(|| "the spatial index could not be read".into())
}

fn fail<'q>(ctx: &Ctx, msg: &str) -> RowIter<'q> {
    ctx.rete
        .record_service_error(&format!("{ERROR_MARK}rete:spatial: {msg}"));
    Box::new(std::iter::empty())
}

fn format_double(x: f64) -> String {
    let v = if x.is_finite() { x } else { 0.0 };
    format!("\"{v}\"^^<{XSD_DOUBLE}>")
}

/// Evaluate `spec` over `index`, optionally restricting to sorted `restrict` subject IDs.
pub(super) fn iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    spec: &'q SpatialQuerySpec,
    restrict: Option<&[u32]>,
) -> RowIter<'q> {
    let si = match check(ctx, index) {
        Ok(si) => si,
        Err(e) => return fail(ctx, &e),
    };
    if guard::check() {
        return Box::new(std::iter::empty());
    }
    let dict = ctx.rete.dictionary();
    let pred_filter = match &spec.prop {
        Some(p) => match dict.predicate_id(p) {
            Some(id) => Some(id),
            None => return Box::new(std::iter::empty()),
        },
        None => None,
    };

    let const_subj = match &spec.subject {
        PatternTerm::Const(c) => match dict.subject_id(c) {
            Some(sid) => {
                if let Some(allowed) = restrict {
                    if allowed.binary_search(&sid).is_err() {
                        return Box::new(std::iter::empty());
                    }
                }
                Some(sid)
            }
            None => return Box::new(std::iter::empty()),
        },
        PatternTerm::Var(_) => None,
    };
    if restrict.is_some_and(<[u32]>::is_empty) {
        return Box::new(std::iter::empty());
    }

    let mut hits: Vec<SpatialHit> = match &spec.op {
        SpatialOp::IntersectsGeom(g) => {
            si.query_relation(Rel::Intersects, true, g, const_subj, pred_filter, None)
        }
        SpatialOp::WithinGeom(g) => {
            si.query_relation(Rel::Within, true, g, const_subj, pred_filter, None)
        }
        SpatialOp::IntersectsBBox(bb) => si.query_bbox(*bb, false, const_subj, pred_filter, None),
        SpatialOp::WithinBBox(bb) => si.query_bbox(*bb, true, const_subj, pred_filter, None),
        SpatialOp::Near { geom, radius_m } => si.query_distance(
            geom,
            Unit::Metre,
            *radius_m,
            true,
            const_subj,
            pred_filter,
            None,
        ),
    };

    if let Some(allowed) = restrict {
        hits.retain(|h| allowed.binary_search(&h.subj_id).is_ok());
    }

    let is_near = matches!(spec.op, SpatialOp::Near { .. });
    if is_near {
        hits.sort_by(|a, b| {
            let da = a.distance.unwrap_or(f64::INFINITY);
            let db = b.distance.unwrap_or(f64::INFINITY);
            da.total_cmp(&db).then_with(|| {
                (a.subj_id, a.pred_id, a.obj_id).cmp(&(b.subj_id, b.pred_id, b.obj_id))
            })
        });
    } else {
        hits.sort_unstable_by_key(|h| (h.subj_id, h.pred_id, h.obj_id));
    }

    if spec.geom_var.is_none() {
        let mut seen = HashSet::with_capacity(hits.len());
        hits.retain(|h| seen.insert(h.subj_id));
    } else if spec.prop.is_none() {
        let mut seen = HashSet::with_capacity(hits.len());
        hits.retain(|h| seen.insert((h.subj_id, h.obj_id)));
    }
    if let Some(lim) = spec.limit {
        hits.truncate(lim);
    }

    let subj_slot = match &spec.subject {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };
    let geom_slot = spec.geom_var.as_ref().and_then(|v| ctx.slots.slot(v));
    let dist_slot = spec.dist_var.as_ref().and_then(|v| ctx.slots.slot(v));

    let mut rows = Vec::with_capacity(hits.len());
    for h in hits {
        let mut r = ctx.slots.empty_row();
        if let Some(s) = subj_slot {
            r[s] = Some(Val::Id(i64::from(dict.subject_node(h.subj_id))));
        }
        if let Some(g) = geom_slot {
            r[g] = Some(Val::Id(i64::from(dict.object_node(h.obj_id))));
        }
        if let Some(d) = dist_slot {
            let dist = h.distance.unwrap_or(0.0);
            r[d] = Some(Val::Str(Arc::from(format_double(dist).as_str())));
        }
        rows.push(r);
    }
    Box::new(rows.into_iter())
}

/// Evaluate `l ⋈ Plan::SpatialQuery(spec)` when `l` certainly binds `?s`.
pub(super) fn join_bound<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    spec: &'q SpatialQuerySpec,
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

// ---------------------------------------------------------------------------
// GeoSPARQL FILTER Pushdown (`geof:sfIntersects`, `sfWithin`, `sfContains`,
// `sfEquals`, and `geof:distance < / <= R`)
// ---------------------------------------------------------------------------

enum SpatialConjunct {
    Relation {
        geom_var: String,
        rel: Rel,
        var_on_left: bool,
        const_geom: Geometry,
    },
    Distance {
        geom_var: String,
        const_geom: Geometry,
        unit: Unit,
        max_dist: f64,
        inclusive: bool,
    },
}

impl SpatialConjunct {
    fn geom_var(&self) -> &str {
        match self {
            SpatialConjunct::Relation { geom_var, .. }
            | SpatialConjunct::Distance { geom_var, .. } => geom_var,
        }
    }
}

fn is_ground(e: &FExpr) -> bool {
    match e {
        FExpr::Var(_) | FExpr::Bound(_) | FExpr::Exists(_) => false,
        FExpr::Const(_) => true,
        FExpr::Arith(_, a, b)
        | FExpr::SameTerm(a, b)
        | FExpr::Compare(_, a, b)
        | FExpr::And(a, b)
        | FExpr::Or(a, b) => is_ground(a) && is_ground(b),
        FExpr::Not(a) => is_ground(a),
        FExpr::If(c, t, f) => is_ground(c) && is_ground(t) && is_ground(f),
        FExpr::In(x, list) => is_ground(x) && list.iter().all(is_ground),
        FExpr::Func(b, args) => {
            !matches!(
                b,
                Builtin::Rand | Builtin::Uuid | Builtin::StrUuid | Builtin::BNode
            ) && args.iter().all(is_ground)
        }
        FExpr::Coalesce(args) => args.iter().all(is_ground),
    }
}

fn eval_ground(ctx: &Ctx, index: &GraphIndex, e: &FExpr) -> Option<Arc<str>> {
    if !is_ground(e) {
        return None;
    }
    e.value_in(ctx, index, &ctx.slots.empty_row(), &mut ExistsCache::new())
}

fn parse_wkt_token_nonempty(token: &str) -> Option<Geometry> {
    if !token.starts_with('"') {
        return None;
    }
    match terms::literal_datatype(token).as_deref() {
        Some(geo::GEO_WKT) | Some(XSD_STRING) | None => {}
        Some(_) => return None,
    }
    let g = geo::parse_wkt(&terms::lexical(token))?;
    // Non-empty bbox ensures `POINT EMPTY` edge cases fall back to scan_filter.
    BBox::from_geometry(&g)?;
    Some(g)
}

fn parse_unit_token(token: &str) -> Option<Unit> {
    match terms::iri_content(token)? {
        geo::UOM_METRE => Some(Unit::Metre),
        geo::UOM_DEGREE => Some(Unit::Degree),
        _ => None,
    }
}

fn parse_numeric_token(token: &str) -> Option<f64> {
    let dt = terms::literal_datatype(token)?;
    let local = dt.strip_prefix("http://www.w3.org/2001/XMLSchema#")?;
    let ok_type = matches!(
        local,
        "integer"
            | "decimal"
            | "float"
            | "double"
            | "nonPositiveInteger"
            | "negativeInteger"
            | "long"
            | "int"
            | "short"
            | "byte"
            | "nonNegativeInteger"
            | "unsignedLong"
            | "unsignedInt"
            | "unsignedShort"
            | "unsignedByte"
            | "positiveInteger"
    );
    if !ok_type {
        return None;
    }
    let val = terms::lexical(token).trim().parse::<f64>().ok()?;
    val.is_finite().then_some(val)
}

fn parse_spatial_conjunct(ctx: &Ctx, index: &GraphIndex, e: &FExpr) -> Option<SpatialConjunct> {
    match e {
        FExpr::Func(
            f @ (Builtin::GeoSfIntersects
            | Builtin::GeoSfWithin
            | Builtin::GeoSfContains
            | Builtin::GeoSfEquals),
            args,
        ) if args.len() == 2 => {
            let rel = match f {
                Builtin::GeoSfContains => Rel::Contains,
                Builtin::GeoSfWithin => Rel::Within,
                Builtin::GeoSfIntersects => Rel::Intersects,
                Builtin::GeoSfEquals => Rel::Equals,
                _ => return None,
            };
            match (&args[0], &args[1]) {
                (FExpr::Var(v), other) if is_ground(other) => {
                    let tok = eval_ground(ctx, index, other)?;
                    let const_geom = parse_wkt_token_nonempty(&tok)?;
                    Some(SpatialConjunct::Relation {
                        geom_var: v.clone(),
                        rel,
                        var_on_left: true,
                        const_geom,
                    })
                }
                (other, FExpr::Var(v)) if is_ground(other) => {
                    let tok = eval_ground(ctx, index, other)?;
                    let const_geom = parse_wkt_token_nonempty(&tok)?;
                    Some(SpatialConjunct::Relation {
                        geom_var: v.clone(),
                        rel,
                        var_on_left: false,
                        const_geom,
                    })
                }
                _ => None,
            }
        }
        FExpr::Compare(op, lhs, rhs) => {
            let (dist_expr, bound_expr, inclusive) = match op {
                Op::Lt => (&**lhs, &**rhs, false),
                Op::Le => (&**lhs, &**rhs, true),
                Op::Gt => (&**rhs, &**lhs, false),
                Op::Ge => (&**rhs, &**lhs, true),
                _ => return None,
            };
            let FExpr::Func(Builtin::GeoDistance, args) = dist_expr else {
                return None;
            };
            if args.len() != 3 || !is_ground(bound_expr) || !is_ground(&args[2]) {
                return None;
            }
            let max_dist = parse_numeric_token(&eval_ground(ctx, index, bound_expr)?)?;
            let unit = parse_unit_token(&eval_ground(ctx, index, &args[2])?)?;
            let (geom_var, const_expr) = match (&args[0], &args[1]) {
                (FExpr::Var(v), c) if is_ground(c) => (v.clone(), c),
                (c, FExpr::Var(v)) if is_ground(c) => (v.clone(), c),
                _ => return None,
            };
            let const_geom = parse_wkt_token_nonempty(&eval_ground(ctx, index, const_expr)?)?;
            Some(SpatialConjunct::Distance {
                geom_var,
                const_geom,
                unit,
                max_dist,
                inclusive,
            })
        }
        _ => None,
    }
}

fn flatten_and<'e>(e: &'e FExpr, out: &mut Vec<&'e FExpr>) {
    match e {
        FExpr::And(a, b) => {
            flatten_and(a, out);
            flatten_and(b, out);
        }
        other => out.push(other),
    }
}

fn combine_remaining(parts: &[&FExpr], skip_idx: usize) -> Option<FExpr> {
    parts
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != skip_idx)
        .map(|(_, &e)| e.clone())
        .reduce(|a, b| FExpr::And(Box::new(a), Box::new(b)))
}

/// Evaluate a single BGP where `patterns[pat_idx]` has object `Var(geom_var)`
/// driven directly from `SpatialIndex`, joining any remaining patterns in the
/// BGP via integer-ID `ProbePlan` (or hash-merge for disconnected components).
fn eval_spatial_seeded_bgp<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    si: &SpatialIndex,
    patterns: &[TriplePattern],
    pat_idx: usize,
    conj: &SpatialConjunct,
) -> Option<RowIter<'q>> {
    let tp = &patterns[pat_idx];
    let dict = ctx.rete.dictionary();

    let subj_filter = match &tp.s {
        PatternTerm::Const(c) => match dict.subject_id(c) {
            Some(id) => Some(id),
            None => return Some(Box::new(std::iter::empty())),
        },
        PatternTerm::Var(_) => None,
    };
    let pred_filter = match &tp.p {
        PatternTerm::Const(c) => match dict.predicate_id(c) {
            Some(id) => Some(id),
            None => return Some(Box::new(std::iter::empty())),
        },
        PatternTerm::Var(_) => None,
    };

    let hits = match conj {
        SpatialConjunct::Relation {
            rel,
            var_on_left,
            const_geom,
            ..
        } => si.query_relation(
            *rel,
            *var_on_left,
            const_geom,
            subj_filter,
            pred_filter,
            None,
        ),
        SpatialConjunct::Distance {
            const_geom,
            unit,
            max_dist,
            inclusive,
            ..
        } => si.query_distance(
            const_geom,
            *unit,
            *max_dist,
            *inclusive,
            subj_filter,
            pred_filter,
            None,
        ),
    };

    if hits.is_empty() {
        return Some(Box::new(std::iter::empty()));
    }

    let s_slot = match &tp.s {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };
    let p_slot = match &tp.p {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };
    let o_slot = match &tp.o {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };

    let mut seed_rows = Vec::with_capacity(hits.len());
    for h in hits {
        if guard::check() {
            break;
        }
        let s_val = Val::Id(i64::from(dict.subject_node(h.subj_id)));
        let o_val = Val::Id(i64::from(dict.object_node(h.obj_id)));
        let mut row = ctx.slots.empty_row();
        if let Some(si_slot) = s_slot {
            row[si_slot] = Some(s_val);
        }
        if let Some(pi_slot) = p_slot {
            let pv = Val::Id(ctx.resolver.canon_id(-(i64::from(h.pred_id) + 1)));
            if let Some(existing) = &row[pi_slot] {
                if existing != &pv {
                    continue;
                }
            }
            row[pi_slot] = Some(pv);
        }
        if let Some(oi_slot) = o_slot {
            if let Some(existing) = &row[oi_slot] {
                if existing != &o_val {
                    continue;
                }
            }
            row[oi_slot] = Some(o_val);
        }
        seed_rows.push(row);
    }

    if patterns.len() == 1 {
        return Some(Box::new(seed_rows.into_iter()));
    }

    let mut remaining: Vec<TriplePattern> = patterns
        .iter()
        .enumerate()
        .filter(|&(i, _)| i != pat_idx)
        .map(|(_, p)| p.clone())
        .collect();

    // Partition remaining patterns into the connected component reachable from
    // `tp`'s bound variables and any disconnected Cartesian patterns.
    let mut bound_vars: HashSet<String> = HashSet::new();
    for term in [&tp.s, &tp.p, &tp.o] {
        if let PatternTerm::Var(v) = term {
            bound_vars.insert(v.clone());
        }
    }
    let mut connected = Vec::new();
    loop {
        let mut progressed = false;
        let mut rest = Vec::new();
        for p in remaining {
            let touches = [&p.s, &p.p, &p.o]
                .into_iter()
                .any(|t| matches!(t, PatternTerm::Var(v) if bound_vars.contains(v)));
            if touches {
                for t in [&p.s, &p.p, &p.o] {
                    if let PatternTerm::Var(v) = t {
                        bound_vars.insert(v.clone());
                    }
                }
                connected.push(p);
                progressed = true;
            } else {
                rest.push(p);
            }
        }
        remaining = rest;
        if !progressed {
            break;
        }
    }

    let mut rows = seed_rows;
    if !connected.is_empty() {
        let mut mask = vec![false; ctx.slots.len()];
        for term in [&tp.s, &tp.p, &tp.o] {
            if let PatternTerm::Var(v) = term {
                if let Some(sl) = ctx.slots.slot(v) {
                    mask[sl] = true;
                }
            }
        }
        let Some(probe_plan) = ProbePlan::new(ctx, index, &connected, &mask) else {
            return Some(Box::new(std::iter::empty()));
        };
        let windowed =
            crate::bgp::plan_windowed(ctx, index, &probe_plan, Box::new(rows.into_iter()));
        let mut joined = Vec::new();
        for seed in windowed {
            if guard::check() {
                break;
            }
            joined.extend(ProbeJoin::from_plan(ctx, index, &probe_plan, seed));
            if guard::rows_held(joined.len()) {
                break;
            }
        }
        rows = joined;
    }

    if !remaining.is_empty() && !rows.is_empty() {
        let cart = eval_bgp_rows(ctx, index, &remaining);
        if cart.is_empty() {
            return Some(Box::new(std::iter::empty()));
        }
        let mut prod = Vec::with_capacity(rows.len().saturating_mul(cart.len()));
        for r in &rows {
            for c in &cart {
                if let Some(m) = merge_rows(r, c) {
                    prod.push(m);
                }
            }
        }
        rows = prod;
    }

    Some(Box::new(rows.into_iter()))
}

fn find_bgp_pattern_idx(patterns: &[TriplePattern], geom_var: &str) -> Option<usize> {
    patterns
        .iter()
        .position(|p| matches!(&p.o, PatternTerm::Var(v) if v == geom_var))
}

fn eval_spatial_on_plan<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    si: &SpatialIndex,
    plan: &'q Plan,
    conj: &SpatialConjunct,
) -> Option<RowIter<'q>> {
    match plan {
        Plan::Bgp(patterns) => {
            let pat_idx = find_bgp_pattern_idx(patterns, conj.geom_var())?;
            eval_spatial_seeded_bgp(ctx, index, si, patterns, pat_idx, conj)
        }
        Plan::Join(l, r) => {
            if let Some(left_rows) = eval_spatial_on_plan(ctx, index, nf, si, l, conj) {
                let left_vec: Vec<Row> = guard::collect_held(left_rows);
                if left_vec.is_empty() {
                    return Some(Box::new(std::iter::empty()));
                }
                if let Plan::Bgp(r_pats) = &**r {
                    if !r_pats.is_empty() {
                        let lcert = certain_bound(ctx, l, ctx.slots.len());
                        let shares = r_pats.iter().any(|p| {
                            [&p.s, &p.p, &p.o].into_iter().any(|t| match t {
                                PatternTerm::Var(v) => ctx.slots.slot(v).is_some_and(|s| lcert[s]),
                                _ => false,
                            })
                        });
                        if shares {
                            let Some(pp) = ProbePlan::new(ctx, index, r_pats, &lcert) else {
                                return Some(Box::new(std::iter::empty()));
                            };
                            let win = crate::bgp::plan_windowed(
                                ctx,
                                index,
                                &pp,
                                Box::new(left_vec.into_iter()),
                            );
                            let mut out = Vec::new();
                            for row in win {
                                if guard::check() {
                                    break;
                                }
                                out.extend(ProbeJoin::from_plan(ctx, index, &pp, row));
                            }
                            return Some(Box::new(out.into_iter()));
                        }
                    }
                }
                let right_vec: Vec<Row> = guard::collect_held(eval_plan_iter(ctx, index, nf, r));
                let mut out = Vec::new();
                for lr in &left_vec {
                    for rr in &right_vec {
                        if let Some(m) = merge_rows(lr, rr) {
                            out.push(m);
                        }
                    }
                }
                Some(Box::new(out.into_iter()))
            } else if let Some(right_rows) = eval_spatial_on_plan(ctx, index, nf, si, r, conj) {
                let right_vec: Vec<Row> = guard::collect_held(right_rows);
                if right_vec.is_empty() {
                    return Some(Box::new(std::iter::empty()));
                }
                if let Plan::Bgp(l_pats) = &**l {
                    if !l_pats.is_empty() {
                        let rcert = certain_bound(ctx, r, ctx.slots.len());
                        let shares = l_pats.iter().any(|p| {
                            [&p.s, &p.p, &p.o].into_iter().any(|t| match t {
                                PatternTerm::Var(v) => ctx.slots.slot(v).is_some_and(|s| rcert[s]),
                                _ => false,
                            })
                        });
                        if shares {
                            let Some(pp) = ProbePlan::new(ctx, index, l_pats, &rcert) else {
                                return Some(Box::new(std::iter::empty()));
                            };
                            let win = crate::bgp::plan_windowed(
                                ctx,
                                index,
                                &pp,
                                Box::new(right_vec.into_iter()),
                            );
                            let mut out = Vec::new();
                            for row in win {
                                if guard::check() {
                                    break;
                                }
                                out.extend(ProbeJoin::from_plan(ctx, index, &pp, row));
                            }
                            return Some(Box::new(out.into_iter()));
                        }
                    }
                }
                let left_vec: Vec<Row> = guard::collect_held(eval_plan_iter(ctx, index, nf, l));
                let mut out = Vec::new();
                for lr in &left_vec {
                    for rr in &right_vec {
                        if let Some(m) = merge_rows(lr, rr) {
                            out.push(m);
                        }
                    }
                }
                Some(Box::new(out.into_iter()))
            } else {
                None
            }
        }
        Plan::LeftJoin(l, r, cond) => {
            let left_rows = eval_spatial_on_plan(ctx, index, nf, si, l, conj)?;
            let left_vec: Vec<Row> = guard::collect_held(left_rows);
            if left_vec.is_empty() {
                return Some(Box::new(std::iter::empty()));
            }
            let right_vec: Vec<Row> = guard::collect_held(eval_plan_iter(ctx, index, nf, r));
            let mut cache = ExistsCache::new();
            let mut out = Vec::new();
            for lr in left_vec {
                let mut matched = false;
                for rr in &right_vec {
                    if let Some(m) = merge_rows(&lr, rr) {
                        if cond
                            .as_ref()
                            .is_none_or(|c| c.boolean(ctx, index, &m, &mut cache))
                        {
                            matched = true;
                            out.push(m);
                        }
                    }
                }
                if !matched {
                    out.push(lr);
                }
            }
            Some(Box::new(out.into_iter()))
        }
        _ => None,
    }
}

/// Attempt to push a GeoSPARQL `FILTER` (`geof:sfIntersects`, `geof:sfWithin`,
/// `geof:sfContains`, `geof:sfEquals`, or `geof:distance < / <= R`) down into
/// the file's `P_SPATIAL` R-tree index.
pub(super) fn filter_pushdown<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: &'q FExpr,
    inner: &'q Plan,
) -> Option<RowIter<'q>> {
    if !ctx.rete.has_spatial_index()
        || ctx.rete.has_delta()
        || !std::ptr::eq(index, ctx.rete.default_index())
        || ctx.shard.active()
    {
        return None;
    }

    if let Plan::Union(l, r) = inner {
        let left = filter_pushdown(ctx, index, nf, expr, l);
        let right = filter_pushdown(ctx, index, nf, expr, r);
        if left.is_none() && right.is_none() {
            return None;
        }
        let left = left.unwrap_or_else(|| {
            let mut cache = ExistsCache::new();
            Box::new(
                eval_plan_iter(ctx, index, nf, l)
                    .filter(move |b| expr.boolean(ctx, index, b, &mut cache)),
            )
        });
        let right = right.unwrap_or_else(|| {
            let mut cache = ExistsCache::new();
            Box::new(
                eval_plan_iter(ctx, index, nf, r)
                    .filter(move |b| expr.boolean(ctx, index, b, &mut cache)),
            )
        });
        return Some(Box::new(left.chain(right)));
    }

    if let Plan::Filter(inner_expr, sub) = inner {
        if !expr_has_exists(expr) && !expr_has_exists(inner_expr) {
            let combined = FExpr::And(Box::new(expr.clone()), Box::new(inner_expr.clone()));
            return filter_pushdown_owned(ctx, index, nf, combined, sub);
        }
    }

    let si = ctx.rete.spatial_index()?;
    let mut parts = Vec::new();
    flatten_and(expr, &mut parts);
    for (idx, &part) in parts.iter().enumerate() {
        let Some(conj) = parse_spatial_conjunct(ctx, index, part) else {
            continue;
        };
        if let Some(rows) = eval_spatial_on_plan(ctx, index, nf, si, inner, &conj) {
            return match combine_remaining(&parts, idx) {
                None => Some(rows),
                Some(rem) => {
                    let mut cache = ExistsCache::new();
                    Some(Box::new(
                        rows.filter(move |b| rem.boolean(ctx, index, b, &mut cache)),
                    ))
                }
            };
        }
    }
    None
}

fn filter_pushdown_owned<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    expr: FExpr,
    inner: &'q Plan,
) -> Option<RowIter<'q>> {
    let si = ctx.rete.spatial_index()?;
    let mut parts = Vec::new();
    flatten_and(&expr, &mut parts);
    for (idx, &part) in parts.iter().enumerate() {
        let Some(conj) = parse_spatial_conjunct(ctx, index, part) else {
            continue;
        };
        if let Some(rows) = eval_spatial_on_plan(ctx, index, nf, si, inner, &conj) {
            return match combine_remaining(&parts, idx) {
                None => Some(rows),
                Some(rem) => {
                    let mut cache = ExistsCache::new();
                    Some(Box::new(
                        rows.filter(move |b| rem.boolean(ctx, index, b, &mut cache)),
                    ))
                }
            };
        }
    }
    None
}
