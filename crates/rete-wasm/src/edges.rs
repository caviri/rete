//! The graph as integers, for the browser and Node: the binding of
//! `rete_core::edges`.
//!
//! Every array leaves wasm as a fresh `Uint32Array` (a copy made by
//! wasm-bindgen), never a view of wasm memory: a view would be invalidated the
//! next time the module's memory grows, which any further query can do. Options
//! come in as a JSON object, as the rest of this crate takes them:
//!
//! ```json
//! { "predicates": ["http://ex/knows"], "graph": ["http://ex/g"], "union": false,
//!   "withPredicate": false, "ids": "dense", "direction": "out", "simple": false,
//!   "nulls": "error", "vars": ["s", "o"] }
//! ```
//!
//! Budgets (`QueryLimits`) go in a `"limits"` member of the options, the same
//! object a query takes (`maxRowsHeld`, `maxFetchBytes`, `timeoutMs`,
//! `maxResultRows`: see `limits.rs`); a call that passes one throws a
//! `BudgetExceededError`. `max_edges` of a chunk is the memory bound.

use std::rc::Rc;

use rete_core::edges::{
    self, Csr, CsrOpts, Direction, EdgeCursor, EdgeSpec, GraphScope, IdSpace, NodeSet, Nulls,
};
use rete_core::{QueryOpts, Rete};
use wasm_bindgen::prelude::*;

/// The options of a call, parsed from the JSON object.
pub(crate) struct Opts {
    pub spec: EdgeSpec,
    pub dense: bool,
    pub direction: Direction,
    pub simple: bool,
    pub nulls: Nulls,
    pub vars: Vec<String>,
    pub union: bool,
    pub reason: bool,
}

fn strings(v: &serde_json::Value, key: &str) -> Result<Vec<String>, String> {
    match v.get(key) {
        None | Some(serde_json::Value::Null) => Ok(Vec::new()),
        Some(serde_json::Value::String(s)) => Ok(vec![s.clone()]),
        Some(serde_json::Value::Array(a)) => a
            .iter()
            .map(|x| {
                x.as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| format!("`{key}` must hold strings"))
            })
            .collect(),
        Some(_) => Err(format!("`{key}` must be a string or an array of strings")),
    }
}

pub(crate) fn parse(json: &str) -> Result<Opts, String> {
    let v: serde_json::Value = if json.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(json).map_err(|e| format!("options are not JSON: {e}"))?
    };
    let flag = |k: &str| v.get(k).and_then(|x| x.as_bool()).unwrap_or(false);
    let text = |k: &str, default: &'static str| -> String {
        v.get(k)
            .and_then(|x| x.as_str())
            .unwrap_or(default)
            .to_string()
    };
    let graphs = strings(&v, "graph")?;
    let union = flag("union");
    if !graphs.is_empty() && union {
        return Err("`graph` and `union` are two ways to say which graph".into());
    }
    let dense = match text("ids", "dense").as_str() {
        "dense" => true,
        "dictionary" => false,
        o => {
            return Err(format!(
                "ids must be \"dense\" or \"dictionary\", not {o:?}"
            ))
        }
    };
    let direction = match text("direction", "out").as_str() {
        "out" => Direction::Out,
        "in" => Direction::In,
        o => return Err(format!("direction must be \"out\" or \"in\", not {o:?}")),
    };
    let nulls = match text("nulls", "error").as_str() {
        "error" => Nulls::Error,
        "keep" => Nulls::Keep,
        "drop" => Nulls::Drop,
        o => {
            return Err(format!(
                "nulls must be \"error\", \"keep\" or \"drop\", not {o:?}"
            ))
        }
    };
    Ok(Opts {
        spec: EdgeSpec {
            predicates: strings(&v, "predicates")?,
            graph: if !graphs.is_empty() {
                GraphScope::Named(graphs)
            } else if union {
                GraphScope::Union
            } else {
                GraphScope::Default
            },
            with_predicate: flag("withPredicate"),
            limits: match v.get("limits") {
                None | Some(serde_json::Value::Null) => Default::default(),
                Some(l) => crate::limits::from_value(l)?,
            },
        },
        dense,
        direction,
        simple: flag("simple"),
        nulls,
        vars: strings(&v, "vars")?,
        union,
        reason: flag("reason"),
    })
}

fn ids(dense: bool) -> IdSpace {
    if dense {
        IdSpace::Dense
    } else {
        IdSpace::Dictionary
    }
}

fn js(e: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&e.to_string())
}

/// An engine error as the exception a call throws: a spent budget is the
/// `BudgetExceededError` a query throws, the rest a message.
fn edge_err(e: edges::EdgeError) -> JsValue {
    match e {
        edges::EdgeError::Budget(b) => crate::limits::budget_error(&b),
        e => js(e),
    }
}

/// Edge columns. Each getter returns a new `Uint32Array`.
#[wasm_bindgen]
pub struct EdgeArrays {
    src: Vec<u32>,
    dst: Vec<u32>,
    pred: Option<Vec<u32>>,
    nodes: Option<Vec<u32>>,
    node_count: u32,
    missing: Vec<String>,
    sorted: bool,
}

