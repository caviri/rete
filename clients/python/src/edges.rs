//! The graph as integers: the binding of `rete_core::edges`.
//!
//! Arrays cross as little-endian `u32` (`u64` for CSR offsets) bytes written
//! straight into a Python `bytes` object, so the Python side needs no copy to
//! look at them: `numpy.frombuffer(b, "<u4")` or `memoryview(b).cast("I")`.
//! The binding itself needs no numpy.

use std::sync::Arc;
use std::time::Duration;

use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyBytes;

use rete_core::edges::{
    self, Csr, Csr64, CsrOpts, Direction, EdgeCursor, EdgeError, EdgeSpec, GraphScope, IdSpace,
    NodeSet, Nulls,
};
use rete_core::{QueryLimits, QueryOpts, Rete};

/// The four budgets every call takes.
pub(crate) fn limits(
    max_rows_held: Option<u64>,
    max_fetch_bytes: Option<u64>,
    timeout: Option<f64>,
    max_result_rows: Option<u64>,
) -> QueryLimits {
    QueryLimits {
        max_rows_held,
        max_fetch_bytes,
        timeout: timeout
            .filter(|s| s.is_finite() && *s >= 0.0)
            .map(Duration::from_secs_f64),
        max_result_rows,
    }
}

/// An engine error as the exception the rest of the binding raises: a spent
/// budget is a `QueryBudgetError` (a `ValueError`), a stopped read is the
/// `RuntimeError` a failed fetch is; the rest are bad arguments.
pub(crate) fn err(e: EdgeError) -> PyErr {
    match e {
        EdgeError::Budget(b) => crate::budget_err(b),
        EdgeError::Incomplete => PyRuntimeError::new_err(e.to_string()),
        e => PyValueError::new_err(e.to_string()),
    }
}

/// `values` as little-endian `u32` bytes, written into the Python object.
pub(crate) fn u32_bytes<'py>(py: Python<'py>, values: &[u32]) -> Bound<'py, PyBytes> {
    PyBytes::new_with(py, values.len() * 4, |buf| {
        for (chunk, v) in buf.chunks_exact_mut(4).zip(values) {
            chunk.copy_from_slice(&v.to_le_bytes());
        }
        Ok(())
    })
    .expect("an allocation of the array's size")
}

fn u64_bytes<'py>(py: Python<'py>, values: &[u64]) -> Bound<'py, PyBytes> {
    PyBytes::new_with(py, values.len() * 8, |buf| {
        for (chunk, v) in buf.chunks_exact_mut(8).zip(values) {
            chunk.copy_from_slice(&v.to_le_bytes());
        }
        Ok(())
    })
    .expect("an allocation of the array's size")
}

/// `bytes` of little-endian `u32` as ids; a length that is not a multiple of 4
/// is an error.
pub(crate) fn ids_of(bytes: &[u8]) -> PyResult<Vec<u32>> {
    if !bytes.len().is_multiple_of(4) {
        return Err(PyValueError::new_err(
            "ids must be little-endian 32-bit integers (a multiple of 4 bytes)",
        ));
    }
    Ok(bytes
        .chunks_exact(4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect())
}

/// What `graph`, `union_default_graph` say, as the engine's scope.
pub(crate) fn scope(graph: Option<Vec<String>>, union_default_graph: bool) -> PyResult<GraphScope> {
    match (graph, union_default_graph) {
        (Some(_), true) => Err(PyValueError::new_err(
            "graph= and union_default_graph=True are two ways to say which graph",
        )),
        (Some(g), false) => Ok(GraphScope::Named(g)),
        (None, true) => Ok(GraphScope::Union),
        (None, false) => Ok(GraphScope::Default),
    }
}

pub(crate) fn ids_space(dense: bool) -> IdSpace {
    if dense {
        IdSpace::Dense
    } else {
        IdSpace::Dictionary
    }
}

/// An `EdgeSpec` from the arguments every call shares.
pub(crate) fn spec(
    predicates: Vec<String>,
    graph: GraphScope,
    with_predicate: bool,
    limits: QueryLimits,
) -> EdgeSpec {
    EdgeSpec {
        predicates,
        graph,
        with_predicate,
        limits,
    }
}

/// `edges()`'s answer, as `(src, dst, pred, nodes, node_count, missing,
/// sorted_by_source)`.
pub(crate) type EdgesOut<'py> = (
    Bound<'py, PyBytes>,
    Bound<'py, PyBytes>,
    Option<Bound<'py, PyBytes>>,
    Option<Bound<'py, PyBytes>>,
    u32,
    Vec<String>,
    bool,
);

