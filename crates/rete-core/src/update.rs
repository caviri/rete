//! SPARQL Update over an immutable file. The caller protects the read/plan/write
//! sequence with one transaction or an exclusive lock and commits the patch atomically.
use crate::{
    ingest::RawQuad,
    overlay::{canonical_token, Delta},
    Rete,
};
use spargebra::term::{
    BlankNode, GraphName, GraphNamePattern, GroundQuadPattern, GroundTermPattern, NamedNodePattern,
    QuadPattern, Subject, Term, TermPattern, Triple,
};
use spargebra::{GraphUpdateOperation, Query, Update};
use std::collections::HashMap;

/// What one committed update changed: quads that entered and left the dataset.
/// A request's operations run in order, so a quad inserted and then deleted by
/// the same request counts once in each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateReceipt {
    /// Quads inserted across all operations.
    pub inserted: usize,
    /// Quads deleted across all operations.
    pub deleted: usize,
}

impl UpdateReceipt {
    /// Inserted plus deleted.
    pub fn changes(&self) -> usize {
        self.inserted + self.deleted
    }
}

/// An update that cannot be committed.
#[derive(Debug, thiserror::Error)]
pub enum EditError {
    /// Unsupported operation or invalid WHERE evaluation.
    #[error("{0}")]
    Rejected(String),
    /// Too many pending or committed edits.
    #[error("more than {0} edited quads")]
    Limit(usize),
    /// The range reader failed.
    #[error("{0}")]
    Read(&'static str),
    /// The requested view could not be constructed.
    #[error(transparent)]
    Overlay(crate::overlay::OverlayError),
}

/// A consistent snapshot of committed edits. Native DATA operations can
/// probe individual keys without loading all edits.
pub trait EditSource {
    /// Storage failures and update errors.
    type Error: From<EditError>;
    /// Return the stored membership for one edited quad, if any.
    fn lookup(&mut self, quad: &RawQuad) -> Result<Option<bool>, Self::Error>;
    /// Read all committed edits once, bounded by max.
    fn all(&mut self, max: usize) -> Result<Delta, Self::Error>;
}

impl EditSource for Delta {
    type Error = EditError;
    fn lookup(&mut self, quad: &RawQuad) -> Result<Option<bool>, EditError> {
        Ok(self.get(quad))
    }
    fn all(&mut self, max: usize) -> Result<Delta, EditError> {
        if self.len() > max {
            return Err(EditError::Limit(max));
        }
        Ok(std::mem::take(self))
    }
}

/// None removes a sidecar row (the quad has returned to its base state).
pub struct Patch {
    /// Final membership per touched quad, relative to the base.
    pub changes: Vec<(RawQuad, Option<bool>)>,
    /// Counts before collapsing intermediate changes.
    pub receipt: UpdateReceipt,
}

/// Evaluate one whole request, including read-your-writes between operations.
/// The supplied graph is returned to its base on success and failure.
pub fn plan_update<S: EditSource>(
    base: &mut Rete,
    source: S,
    rows: usize,
    update: &Update,
    max: usize,
) -> Result<Patch, S::Error> {
    base.clear_delta();
    let mut writer = Writer {
        source,
        current: base,
        laid: rows == 0,
        committed: None,
        rows,
        private: HashMap::new(),
        stale: false,
        max,
        receipt: UpdateReceipt {
            inserted: 0,
            deleted: 0,
        },
    };
    let result = update
        .operations
        .iter()
        .try_for_each(|op| writer.run_op(op));
    writer.current.clear_delta();
    result?;
    let after = writer.private.values().fold(rows as i64, |n, e| {
        n + i64::from(e.present != e.in_base) - i64::from(e.had_row)
    });
    if after > max as i64 && after > rows as i64 {
        return Err(EditError::Limit(max).into());
    }
    Ok(Patch {
        receipt: writer.receipt,
        changes: writer
            .private
            .into_iter()
            .map(|(q, e)| (q, (e.present != e.in_base).then_some(e.present)))
            .collect(),
    })
}

struct Writer<'a, S> {
    source: S,
    current: &'a mut Rete,
    /// `current` shows the committed rows.
    laid: bool,
    /// The committed rows, once read (by the first refresh).
    committed: Option<Delta>,
    /// How many rows are committed.
    rows: usize,
    /// Each quad this request changed.
    private: HashMap<RawQuad, Edit>,
    /// `private` has changes `current` does not show.
    stale: bool,
    /// Changes that altered the visible state, in order: a quad inserted and
    /// then deleted by the request counts once in each.
    receipt: UpdateReceipt,
    max: usize,
}