#[wasm_bindgen]
impl EdgeArrays {
    /// Source node of each edge.
    pub fn src(&self) -> Vec<u32> {
        self.src.clone()
    }

    /// Target node of each edge.
    pub fn dst(&self) -> Vec<u32> {
        self.dst.clone()
    }

    /// Predicate id of each edge (`undefined` unless `withPredicate`).
    pub fn pred(&self) -> Option<Vec<u32>> {
        self.pred.clone()
    }

    /// Dense numbering: the file's node id of each dense id (`undefined` for
    /// `ids: "dictionary"`).
    pub fn nodes(&self) -> Option<Vec<u32>> {
        self.nodes.clone()
    }

    /// How many edges.
    pub fn len(&self) -> usize {
        self.src.len()
    }

    /// Are there no edges?
    pub fn is_empty(&self) -> bool {
        self.src.is_empty()
    }

    /// How many nodes the ids range over.
    pub fn node_count(&self) -> u32 {
        self.node_count
    }

    /// JSON `{"missingPredicates":[…],"sortedBySource":bool}`.
    pub fn meta(&self) -> String {
        serde_json::json!({"missingPredicates": self.missing, "sortedBySource": self.sorted})
            .to_string()
    }
}

/// A chunked read of the edges.
#[wasm_bindgen]
pub struct EdgeStream {
    rete: Rc<Rete>,
    cursor: EdgeCursor,
    set: Option<NodeSet>,
    with_predicate: bool,
}

#[wasm_bindgen]
impl EdgeStream {
    /// The next chunk of at least `max_edges` edges, `undefined` at the end.
    pub fn next_chunk(&mut self, max_edges: usize) -> Result<Option<EdgeArrays>, JsValue> {
        self.rete.reset_load_failures();
        let Some(mut c) = self
            .cursor
            .next_chunk(&self.rete, max_edges)
            .map_err(edge_err)?
        else {
            return Ok(None);
        };
        if let Some(set) = &self.set {
            for v in c.src.iter_mut().chain(c.dst.iter_mut()) {
                *v = set
                    .rank(*v)
                    .ok_or_else(|| js("an edge has a node the first pass did not see"))?;
            }
        }
        Ok(Some(EdgeArrays {
            node_count: self.node_count(),
            src: c.src,
            dst: c.dst,
            pred: self.with_predicate.then_some(c.pred),
            nodes: None,
            missing: Vec::new(),
            sorted: false,
        }))
    }

    /// Dense numbering: the file's node id of each dense id.
    pub fn nodes(&self) -> Option<Vec<u32>> {
        self.set.as_ref().map(|s| s.nodes())
    }

    /// How many nodes the ids range over.
    pub fn node_count(&self) -> u32 {
        match &self.set {
            Some(s) => s.len(),
            None => self.cursor.node_universe(),
        }
    }

    /// JSON `{"missingPredicates":[…]}`.
    pub fn meta(&self) -> String {
        serde_json::json!({"missingPredicates": self.cursor.missing_predicates()}).to_string()
    }
}

/// A CSR. `indptr` is a `Uint32Array` (a wasm32 module cannot hold more than
/// 2^32 edges); the call fails if the graph has more.
#[wasm_bindgen]
pub struct CsrArrays {
    csr: Csr,
}

#[wasm_bindgen]
impl CsrArrays {
    /// `node_count + 1` row offsets.
    pub fn indptr(&self) -> Result<Vec<u32>, JsValue> {
        self.csr
            .indptr
            .iter()
            .map(|&o| u32::try_from(o).map_err(|_| js("more edges than a Uint32Array can count")))
            .collect()
    }

    /// The other end of each edge, grouped by row.
    pub fn indices(&self) -> Vec<u32> {
        self.csr.indices.clone()
    }

    /// Dense numbering: the file's node id of each dense id.
    pub fn nodes(&self) -> Option<Vec<u32>> {
        (self.csr.ids == IdSpace::Dense).then(|| self.csr.nodes.clone())
    }

    /// How many nodes (rows).
    pub fn node_count(&self) -> u32 {
        self.csr.node_count
    }

    /// Did the index give the rows in order, with no scatter?
    pub fn rows_in_index_order(&self) -> bool {
        self.csr.rows_in_index_order
    }

    /// The same graph with the rows the other way round, from memory.
    pub fn transpose(&self) -> CsrArrays {
        CsrArrays {
            csr: self.csr.transpose(),
        }
    }

    /// JSON `{"direction":"out"|"in","missingPredicates":[…]}`.
    pub fn meta(&self) -> String {
        serde_json::json!({
            "direction": match self.csr.direction { Direction::Out => "out", Direction::In => "in" },
            "missingPredicates": self.csr.missing_predicates,
        })
        .to_string()
    }
}

/// The columns of a SELECT as node ids.
#[wasm_bindgen]
pub struct QueryColumns {
    r: edges::QueryEdges,
}

