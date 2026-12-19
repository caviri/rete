//! Storage-neutral interface for local edits. JS owns the transaction, Rust
//! handles all RDF operations, including WHERE over the committed snapshot.
use super::{err, incomplete_guard, js_error, Graph, RemoteGraph, Rete};
use rete_core::ingest::{QuotedTripleSurface, RawQuad};
use rete_core::overlay::Delta;
use std::rc::Rc;
use wasm_bindgen::prelude::*;

const MAX_EDITS: usize = 2_000_000;

fn delta(rows: &str) -> Result<Delta, JsValue> {
    let rows: Vec<(RawQuad, bool)> = serde_json::from_str(rows).map_err(err)?;
    if rows.len() > MAX_EDITS {
        return Err(js_error("more than 2000000 edited quads"));
    }
    let mut delta = Delta::new();
    for (quad, present) in rows {
        delta.set(quad, present);
    }
    Ok(delta)
}

fn exclusive(graph: &mut Rc<Rete>) -> Result<&mut Rete, JsValue> {
    let rete =
        Rc::get_mut(graph).ok_or_else(|| js_error("release outstanding cursors before editing"))?;
    rete.reset_load_failures();
    Ok(rete)
}

fn plan(graph: &mut Rc<Rete>, rows: &str, text: &str) -> Result<String, JsValue> {
    let update = rete_core::parse_update(text, QuotedTripleSurface::Rdf12).map_err(err)?;
    let edits = delta(rows)?;
    let count = edits.len();
    let rete = exclusive(graph)?;
    let patch =
        rete_core::update::plan_update(rete, edits, count, &update, MAX_EDITS).map_err(err)?;
    incomplete_guard(rete, "update")?;
    serde_json::to_string(&(patch.receipt.inserted, patch.receipt.deleted, patch.changes))
        .map_err(err)
}

#[wasm_bindgen]
impl Graph {
    /// Base content hash, unchanged by local edits.
    pub fn content_hash(&self) -> String {
        self.rete
            .header()
            .content_hash
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }
}

macro_rules! edit_api {
    ($graph:ident) => {
        #[wasm_bindgen]
        impl $graph {
            /// Replace the query overlay with JSON [[ [s,p,o,g|null], present ], ...].
            /// Supply only differences from this base. An empty array resets the view.
            pub fn set_delta(&mut self, rows: &str) -> Result<(), JsValue> {
                let edits = delta(rows)?;
                let rete = exclusive(&mut self.rete)?;
                rete.set_delta(&edits).map_err(err)?;
                incomplete_guard(rete, "loading edits")
            }

            /// Compute [inserted, deleted, patch] as JSON. A null membership in
            /// the patch removes a stored edit. Reapply committed rows with
            /// set_delta before querying: planning clears the query overlay.
            pub fn plan_update(&mut self, rows: &str, text: &str) -> Result<String, JsValue> {
                plan(&mut self.rete, rows, text)
            }
        }
    };
}
edit_api!(Graph);
edit_api!(RemoteGraph);