/// A quad an update request changed.
struct Edit {
    /// Its latest membership.
    present: bool,
    /// The base holds it.
    in_base: bool,
    /// A committed row records it.
    had_row: bool,
}

impl<S: EditSource> Writer<'_, S> {
    fn committed(&mut self, quad: &RawQuad) -> Result<Option<bool>, S::Error> {
        if let Some(rows) = &self.committed {
            return Ok(rows.get(quad));
        }
        if self.rows == 0 {
            return Ok(None);
        }
        self.source.lookup(quad)
    }

    /// Show the committed rows and the private changes in `current` (before
    /// a WHERE or a CLEAR reads it).
    fn refresh(&mut self) -> Result<(), S::Error> {
        if self.laid && !self.stale {
            return Ok(());
        }
        if self.committed.is_none() {
            self.committed = Some(if self.rows == 0 {
                Delta::new()
            } else {
                self.source.all(self.max)?
            });
        }
        let mut delta = self.committed.clone().unwrap_or_default();
        for (q, edit) in &self.private {
            delta.set(q.clone(), edit.present);
        }
        self.current.set_delta(&delta).map_err(EditError::Overlay)?;
        self.laid = true;
        self.stale = false;
        Ok(())
    }

    /// Make `quad` present (`add`) or absent; a change that alters nothing
    /// visible is not one (set semantics).
    fn apply(&mut self, add: bool, quad: RawQuad) -> Result<(), S::Error> {
        let (s, p, o, g) = quad;
        let quad = (
            canonical_token(s),
            canonical_token(p),
            canonical_token(o),
            g.map(canonical_token),
        );
        let (now, in_base, had_row) = match self.private.get(&quad) {
            Some(e) => (e.present, e.in_base, e.had_row),
            // First touched by this request: `current` shows it as the
            // committed state does, laid or not. A row is a difference from
            // the base.
            None => match self.committed(&quad)? {
                Some(present) => (present, !present, true),
                None => {
                    let visible =
                        self.current
                            .contains_quad(&quad.0, &quad.1, &quad.2, quad.3.as_deref());
                    (visible, visible, false)
                }
            },
        };
        if self.current.index_incomplete() {
            return Err(EditError::Read("base read failed while checking quad membership").into());
        }
        if now == add {
            return Ok(());
        }
        // The request's own changes are held in memory too.
        if !self.private.contains_key(&quad) && self.private.len() >= self.max {
            return Err(EditError::Limit(self.max).into());
        }
        self.private.insert(
            quad,
            Edit {
                present: add,
                in_base,
                had_row,
            },
        );
        self.stale = true;
        if add {
            self.receipt.inserted += 1;
        } else {
            self.receipt.deleted += 1;
        }
        Ok(())
    }

    fn run_op(&mut self, op: &GraphUpdateOperation) -> Result<(), S::Error> {
        match op {
            GraphUpdateOperation::InsertData { data } => {
                let mut blanks = HashMap::new();
                for mut q in data.iter().cloned() {
                    scope_subject(&mut q.subject, &mut blanks);
                    scope_term(&mut q.object, &mut blanks);
                    let quad = (
                        q.subject.to_string(),
                        q.predicate.to_string(),
                        q.object.to_string(),
                        graph_token(&q.graph_name),
                    );
                    self.apply(true, quad)?;
                }
                Ok(())
            }
            GraphUpdateOperation::DeleteData { data } => {
                for q in data {
                    let quad = (
                        q.subject.to_string(),
                        q.predicate.to_string(),
                        q.object.to_string(),
                        graph_token(&q.graph_name),
                    );
                    self.apply(false, quad)?;
                }
                Ok(())
            }
            GraphUpdateOperation::DeleteInsert {
                delete,
                insert,
                using,
                pattern,
            } => {
                if using.is_some() {
                    return Err(EditError::Rejected("USING is not supported".into()).into());
                }
                // The WHERE pattern evaluates against the current state
                // (including earlier operations of this request).
                self.refresh()?;
                let query = Query::Select {
                    dataset: None,
                    pattern: (**pattern).clone(),
                    base_iri: None,
                }
                .to_string();
                let query = crate::spell_triple_terms(&query);
                let rete = &*self.current;
                let (_vars, solutions) = crate::eval_sparql(rete, &query)
                    .map_err(|e| EditError::Rejected(format!("WHERE evaluation: {e}")))?;
                if rete.index_incomplete() {
                    return Err(EditError::Read(
                        "reads of the base failed while evaluating WHERE; nothing was changed",
                    )
                    .into());
                }
                // Deletes for every solution first, then inserts (per the spec).
                for sol in &solutions {
                    for tpl in delete {
                        if let Some(quad) = instantiate_ground(tpl, sol) {
                            self.apply(false, quad)?;
                        }
                    }
                }
                for sol in &solutions {
                    // Blank nodes in INSERT templates mint fresh nodes per
                    // solution (never reuse a label from the data).
                    let mut minted = HashMap::new();
                    for tpl in insert {
                        if let Some(quad) = instantiate(tpl, sol, &mut minted) {
                            self.apply(true, quad)?;
                        }
                    }
                }
                Ok(())
            }
            GraphUpdateOperation::Clear { graph, .. }
            | GraphUpdateOperation::Drop { graph, .. } => {
                use spargebra::algebra::GraphTarget;
                self.refresh()?;
                let rete = &*self.current;
                // Every visible quad of the target becomes a deletion, so the
                // edit limit bounds what is collected.
                let room = self.max.saturating_sub(self.private.len());
                let mut doomed: Vec<RawQuad> = Vec::new();
                let mut keep = |q: RawQuad| -> Result<(), ()> {
                    if doomed.len() > room {
                        return Err(());
                    }
                    doomed.push(q);
                    Ok(())
                };
                let walked = match graph {
                    GraphTarget::DefaultGraph => {
                        let mut out = Ok(());
                        rete.dump_each(None, |s, p, o| {
                            if out.is_ok() {
                                out = keep((s.into(), p.into(), o.into(), None));
                            }
                        });
                        out
                    }
                    GraphTarget::NamedNode(n) => {
                        let name = canonical_token(n.to_string());
                        let mut out = Ok(());
                        rete.dump_each(Some(&name), |s, p, o| {
                            if out.is_ok() {
                                out = keep((s.into(), p.into(), o.into(), Some(name.clone())));
                            }
                        });
                        out
                    }
                    GraphTarget::NamedGraphs => rete.for_each_quad(&mut |q: RawQuad| match q.3 {
                        Some(_) => keep(q),
                        None => Ok(()),
                    }),
                    GraphTarget::AllGraphs => rete.for_each_quad(&mut keep),
                };
                if walked.is_err() {
                    return Err(EditError::Limit(self.max).into());
                }
                if rete.index_incomplete() {
                    return Err(EditError::Read("reads of the base failed while listing the quads to clear; nothing was changed").into());
                }
                for quad in doomed {
                    self.apply(false, quad)?;
                }
                Ok(())
            }
            // Graphs exist implicitly (a graph is its quads), so CREATE is a
            // no-op that succeeds.
            GraphUpdateOperation::Create { .. } => Ok(()),
            GraphUpdateOperation::Load { .. } => Err(EditError::Rejected(
                "LOAD is not supported (ingest with `rete build`)".into(),
            )
            .into()),
        }
    }
}