#[wasm_bindgen]
impl QueryColumns {
    /// The variables, a JSON array.
    pub fn vars(&self) -> String {
        serde_json::to_string(&self.r.vars).unwrap_or_else(|_| "[]".into())
    }

    /// Column `i`, in the order of `vars()`.
    pub fn column(&self, i: usize) -> Result<Vec<u32>, JsValue> {
        self.r
            .columns
            .get(i)
            .cloned()
            .ok_or_else(|| js("no such column"))
    }

    /// Dense numbering: the file's node id of each dense id.
    pub fn nodes(&self) -> Option<Vec<u32>> {
        (self.r.ids == IdSpace::Dense).then(|| self.r.nodes.clone())
    }

    /// How many nodes the ids range over.
    pub fn node_count(&self) -> u32 {
        self.r.node_count
    }

    /// Rows the query had.
    pub fn query_rows(&self) -> usize {
        self.r.query_rows
    }

    /// Null cells kept, or rows dropped.
    pub fn nulls(&self) -> usize {
        self.r.nulls
    }
}

pub(crate) fn edge_arrays(rete: &Rete, opts_json: &str) -> Result<EdgeArrays, JsValue> {
    let o = parse(opts_json).map_err(js)?;
    let e = edges::edges(rete, &o.spec, ids(o.dense)).map_err(edge_err)?;
    Ok(EdgeArrays {
        pred: o.spec.with_predicate.then_some(e.pred),
        nodes: o.dense.then_some(e.nodes),
        node_count: e.node_count,
        missing: e.missing_predicates,
        sorted: e.sorted_by_source,
        src: e.src,
        dst: e.dst,
    })
}

pub(crate) fn edge_stream(rete: &Rc<Rete>, opts_json: &str) -> Result<EdgeStream, JsValue> {
    let o = parse(opts_json).map_err(js)?;
    let set = if o.dense {
        Some(edges::edge_nodes(rete, &o.spec).map_err(edge_err)?)
    } else {
        None
    };
    Ok(EdgeStream {
        rete: rete.clone(),
        cursor: EdgeCursor::new(rete, &o.spec).map_err(edge_err)?,
        set,
        with_predicate: o.spec.with_predicate,
    })
}

pub(crate) fn csr(rete: &Rete, opts_json: &str) -> Result<CsrArrays, JsValue> {
    let mut o = parse(opts_json).map_err(js)?;
    o.spec.with_predicate = false;
    let csr = edges::csr(
        rete,
        &o.spec,
        CsrOpts {
            ids: ids(o.dense),
            direction: o.direction,
            simple: o.simple,
        },
    )
    .map_err(edge_err)?;
    Ok(CsrArrays { csr })
}

pub(crate) fn query_columns(
    rete: &Rete,
    query: &str,
    opts_json: &str,
) -> Result<QueryColumns, JsValue> {
    let o = parse(opts_json).map_err(js)?;
    let vars: Vec<&str> = o.vars.iter().map(String::as_str).collect();
    let r = edges::query_edges(
        rete,
        query,
        QueryOpts {
            reason: o.reason,
            union_default_graph: o.union,
            limits: o.spec.limits,
            ..QueryOpts::default()
        },
        &vars,
        o.nulls,
        ids(o.dense),
    )
    .map_err(edge_err)?;
    Ok(QueryColumns { r })
}

pub(crate) fn node_terms(
    rete: &Rete,
    ids: &[u32],
    limits: Option<String>,
) -> Result<String, JsValue> {
    let limits = crate::limits::parse(limits.as_deref())?;
    let t = edges::node_terms(rete, ids, limits).map_err(edge_err)?;
    serde_json::to_string(&t).map_err(js)
}

pub(crate) fn predicate_terms(rete: &Rete, ids: &[u32]) -> String {
    serde_json::to_string(&edges::predicate_terms(rete, ids)).unwrap_or_else(|_| "[]".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn options_are_read_with_their_defaults() {
        let o = parse("").unwrap();
        assert!(o.dense && o.spec.predicates.is_empty() && !o.spec.with_predicate);
        assert_eq!(o.spec.graph, GraphScope::Default);
        let o = parse(
            r#"{"predicates":"http://ex/p","graph":["g1","g2"],"withPredicate":true,
                "ids":"dictionary","direction":"in","simple":true,"nulls":"drop","vars":["a"]}"#,
        )
        .unwrap();
        assert_eq!(o.spec.predicates, ["http://ex/p"]);
        assert_eq!(
            o.spec.graph,
            GraphScope::Named(vec!["g1".into(), "g2".into()])
        );
        assert!(!o.dense && o.simple && o.spec.with_predicate);
        assert!(matches!(o.direction, Direction::In) && matches!(o.nulls, Nulls::Drop));
        assert_eq!(
            parse(r#"{"union":true}"#).unwrap().spec.graph,
            GraphScope::Union
        );
        assert!(parse(r#"{"union":true,"graph":"g"}"#).is_err());
        assert!(parse(r#"{"ids":"sparse"}"#).is_err());
        assert!(parse(r#"{"predicates":[1]}"#).is_err());
        assert!(parse("{").is_err());
    }
}