pub(crate) fn edges_out<'py>(
    py: Python<'py>,
    e: edges::Edges,
    with_predicate: bool,
) -> EdgesOut<'py> {
    let dense = e.ids == IdSpace::Dense;
    (
        u32_bytes(py, &e.src),
        u32_bytes(py, &e.dst),
        with_predicate.then(|| u32_bytes(py, &e.pred)),
        dense.then(|| u32_bytes(py, &e.nodes)),
        e.node_count,
        e.missing_predicates,
        e.sorted_by_source,
    )
}

pub(crate) enum CsrInner {
    U32(Csr),
    U64(Csr64),
}

/// A CSR kept in Rust: the arrays are copied out once, when asked for.
#[pyclass(module = "rete_graph._rete")]
pub(crate) struct CsrHandle {
    pub(crate) csr: CsrInner,
}

#[pymethods]
impl CsrHandle {
    /// `node_count + 1` row offsets, little-endian `u64`.
    fn indptr<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        match &self.csr {
            CsrInner::U32(c) => u64_bytes(py, &c.indptr),
            CsrInner::U64(c) => u64_bytes(py, &c.indptr),
        }
    }

    /// The other end of each edge, little-endian `u32` (32-bit) or `u64` (64-bit).
    fn indices<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        match &self.csr {
            CsrInner::U32(c) => u32_bytes(py, &c.indices),
            CsrInner::U64(c) => u64_bytes(py, &c.indices),
        }
    }

    /// Dense numbering: the file's node id of each dense id (`u32`); `None` in
    /// the dictionary space.
    fn nodes<'py>(&self, py: Python<'py>) -> Option<Bound<'py, PyBytes>> {
        match &self.csr {
            CsrInner::U32(c) => (c.ids == IdSpace::Dense).then(|| u32_bytes(py, &c.nodes)),
            CsrInner::U64(c) => c.nodes.as_deref().map(|n| u32_bytes(py, n)),
        }
    }

    /// Bit-width of each entry in `indices` (`32` or `64`).
    #[getter]
    fn index_width(&self) -> u8 {
        match &self.csr {
            CsrInner::U32(_) => 32,
            CsrInner::U64(_) => 64,
        }
    }

    #[getter]
    fn node_count(&self) -> u32 {
        match &self.csr {
            CsrInner::U32(c) => c.node_count,
            CsrInner::U64(c) => c.node_count,
        }
    }

    #[getter]
    fn n_edges(&self) -> usize {
        match &self.csr {
            CsrInner::U32(c) => c.indices.len(),
            CsrInner::U64(c) => c.indices.len(),
        }
    }

    /// `"out"` (a row per source) or `"in"` (a row per target).
    #[getter]
    fn direction(&self) -> &'static str {
        let dir = match &self.csr {
            CsrInner::U32(c) => c.direction,
            CsrInner::U64(c) => c.direction,
        };
        match dir {
            Direction::Out => "out",
            Direction::In => "in",
        }
    }

    /// Did the index give the rows in order, with no scatter?
    #[getter]
    fn rows_in_index_order(&self) -> bool {
        match &self.csr {
            CsrInner::U32(c) => c.rows_in_index_order,
            CsrInner::U64(c) => c.rows_in_index_order,
        }
    }

    #[getter]
    fn missing_predicates(&self) -> Vec<String> {
        match &self.csr {
            CsrInner::U32(c) => c.missing_predicates.clone(),
            CsrInner::U64(c) => c.missing_predicates.clone(),
        }
    }

    /// The same graph with the rows the other way round, from memory.
    fn transpose(&self, py: Python<'_>) -> CsrHandle {
        CsrHandle {
            csr: py.detach(|| match &self.csr {
                CsrInner::U32(c) => CsrInner::U32(c.transpose()),
                CsrInner::U64(c) => CsrInner::U64(c.transpose()),
            }),
        }
    }
}

pub(crate) fn csr_opts(dense: bool, direction: &str, simple: bool) -> PyResult<CsrOpts> {
    Ok(CsrOpts {
        ids: ids_space(dense),
        direction: match direction {
            "out" => Direction::Out,
            "in" => Direction::In,
            other => {
                return Err(PyValueError::new_err(format!(
                    "direction must be \"out\" or \"in\", not {other:?}"
                )))
            }
        },
        simple,
    })
}