/// Instantiate an INSERT template: like the ground case, plus blank nodes
/// mint one fresh node per (solution, label).
#[doc(hidden)]
pub fn instantiate(
    tpl: &QuadPattern,
    sol: &crate::Binding,
    minted: &mut std::collections::HashMap<String, String>,
) -> Option<RawQuad> {
    let mut term = |t: &TermPattern| -> Option<String> {
        match t {
            TermPattern::NamedNode(n) => Some(n.to_string()),
            TermPattern::Literal(l) => Some(crate::dir_token(&l.to_string()).into_owned()),
            TermPattern::Variable(v) => sol.get(v.as_str()).cloned(),
            TermPattern::BlankNode(b) => Some(
                minted
                    .entry(b.to_string())
                    .or_insert_with(|| spargebra::term::BlankNode::default().to_string())
                    .clone(),
            ),
            // RDF-star quoted triple in a template: resolve recursively to the
            // canonical `<< s p o >>` token (blank nodes inside a quoted triple
            // are not minted — skip if present).
            TermPattern::Triple(_) => quoted_term_token(t, sol),
        }
    };
    Some((
        term(&tpl.subject)?,
        named_term(&tpl.predicate, sol)?,
        term(&tpl.object)?,
        graph_pattern_token(&tpl.graph_name, sol)?,
    ))
}

