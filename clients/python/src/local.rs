//! Direct-open local editing: the CLI's `rete local` (`rete_cli::LocalGraph`)
//! bound unchanged, so Python, the CLI and Rust programs share one
//! implementation and one on-disk sidecar (`<base>.sqlite`).
//!
//! Native-only: SQLite file locking does not exist on Pyodide, so this module
//! is compiled out on emscripten (and the Python layer says so).

use pyo3::exceptions::{PyRuntimeError, PyValueError};
use pyo3::prelude::*;
use rete_cli::{local_error_kind, LocalErrorKind};

use crate::{attach_services, BusyError, Graph};
use std::sync::Arc;

/// Map a `LocalGraph` failure to the exception the caller can act on.
fn local_err(e: anyhow::Error) -> PyErr {
    let msg = format!("{e:#}");
    match local_error_kind(&e) {
        LocalErrorKind::Rejected => PyValueError::new_err(msg),
        LocalErrorKind::Busy => BusyError::new_err(msg),
        _ => PyRuntimeError::new_err(msg),
    }
}

/// A local immutable `.rete` plus its adjacent SQLite edit database. Every
/// call observes the latest committed state; the handle can be shared between
/// threads and opened independently by other processes.
#[pyclass(module = "rete_graph", frozen)]
pub(crate) struct LocalGraph {
    inner: rete_cli::LocalGraph,
    path: String,
}

#[pymethods]
impl LocalGraph {
    #[new]
    fn new(py: Python<'_>, path: String) -> PyResult<Self> {
        let inner = py
            .detach(|| rete_cli::LocalGraph::open(&path))
            .map_err(local_err)?;
        Ok(Self { inner, path })
    }

    #[getter]
    fn path(&self) -> &str {
        &self.path
    }

    /// Commit one SPARQL Update request atomically; `(inserted, deleted)`.
    fn update(&self, py: Python<'_>, text: &str) -> PyResult<(usize, usize)> {
        let receipt = py
            .detach(|| self.inner.update_receipt(text))
            .map_err(local_err)?;
        Ok((receipt.inserted, receipt.deleted))
    }

    /// An ordinary read-only graph pinned at the latest committed state.
    fn snapshot(&self, py: Python<'_>) -> PyResult<Graph> {
        #[allow(unused_mut)]
        let mut rete = py.detach(|| self.inner.snapshot()).map_err(local_err)?;
        let services = attach_services(&mut rete);
        Ok(Graph {
            rete: Arc::new(rete),
            services,
            reader: None,
            file_len: 0,
        })
    }

    /// Write the latest committed state to a new standalone `.rete` file.
    fn export(&self, py: Python<'_>, path: String) -> PyResult<()> {
        py.detach(|| self.inner.export(&path)).map_err(local_err)
    }
}