/// A chunked read of the edges. Holds the file, not a borrow of it.
#[pyclass(module = "rete_graph._rete")]
pub(crate) struct EdgeStream {
    rete: Arc<Rete>,
    cursor: EdgeCursor,
    set: Option<NodeSet>,
    with_predicate: bool,
}

impl EdgeStream {
    pub(crate) fn new(
        py: Python<'_>,
        rete: Arc<Rete>,
        spec: EdgeSpec,
        dense: bool,
    ) -> PyResult<EdgeStream> {
        let with_predicate = spec.with_predicate;
        let (cursor, set) = py
            .detach(|| -> Result<_, EdgeError> {
                let set = if dense {
                    Some(edges::edge_nodes(&rete, &spec)?)
                } else {
                    None
                };
                Ok((EdgeCursor::new(&rete, &spec)?, set))
            })
            .map_err(err)?;
        Ok(EdgeStream {
            rete,
            cursor,
            set,
            with_predicate,
        })
    }
}

#[pymethods]
impl EdgeStream {
    /// The next chunk of at least `max_edges` edges as `(src, dst, pred)`
    /// bytes (`pred` is `None` unless predicates were asked for), `None` at
    /// the end.
    #[pyo3(signature = (max_edges=1_048_576))]
    #[allow(clippy::type_complexity)]
    fn next_chunk<'py>(
        &mut self,
        py: Python<'py>,
        max_edges: usize,
    ) -> PyResult<
        Option<(
            Bound<'py, PyBytes>,
            Bound<'py, PyBytes>,
            Option<Bound<'py, PyBytes>>,
        )>,
    > {
        self.rete.reset_load_failures();
        let rete = self.rete.clone();
        let cursor = &mut self.cursor;
        let chunk = py
            .detach(|| cursor.next_chunk(&rete, max_edges))
            .map_err(err)?;
        let Some(mut c) = chunk else {
            return Ok(None);
        };
        if let Some(set) = &self.set {
            for v in c.src.iter_mut().chain(c.dst.iter_mut()) {
                *v = set.rank(*v).ok_or_else(|| {
                    PyRuntimeError::new_err("an edge has a node the first pass did not see")
                })?;
            }
        }
        Ok(Some((
            u32_bytes(py, &c.src),
            u32_bytes(py, &c.dst),
            self.with_predicate.then(|| u32_bytes(py, &c.pred)),
        )))
    }

    /// Dense numbering: the file's node id of each dense id; `None` otherwise.
    fn nodes<'py>(&self, py: Python<'py>) -> Option<Bound<'py, PyBytes>> {
        self.set.as_ref().map(|s| u32_bytes(py, &s.nodes()))
    }

    #[getter]
    fn node_count(&self) -> u32 {
        match &self.set {
            Some(s) => s.len(),
            None => self.cursor.node_universe(),
        }
    }

    #[getter]
    fn missing_predicates(&self) -> Vec<String> {
        self.cursor.missing_predicates().to_vec()
    }
}

/// `query_edges()`'s answer: `(vars, columns, nodes, node_count, query_rows,
/// nulls)`.
pub(crate) type QueryOut<'py> = (
    Vec<String>,
    Vec<Bound<'py, PyBytes>>,
    Option<Bound<'py, PyBytes>>,
    u32,
    usize,
    usize,
);

#[allow(clippy::too_many_arguments)]
pub(crate) fn query<'py>(
    py: Python<'py>,
    rete: &Rete,
    query: &str,
    vars: Vec<String>,
    nulls: &str,
    dense: bool,
    opts: QueryOpts,
) -> PyResult<QueryOut<'py>> {
    let nulls = match nulls {
        "error" => Nulls::Error,
        "keep" => Nulls::Keep,
        "drop" => Nulls::Drop,
        other => {
            return Err(PyValueError::new_err(format!(
                "nulls must be \"error\", \"keep\" or \"drop\", not {other:?}"
            )))
        }
    };
    let refs: Vec<&str> = vars.iter().map(String::as_str).collect();
    rete.reset_load_failures();
    let r = py
        .detach(|| edges::query_edges(rete, query, opts, &refs, nulls, ids_space(dense)))
        .map_err(err)?;
    Ok((
        r.vars,
        r.columns.iter().map(|c| u32_bytes(py, c)).collect(),
        dense.then(|| u32_bytes(py, &r.nodes)),
        r.node_count,
        r.query_rows,
        r.nulls,
    ))
}