// INSERT DATA blank-node labels identify nodes only within this operation,
// including when a label is used inside a quoted triple.
#[doc(hidden)]
pub fn scope_subject(subject: &mut Subject, blanks: &mut HashMap<BlankNode, BlankNode>) {
    match subject {
        Subject::BlankNode(b) => *b = blanks.entry(b.clone()).or_default().clone(),
        Subject::Triple(t) => scope_triple(t, blanks),
        Subject::NamedNode(_) => {}
    }
}

#[doc(hidden)]
pub fn scope_term(term: &mut Term, blanks: &mut HashMap<BlankNode, BlankNode>) {
    match term {
        Term::BlankNode(b) => *b = blanks.entry(b.clone()).or_default().clone(),
        Term::Triple(t) => scope_triple(t, blanks),
        Term::NamedNode(_) | Term::Literal(_) => {}
    }
}

fn scope_triple(triple: &mut Triple, blanks: &mut HashMap<BlankNode, BlankNode>) {
    scope_subject(&mut triple.subject, blanks);
    scope_term(&mut triple.object, blanks);
}

#[doc(hidden)]
pub fn graph_token(g: &GraphName) -> Option<String> {
    match g {
        GraphName::DefaultGraph => None,
        GraphName::NamedNode(n) => Some(n.to_string()),
    }
}

/// Instantiate a ground (DELETE) template against one solution; `None` (skip
/// the quad) when a template variable is unbound in this solution.
#[doc(hidden)]
pub fn instantiate_ground(tpl: &GroundQuadPattern, sol: &crate::Binding) -> Option<RawQuad> {
    Some((
        ground_term(&tpl.subject, sol)?,
        named_term(&tpl.predicate, sol)?,
        ground_term(&tpl.object, sol)?,
        graph_pattern_token(&tpl.graph_name, sol)?,
    ))
}

/// Resolve a template graph name; `Some(None)` = the default graph, outer
/// `None` = an unbound variable (skip the quad).
fn graph_pattern_token(g: &GraphNamePattern, sol: &crate::Binding) -> Option<Option<String>> {
    match g {
        GraphNamePattern::DefaultGraph => Some(None),
        GraphNamePattern::NamedNode(n) => Some(Some(n.to_string())),
        GraphNamePattern::Variable(v) => sol.get(v.as_str()).cloned().map(Some),
    }
}

fn ground_term(t: &GroundTermPattern, sol: &crate::Binding) -> Option<String> {
    match t {
        GroundTermPattern::NamedNode(n) => Some(n.to_string()),
        GroundTermPattern::Literal(l) => Some(crate::dir_token(&l.to_string()).into_owned()),
        GroundTermPattern::Variable(v) => sol.get(v.as_str()).cloned(),
        // RDF-star quoted triple in a ground (DELETE) template.
        GroundTermPattern::Triple(tp) => {
            let s = ground_term(&tp.subject, sol)?;
            let p = named_term(&tp.predicate, sol)?;
            let o = ground_term(&tp.object, sol)?;
            Some(format!("<<{s} {p} {o}>>"))
        }
    }
}

/// Resolve an RDF-star quoted triple in a CONSTRUCT/INSERT template against a
/// solution → the canonical `<< s p o >>` token. Recurses for nesting; a blank
/// node inside a quoted triple yields `None` (not minted).
fn quoted_term_token(t: &TermPattern, sol: &crate::Binding) -> Option<String> {
    match t {
        TermPattern::NamedNode(n) => Some(n.to_string()),
        TermPattern::Literal(l) => Some(crate::dir_token(&l.to_string()).into_owned()),
        TermPattern::Variable(v) => sol.get(v.as_str()).cloned(),
        TermPattern::BlankNode(_) => None,
        TermPattern::Triple(tp) => {
            let s = quoted_term_token(&tp.subject, sol)?;
            let p = named_term(&tp.predicate, sol)?;
            let o = quoted_term_token(&tp.object, sol)?;
            Some(format!("<<{s} {p} {o}>>"))
        }
    }
}

fn named_term(t: &NamedNodePattern, sol: &crate::Binding) -> Option<String> {
    match t {
        NamedNodePattern::NamedNode(n) => Some(n.to_string()),
        NamedNodePattern::Variable(v) => sol.get(v.as_str()).cloned(),
    }
}
