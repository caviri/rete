//! Local edits laid over an immutable file, read together.
//!
//! `rete local` keeps a file as it is and its edits elsewhere (an SQLite
//! sidecar the CLI owns). A query must see the file with the edits applied
//! without building the edited graph: the file stays lazily read, often in
//! place, and only the edits are held in memory.
//!
//! A [`Delta`] lists edited quads with their latest membership. [`Rete::with_delta`]
//! lays it over an opened file:
//!
//! - **Terms.** Terms the file does not hold get ids above every range of
//!   the file's dictionary (`TermOverlay`): a new term is node `N + k`, its
//!   subject id `node + 1` (the file's own rule, so `subject_node` stays a
//!   subtraction), its object id above `S + Oo`. A term of the file keeps its
//!   id, so an edit joins the file's quads. A term in the file that takes a
//!   role it did not have (an object-only term used as a subject, a
//!   subject-only one as an object) gets the missing id in the same ranges.
//! - **Quads.** Each edited graph's index is a `DeltaIndex` over the file's:
//!   a scan streams the file's matches minus the tombstones, merged in the
//!   permutation's order with the additions (sorted lazily, once per order a
//!   query uses). Nothing of the file is materialized.
//! - **Graphs.** A delta that touches a named graph wraps the named-graph
//!   slot (`OverlayNamed`): touched graphs read through a `DeltaIndex`, new
//!   ones are appended after the file's, a graph whose every quad is deleted
//!   is hidden; the others are the file's own.
//!
//! The visible graph is `(file − tombstones) ∪ additions`. A tombstone of a
//! quad the file lacks and an addition the file already has are harmless: the
//! first matches nothing, the second merges with the file's copy.
//!
//! The paths that read the file's own layout and are not correct over edits
//! are turned off while a delta is attached; `dev/session-notes/LOCAL-OVERLAY-DESIGN.md`
//! (in the main repository) lists them.

use std::collections::{HashMap, HashSet};
use std::iter::Peekable;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::dictionary::Dictionary;
use crate::file::{NamedGraphsSlot, Rete};
use crate::index::{GraphIndex, IndexPermutation, Pattern, PermSet, ALL_PERMS, NUM_PERMS};
use crate::ingest::RawQuad;
use crate::triples::Triple;

type Boxed<'a> = Box<dyn Iterator<Item = Triple> + 'a>;
type Cut<'c> = &'c dyn Fn(usize, usize) -> (usize, usize);

// ---------------------------------------------------------------- Delta ---

/// Local changes to read over a file: each edited quad with its latest
/// membership (`true` present, `false` deleted). Terms are canonical
/// N-Triples tokens (`<iri>`, `_:b`, `"lit"@en`, `<<s p o>>`); the graph is
/// `None` for the default graph. A quad set twice keeps the last value.
#[derive(Debug, Clone, Default)]
pub struct Delta {
    quads: HashMap<RawQuad, bool>,
}

impl Delta {
    /// No edits.
    pub fn new() -> Self {
        Self::default()
    }

    /// Record `quad`'s membership; its terms are canonicalized
    /// ([`canonical_token`]).
    pub fn set(&mut self, quad: RawQuad, present: bool) {
        let (s, p, o, g) = quad;
        self.quads.insert(
            (
                canonical_token(s),
                canonical_token(p),
                canonical_token(o),
                g.map(canonical_token),
            ),
            present,
        );
    }

    /// `quad` is present.
    pub fn add(&mut self, quad: RawQuad) {
        self.set(quad, true);
    }

    /// `quad` is deleted.
    pub fn remove(&mut self, quad: RawQuad) {
        self.set(quad, false);
    }

    /// How many quads are edited.
    pub fn len(&self) -> usize {
        self.quads.len()
    }

    /// No quad is edited.
    pub fn is_empty(&self) -> bool {
        self.quads.is_empty()
    }

    /// A 128-bit digest of the edits: the same for the same set of edited
    /// quads and memberships, whatever order they were recorded in. It is
    /// what tells two deltas over one file apart (see [`Rete::view_id`]).
    pub fn digest(&self) -> [u8; 16] {
        // The sum of one hash per edit: independent of the map's order.
        let mut sum = 0u128;
        for (q, present) in self.iter() {
            let mut h = blake3::Hasher::new();
            for term in [Some(&q.0), Some(&q.1), Some(&q.2), q.3.as_ref()] {
                match term {
                    Some(t) => {
                        h.update(&[1]);
                        h.update(&(t.len() as u64).to_le_bytes());
                        h.update(t.as_bytes());
                    }
                    None => {
                        h.update(&[0]);
                    }
                }
            }
            h.update(&[u8::from(present)]);
            let mut one = [0u8; 16];
            one.copy_from_slice(&h.finalize().as_bytes()[..16]);
            sum = sum.wrapping_add(u128::from_le_bytes(one));
        }
        sum.to_le_bytes()
    }

    /// The membership recorded for `quad` (canonical terms), if any.
    pub fn get(&self, quad: &RawQuad) -> Option<bool> {
        self.quads.get(quad).copied()
    }

    /// Every edited quad and its membership, in no particular order.
    pub fn iter(&self) -> impl Iterator<Item = (&RawQuad, bool)> + '_ {
        self.quads.iter().map(|(q, &present)| (q, present))
    }
}

/// The canonical spelling of a term token, as a file's dictionary stores it:
/// `"x"^^xsd:string` is `"x"`, and the terms inside a quoted triple are
/// canonical too (an RDF 1.2 `<<( s p o )>>` becomes `<<s p o>>`).
pub fn canonical_token(t: String) -> String {
    if crate::terms::is_quoted_triple(&t) {
        return match crate::ingest::take_term(&t) {
            Some((tok, rest)) if rest.trim().is_empty() => tok,
            _ => t,
        };
    }
    crate::terms::into_canonical_literal(t)
}

/// A delta that cannot be laid over the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlayError(pub String);

impl std::fmt::Display for OverlayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for OverlayError {}

// ------------------------------------------------------------ the Rete ---

impl Rete {
    /// This file with `delta` laid over it (see the [module](self) notes).
    /// Nothing of the file is read beyond the dictionary lookups of the
    /// edited terms. A delta already attached is replaced. An empty delta
    /// gives the file back as it is.
    ///
    /// The view describes itself, not the file. Its header's `quad_count` is
    /// the file's plus the quads the delta adds, minus those it deletes, and
    /// `term_count` the file's plus the terms the edits introduce (a term the
    /// edits leave unused is still counted). The count is exact when every
    /// edit differs from the file (an added quad the file lacks, a deleted
    /// one it has), which is how `rete local`'s sidecar stores its rows; a
    /// delta with other edits is not checked against the file, so its count is
    /// off by those. The header's `content_hash` stays the file's, since it
    /// names the file's bytes; [`view_id`](Self::view_id) names the view.
    pub fn with_delta(mut self, delta: &Delta) -> Result<Rete, OverlayError> {
        self.set_delta(delta)?;
        Ok(self)
    }

    /// Replace the visible edits while retaining the open file and its range cache.
    /// An invalid replacement leaves the unedited base.
    pub fn set_delta(&mut self, delta: &Delta) -> Result<(), OverlayError> {
        self.clear_delta();
        let rete = self;
        if delta.is_empty() {
            return Ok(());
        }
        // Terms first: an object id of a promoted subject-only term is known
        // only once every new term is counted.
        // A graph's name is a dictionary term in a quad-index file (and in
        // the file a build writes), a plain string in a per-graph one.
        let names_are_terms = rete.header().has_quad_index() || rete.named_graph_count() == 0;
        let mut terms = TermBuilder::new(&rete.dict);
        for (q, present) in delta.iter() {
            if !present {
                continue; // a tombstone names the file's terms or nothing
            }
            terms.node(&q.0, false)?;
            terms.predicate(&q.1)?;
            terms.node(&q.2, true)?;
            if let Some(g) = q.3.as_deref().filter(|_| names_are_terms) {
                terms.node(g, false)?;
            }
        }
        let (mut ov, mut memo) = terms.finish()?;
        let dict = &rete.dict;
        let mut graphs: HashMap<Option<&str>, (Vec<Triple>, Vec<Triple>)> = HashMap::new();
        for (q, present) in delta.iter() {
            let ids = if present {
                Some(ov.encode(&mut memo, q))
            } else {
                // A tombstone matches a quad of the file or nothing: the
                // file's ids only, by the dictionary's own role rules.
                let s = memo.node(&q.0).and_then(|n| dict.node_as_subject_id(n));
                let o = memo.node(&q.2).and_then(|n| dict.node_as_object_id(n));
                match (s, memo.predicate(&q.1), o) {
                    (Some(s), Some(p), Some(o)) => Some((s, p, o)),
                    _ => None,
                }
            };
            let Some(t) = ids else { continue };
            let entry = graphs.entry(q.3.as_deref()).or_default();
            if present {
                entry.0.push(t);
                ov.adds += 1;
            } else {
                entry.1.push(t);
                ov.dels += 1;
                // The file's terms a deletion may leave unused.
                ov.tombstoned.push(dict.subject_node(t.0));
                ov.tombstoned.push(dict.object_node(t.2));
                if let Some(g) = q.3.as_deref().filter(|_| names_are_terms) {
                    if let Some(g) = memo.node(g) {
                        ov.tombstoned.push(g);
                    }
                }
            }
        }
        let mut default = None;
        let mut named: Vec<(String, Vec<Triple>, Vec<Triple>)> = Vec::new();
        for (g, (adds, dels)) in graphs {
            match g {
                None => default = Some((adds, dels)),
                Some(name) => named.push((name.to_owned(), adds, dels)),
            }
        }
        // The view's own size and identity (see the notes on `with_delta`).
        let present = delta.iter().filter(|&(_, p)| p).count() as u64;
        let absent = delta.len() as u64 - present;
        let (file_quads, file_terms) = (rete.header.quad_count, rete.header.term_count);
        let mut id = blake3::Hasher::new();
        id.update(b"rete view 1");
        id.update(&rete.header.content_hash);
        id.update(&delta.digest());
        let mut view_id = [0u8; 16];
        view_id.copy_from_slice(&id.finalize().as_bytes()[..16]);
        ov.view = Some(FileView {
            quad_count: file_quads,
            term_count: file_terms,
            id: view_id,
        });
        rete.header.quad_count = file_quads.saturating_add(present).saturating_sub(absent);
        rete.header.term_count = file_terms.saturating_add(u64::from(ov.term_count()));
        rete.dict.overlay = Some(Box::new(ov));
        if let Some((adds, dels)) = default {
            let base = Arc::clone(&rete.index);
            rete.index = Arc::new(GraphIndex::with_delta(base, adds, dels));
        }
        if !named.is_empty() {
            let base = std::mem::replace(
                &mut rete.named_graphs,
                NamedGraphsSlot::Resident(Vec::new()),
            );
            rete.named_graphs =
                NamedGraphsSlot::Overlay(Box::new(OverlayNamed::new(base, &rete.dict, named)));
        }
        Ok(())
    }

    /// This file without the delta [`with_delta`](Self::with_delta) laid
    /// over it (as it was opened). A file without one is returned as it is.
    pub fn without_delta(mut self) -> Rete {
        self.clear_delta();
        self
    }

    pub(crate) fn clear_delta(&mut self) {
        if let Some(view) = self.dict.overlay.as_ref().and_then(|ov| ov.view.as_ref()) {
            self.header.quad_count = view.quad_count;
            self.header.term_count = view.term_count;
        }
        self.dict.overlay = None;
        if let Some(d) = &self.index.delta {
            self.index = Arc::clone(&d.base);
        }
        if matches!(self.named_graphs, NamedGraphsSlot::Overlay(_)) {
            let slot = std::mem::replace(
                &mut self.named_graphs,
                NamedGraphsSlot::Resident(Vec::new()),
            );
            if let NamedGraphsSlot::Overlay(o) = slot {
                self.named_graphs = o.base;
            }
        }
    }

    /// Heap bytes the delta laid over this file holds: its terms and maps,
    /// and the edits of every graph (each order sorted so far included).
    pub fn delta_heap_bytes(&self) -> u64 {
        let terms = self.dict.overlay.as_ref().map_or(0, |ov| ov.heap_bytes());
        let default = self.index.delta().map_or(0, DeltaIndex::heap_bytes);
        let named = match &self.named_graphs {
            NamedGraphsSlot::Overlay(o) => o.heap_bytes(),
            _ => 0,
        };
        terms + default + named
    }

    /// Is `node` a term of the file that no visible quad uses any more? A
    /// walk over every node of the dictionary (a path with both ends free)
    /// skips it, as a file built from the visible quads would not hold it.
    /// Always `false` without a delta.
    #[inline]
    pub(crate) fn node_is_dead(&self, node: u32) -> bool {
        match &self.dict.overlay {
            None => false,
            Some(ov) if ov.tombstoned.is_empty() => false,
            Some(ov) => ov
                .dead
                .get_or_init(|| {
                    let mut c = ov.tombstoned.clone();
                    c.sort_unstable();
                    c.dedup();
                    c.into_iter().filter(|&n| !self.node_in_use(n)).collect()
                })
                .contains(&node),
        }
    }

    /// Does a visible quad of any graph use `node` (as subject, object or
    /// graph name)?
    fn node_in_use(&self, node: u32) -> bool {
        let d = &self.dict;
        let pats: Vec<Pattern> = d
            .node_as_subject_id(node)
            .map(|s| (Some(s), None, None))
            .into_iter()
            .chain(d.node_as_object_id(node).map(|o| (None, None, Some(o))))
            .collect();
        let used = |i: &GraphIndex| pats.iter().any(|&p| i.scan_iter(p).next().is_some());
        if used(&self.index) {
            return true;
        }
        let (base, edited) = match &self.named_graphs {
            NamedGraphsSlot::Overlay(o) => (&o.base, Some(&**o)),
            slot => (slot, None),
        };
        if let Some(o) = edited {
            for g in o.graphs.iter().filter(|g| !g.hidden(&o.base)) {
                if d.base_node_of_term(&g.name) == Some(node) || g.view(&o.base).is_some_and(used) {
                    return true;
                }
            }
        }
        let untouched = |i: usize| edited.is_none_or(|o| !o.touched.contains_key(&i));
        match base {
            NamedGraphsSlot::Quad(q) => {
                let names = d
                    .node_as_subject_id(node)
                    .and_then(|s| q.ordinal_of_id(s))
                    .is_some_and(untouched);
                names
                    || pats.iter().any(|&p| {
                        q.scan(p).is_some_and(|mut scan| {
                            scan.any(|(g, _)| q.ordinal_of_id(g).is_some_and(untouched))
                        })
                    })
            }
            _ => (0..base.count()).filter(|&i| untouched(i)).any(|i| {
                base.name_at(d, i, false)
                    .is_some_and(|n| d.base_node_of_term(n) == Some(node))
                    || base.graph_at(d, i, false).is_some_and(|(_, gi)| used(gi))
            }),
        }
    }

    /// What identifies the graph this handle shows: the file's content hash
    /// while no delta is laid over it, otherwise a hash of that hash and the
    /// delta ([`Delta::digest`]). It is a function of the file and the set of
    /// edits alone, so two handles on the same file and edits agree, in any
    /// process, and any edit that changes what a query sees changes it. A
    /// delta that cancels out (edits undone, so the sidecar holds none) is
    /// the file again, and so is its id. Unlike the header's `content_hash`,
    /// it is not the hash of any file's bytes: use it as a cache key, never
    /// to verify a download.
    pub fn view_id(&self) -> [u8; 16] {
        match self.dict.overlay.as_ref().and_then(|ov| ov.view.as_ref()) {
            Some(view) => view.id,
            None => self.header.content_hash,
        }
    }

    /// Is a delta laid over this file?
    pub fn has_delta(&self) -> bool {
        self.dict.overlay.is_some()
    }

    /// Does the delta laid over this file add any quad? The text index, built
    /// with the file, does not hold an added quad's literals.
    pub(crate) fn delta_adds(&self) -> bool {
        self.dict.overlay.as_ref().is_some_and(|ov| ov.adds > 0)
    }

    /// Is the quad `(s, p, o)` in graph `g` (`None` = default) visible: in
    /// the file and not deleted, or added? Terms are N-Triples tokens.
    pub fn contains_quad(&self, s: &str, p: &str, o: &str, g: Option<&str>) -> bool {
        let canon = |t: &str| canonical_token(t.to_owned());
        let d = &self.dict;
        let (Some(s), Some(p), Some(o)) = (
            d.subject_id(&canon(s)),
            d.predicate_id(&canon(p)),
            d.object_id(&canon(o)),
        ) else {
            return false;
        };
        let index = match g {
            None => Some(&*self.index),
            Some(g) => self.graph_index(&canon(g)),
        };
        index.is_some_and(|i| i.scan_iter((Some(s), Some(p), Some(o))).next().is_some())
    }

    /// Hand every visible quad (default graph then named graphs) to `visit`,
    /// in batches decoded together: what compiling the edited graph into a new
    /// file streams. Memory follows the caches, not the graph. The first error
    /// `visit` returns stops the walk. Check
    /// [`index_incomplete`](Self::index_incomplete) after it.
    pub fn for_each_quad<E>(
        &self,
        visit: &mut dyn FnMut(RawQuad) -> Result<(), E>,
    ) -> Result<(), E> {
        self.dump_graph(None, visit)?;
        let (base, edited) = match &self.named_graphs {
            NamedGraphsSlot::Overlay(o) => (&o.base, Some(&**o)),
            slot => (slot, None),
        };
        if let NamedGraphsSlot::Quad(q) = base {
            // The file's untouched graphs in one pass over its quad index,
            // then the edited and new graphs one by one.
            let skip: HashSet<u32> = edited
                .into_iter()
                .flat_map(|o| &o.graphs)
                .filter(|g| g.base_ordinal.is_some())
                .filter_map(|g| self.dict.base_subject_id(&g.name))
                .collect();
            quad_pass(self, q, &skip, visit)?;
            if let Some(o) = edited {
                for g in &o.graphs {
                    if !g.hidden(&o.base) {
                        self.dump_graph(Some(&g.name), visit)?;
                    }
                }
            }
            return Ok(());
        }
        for i in 0..self.named_graphs.count() {
            if let Some(name) = self.named_graphs.name_owned(&self.dict, i, true) {
                self.dump_graph(Some(&name), visit)?;
            }
        }
        Ok(())
    }

    /// Every visible triple of graph `g` to `visit`, as quads.
    fn dump_graph<E>(
        &self,
        g: Option<&str>,
        visit: &mut dyn FnMut(RawQuad) -> Result<(), E>,
    ) -> Result<(), E> {
        let mut failed: Option<E> = None;
        self.dump_each(g, |s, p, o| {
            if failed.is_none() {
                if let Err(e) = visit((s.into(), p.into(), o.into(), g.map(str::to_owned))) {
                    failed = Some(e);
                }
            }
        });
        match failed {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

/// Every quad of the named graphs of quad index `q` but those of the graphs
/// in `skip` (subject ids), decoded a batch at a time.
fn quad_pass<E>(
    rete: &Rete,
    q: &crate::quad::QuadNamed,
    skip: &HashSet<u32>,
    visit: &mut dyn FnMut(RawQuad) -> Result<(), E>,
) -> Result<(), E> {
    const BATCH: usize = 4096;
    let Some(scan) = q.scan((None, None, None)) else {
        return Ok(()); // an unreadable section: recorded by the quad index
    };
    let dict = &rete.dict;
    let mut ids: Vec<(u32, Triple)> = Vec::with_capacity(BATCH);
    let mut graph: Option<(u32, String)> = None;
    let mut flush = |ids: &mut Vec<(u32, Triple)>| -> Result<(), E> {
        let mut nodes = Vec::with_capacity(ids.len() * 3);
        let mut preds = Vec::with_capacity(ids.len());
        for &(g, (s, p, o)) in ids.iter() {
            nodes.push(dict.subject_node(g));
            nodes.push(dict.subject_node(s));
            nodes.push(dict.object_node(o));
            preds.push(p);
        }
        dict.prefetch_terms(&nodes, &preds);
        for (g, (s, p, o)) in ids.drain(..) {
            if graph.as_ref().is_none_or(|(id, _)| *id != g) {
                graph = dict.subject_term(g).map(|name| (g, name));
            }
            let (Some((_, name)), Some(s), Some(p), Some(o)) = (
                graph.as_ref(),
                dict.subject_term(s),
                dict.predicate_term(p),
                dict.object_term(o),
            ) else {
                continue;
            };
            visit((s, p, o, Some(name.clone())))?;
        }
        Ok(())
    };
    for (g, t) in scan {
        if skip.contains(&g) {
            continue;
        }
        ids.push((g, t));
        if ids.len() >= BATCH {
            flush(&mut ids)?;
        }
    }
    flush(&mut ids)
}

// ---------------------------------------------------------------- terms ---

/// The terms of a delta that the file's dictionary does not hold, and the
/// roles file terms take only in the delta. Ids are laid out above every
/// range of the file (see the module notes); [`Dictionary`] asks this only
/// for ids past its own ranges and terms it does not find.
pub(crate) struct TermOverlay {
    /// The file's counts: shared `S`, subject-only `Su`, object-only `Oo`,
    /// nodes `N = S + Su + Oo`, predicates `P`.
    s: u32,
    su: u32,
    oo: u32,
    n: u32,
    p: u32,
    /// New node `N + k` is `terms[k]`.
    terms: Vec<Box<str>>,
    node_of: HashMap<Box<str>, u32>,
    /// File subject-only nodes used as objects: object id
    /// `S + Oo + 1 + terms.len() + j` is `promoted_objects[j]`.
    promoted_objects: Vec<u32>,
    promoted_oid: HashMap<u32, u32>,
    /// File object-only nodes used as subjects (or graph names).
    promoted_subjects: HashSet<u32>,
    /// New predicate `P + 1 + k` is `preds[k]`.
    preds: Vec<Box<str>>,
    pred_of: HashMap<Box<str>, u32>,
    /// The file's size and the view's identity, set once the delta is encoded.
    view: Option<FileView>,
    /// Added and deleted quads laid over the file.
    pub(crate) adds: usize,
    pub(crate) dels: usize,
    /// Nodes of the file named by a deletion, and those of them no visible
    /// quad uses any more (found on first use).
    tombstoned: Vec<u32>,
    dead: OnceLock<HashSet<u32>>,
}

/// What the header said before a delta changed it, and the view's identity.
struct FileView {
    quad_count: u64,
    term_count: u64,
    id: [u8; 16],
}

impl TermOverlay {
    pub(crate) fn term_count(&self) -> u32 {
        (self.terms.len() + self.preds.len()) as u32
    }

    pub(crate) fn node_count(&self) -> u32 {
        self.n + self.terms.len() as u32
    }

    /// The node of an object id above the file's (`None` for the file's own).
    #[inline]
    pub(crate) fn object_node(&self, oid: u32) -> Option<u32> {
        let first = self.s.saturating_add(self.oo);
        if oid <= first {
            return None;
        }
        let j = (oid - first - 1) as usize;
        Some(match self.terms.len() {
            k if j < k => self.n + j as u32,
            k => self
                .promoted_objects
                .get(j - k)
                .copied()
                .unwrap_or(u32::MAX),
        })
    }

    /// The object id the delta gives `node` (a new node, or a file
    /// subject-only node used as an object); `None` otherwise.
    pub(crate) fn node_as_object_id(&self, _dict: &Dictionary, node: u32) -> Option<u32> {
        if node >= self.n {
            let k = node - self.n;
            return ((k as usize) < self.terms.len())
                .then(|| self.s.saturating_add(self.oo) + 1 + k);
        }
        if node >= self.s && node < self.s.saturating_add(self.su) {
            return self.promoted_oid.get(&node).copied();
        }
        None
    }

    /// The subject id the delta gives `node` (beyond the file's subjects).
    pub(crate) fn node_subject_id(&self, _dict: &Dictionary, node: u32) -> Option<u32> {
        if node >= self.n {
            return ((node - self.n) < self.terms.len() as u32).then(|| node + 1);
        }
        self.promoted_subjects.contains(&node).then(|| node + 1)
    }

    /// The term of `node`: a new term, or (a promoted subject id's node) the
    /// file's own.
    pub(crate) fn node_term(&self, dict: &Dictionary, node: u32) -> Option<String> {
        if node >= self.n {
            return self
                .terms
                .get((node - self.n) as usize)
                .map(|t| t.to_string());
        }
        dict.node_term(node)
    }

    pub(crate) fn predicate_term(&self, _dict: &Dictionary, pid: u32) -> Option<String> {
        let k = pid.checked_sub(self.p)?.checked_sub(1)?;
        self.preds.get(k as usize).map(|t| t.to_string())
    }

    pub(crate) fn predicate_id(&self, term: &str) -> Option<u32> {
        self.pred_of.get(term).copied()
    }

    /// The node of a term new to the file (either string-literal spelling).
    pub(crate) fn node_of_term(&self, term: &str) -> Option<u32> {
        let k = self.node_of.get(term).copied().or_else(|| {
            self.node_of
                .get(crate::terms::string_literal_alias(term)?.as_str())
                .copied()
        })?;
        Some(self.n + k)
    }

    /// The subject id of a term the file holds in no subject role.
    pub(crate) fn subject_id(&self, dict: &Dictionary, term: &str) -> Option<u32> {
        if let Some(node) = self.node_of_term(term) {
            return Some(node + 1);
        }
        if self.promoted_subjects.is_empty() {
            return None;
        }
        let oid = dict.base_object_id(term)?;
        let node = dict.object_node(oid);
        self.promoted_subjects.contains(&node).then(|| node + 1)
    }

    /// The object id of a term the file holds in no object role.
    pub(crate) fn object_id(&self, dict: &Dictionary, term: &str) -> Option<u32> {
        if let Some(node) = self.node_of_term(term) {
            return self.node_as_object_id(dict, node);
        }
        if self.promoted_oid.is_empty() {
            return None;
        }
        let sid = dict.base_subject_id(term)?;
        self.promoted_oid.get(&dict.subject_node(sid)).copied()
    }

    /// The object id of `node`, which the delta has given one.
    fn object_id_of(&self, node: u32) -> u32 {
        if node < self.s {
            node + 1
        } else if node < self.s + self.su {
            self.promoted_oid.get(&node).copied().unwrap_or(0)
        } else if node < self.n {
            node + 1 - self.su
        } else {
            self.s + self.oo + 1 + (node - self.n)
        }
    }

    /// The ids of a present quad, every term interned.
    fn encode<'q>(&self, memo: &mut Lookups<'_, 'q>, q: &'q RawQuad) -> Triple {
        let mut node = |t: &'q str| {
            memo.node(t)
                .or_else(|| self.node_of_term(t))
                .unwrap_or(u32::MAX - 1)
        };
        let (s, o) = (node(&q.0), node(&q.2));
        let p = memo
            .predicate(&q.1)
            .or_else(|| self.predicate_id(&q.1))
            .unwrap_or(0);
        (s + 1, p, self.object_id_of(o))
    }

    /// Heap bytes held by the delta's terms and maps (approximate).
    fn heap_bytes(&self) -> u64 {
        let strings: usize = self.terms.iter().chain(&self.preds).map(|t| t.len()).sum();
        let entries = self.terms.len() + self.preds.len();
        // A term is held twice (list and map); a map entry is ~ a key, a value
        // and a control byte, with load-factor slack.
        (2 * strings
            + entries * 64
            + self.promoted_objects.len() * 40
            + self.promoted_subjects.len() * 24) as u64
    }
}

/// The file's dictionary lookups of a delta's terms, each term looked up
/// once: an edited subject is named by several quads, a predicate by most.
struct Lookups<'d, 'q> {
    dict: &'d Dictionary,
    nodes: HashMap<&'q str, Option<u32>>,
    predicates: HashMap<&'q str, Option<u32>>,
}

impl<'q> Lookups<'_, 'q> {
    /// The file's node of `term`.
    fn node(&mut self, term: &'q str) -> Option<u32> {
        let dict = self.dict;
        *self
            .nodes
            .entry(term)
            .or_insert_with(|| dict.base_node_of_term(term))
    }

    /// The file's predicate id of `term`.
    fn predicate(&mut self, term: &'q str) -> Option<u32> {
        let dict = self.dict;
        *self
            .predicates
            .entry(term)
            .or_insert_with(|| dict.base_predicate_id(term))
    }
}

/// Interns a delta's terms against the file's dictionary.
struct TermBuilder<'d, 'q> {
    memo: Lookups<'d, 'q>,
    ov: TermOverlay,
}

impl<'d, 'q> TermBuilder<'d, 'q> {
    fn new(dict: &'d Dictionary) -> Self {
        let (s, su, oo, p) = (
            dict.shared_count(),
            dict.subject_only_count(),
            dict.object_only_count(),
            dict.predicate_count(),
        );
        TermBuilder {
            memo: Lookups {
                dict,
                nodes: HashMap::new(),
                predicates: HashMap::new(),
            },
            ov: TermOverlay {
                s,
                su,
                oo,
                n: dict.base_node_count(),
                p,
                terms: Vec::new(),
                node_of: HashMap::new(),
                promoted_objects: Vec::new(),
                promoted_oid: HashMap::new(),
                promoted_subjects: HashSet::new(),
                preds: Vec::new(),
                pred_of: HashMap::new(),
                view: None,
                adds: 0,
                dels: 0,
                tombstoned: Vec::new(),
                dead: OnceLock::new(),
            },
        }
    }

    /// The node of `term`, interned if the file lacks it. `as_object`: the
    /// role it takes (subject or graph name otherwise).
    fn node(&mut self, term: &'q str, as_object: bool) -> Result<u32, OverlayError> {
        let ov = &mut self.ov;
        if let Some(&k) = ov.node_of.get(term) {
            return Ok(ov.n + k);
        }
        match self.memo.node(term) {
            Some(node) => {
                let subject_only = node >= ov.s && node < ov.s.saturating_add(ov.su);
                if as_object && subject_only && !ov.promoted_oid.contains_key(&node) {
                    ov.promoted_objects.push(node);
                    ov.promoted_oid.insert(node, 0); // numbered by `finish`
                }
                if !as_object && node >= ov.s.saturating_add(ov.su) {
                    ov.promoted_subjects.insert(node);
                }
                Ok(node)
            }
            None => {
                let k = ov.terms.len() as u64;
                // `node + 1` is a subject id and must fit in a u32.
                if u64::from(ov.n) + k + 2 >= u64::from(u32::MAX) {
                    return Err(OverlayError(
                        "the edits add more terms than the file's id space holds".into(),
                    ));
                }
                ov.terms.push(term.into());
                ov.node_of.insert(term.into(), k as u32);
                Ok(ov.n + k as u32)
            }
        }
    }

    fn predicate(&mut self, term: &'q str) -> Result<u32, OverlayError> {
        if let Some(p) = self.memo.predicate(term) {
            return Ok(p);
        }
        let ov = &mut self.ov;
        if let Some(&p) = ov.pred_of.get(term) {
            return Ok(p);
        }
        let pid = u64::from(ov.p) + ov.preds.len() as u64 + 1;
        if pid >= u64::from(u32::MAX) {
            return Err(OverlayError(
                "the edits add more predicates than the file's id space holds".into(),
            ));
        }
        ov.preds.push(term.into());
        ov.pred_of.insert(term.into(), pid as u32);
        Ok(pid as u32)
    }

    /// Number the object ids of the promoted subject-only nodes, after the
    /// new nodes'. The lookups made so far serve the encoding.
    fn finish(mut self) -> Result<(TermOverlay, Lookups<'d, 'q>), OverlayError> {
        let ov = &mut self.ov;
        let first = u64::from(ov.s) + u64::from(ov.oo) + 1 + ov.terms.len() as u64;
        if first + ov.promoted_objects.len() as u64 >= u64::from(u32::MAX) {
            return Err(OverlayError(
                "the edits need more object ids than the file's id space holds".into(),
            ));
        }
        for (j, node) in ov.promoted_objects.iter().enumerate() {
            ov.promoted_oid.insert(*node, (first + j as u64) as u32);
        }
        Ok((self.ov, self.memo))
    }
}

// ---------------------------------------------------------------- index ---

/// The additions and tombstones of one graph over the file's index of it.
pub(crate) struct DeltaIndex {
    pub(crate) base: Arc<GraphIndex>,
    /// The base holds no triple (a new graph): nothing to merge.
    base_empty: bool,
    /// Canonical `(s, p, o)`, sorted, each once.
    adds: Vec<Triple>,
    dels: Vec<Triple>,
    /// Per permutation, the keys (`perm.forward`) sorted: built on first use.
    adds_by: [OnceLock<Vec<Triple>>; NUM_PERMS],
    dels_by: [OnceLock<Vec<Triple>>; NUM_PERMS],
}

impl GraphIndex {
    /// An index reading `base` with `adds` and `dels` (canonical `(s, p, o)`
    /// ids) laid over it: see the module notes. A triple in both counts as
    /// added.
    pub(crate) fn with_delta(
        base: Arc<GraphIndex>,
        mut adds: Vec<Triple>,
        mut dels: Vec<Triple>,
    ) -> GraphIndex {
        adds.sort_unstable();
        adds.dedup();
        dels.sort_unstable();
        dels.dedup();
        dels.retain(|t| adds.binary_search(t).is_err());
        let mut gi = GraphIndex::empty_with(base.perms());
        let base_empty = base.stores_nothing();
        gi.delta = Some(Box::new(DeltaIndex {
            base,
            base_empty,
            adds,
            dels,
            adds_by: Default::default(),
            dels_by: Default::default(),
        }));
        gi
    }

    /// The edits laid over this index, when it has some.
    pub(crate) fn delta(&self) -> Option<&DeltaIndex> {
        self.delta.as_deref()
    }
}

/// The keys of `sorted` (sorted `perm.forward` keys) whose bound prefix
/// matches `pat` (in the permutation's column order).
fn prefix_range(sorted: &[Triple], pat: [Option<u32>; 3]) -> Range<usize> {
    let lead = pat.iter().take_while(|c| c.is_some()).count();
    if lead == 0 {
        return 0..sorted.len();
    }
    let want = [
        pat[0].unwrap_or(0),
        pat[1].unwrap_or(0),
        pat[2].unwrap_or(0),
    ];
    let key = |k: &Triple| [k.0, k.1, k.2];
    let lo = sorted.partition_point(|k| key(k)[..lead] < want[..lead]);
    let hi = sorted.partition_point(|k| key(k)[..lead] <= want[..lead]);
    lo..hi.max(lo)
}

/// Does key `k` (permutation order) match `pat` (same order)?
#[inline]
fn admits(k: Triple, pat: [Option<u32>; 3]) -> bool {
    pat[0].is_none_or(|a| a == k.0)
        && pat[1].is_none_or(|b| b == k.1)
        && pat[2].is_none_or(|c| c == k.2)
}

fn matching(sorted: &[Triple], pat: [Option<u32>; 3]) -> impl Iterator<Item = Triple> + '_ {
    sorted[prefix_range(sorted, pat)]
        .iter()
        .copied()
        .filter(move |k| admits(*k, pat))
}

impl DeltaIndex {
    fn sorted<'s>(
        cell: &'s OnceLock<Vec<Triple>>,
        canonical: &[Triple],
        perm: IndexPermutation,
    ) -> &'s [Triple] {
        cell.get_or_init(|| {
            let mut keys: Vec<Triple> = canonical.iter().map(|&t| perm.forward(t)).collect();
            keys.sort_unstable();
            keys
        })
    }

    fn adds_in(&self, perm: IndexPermutation) -> &[Triple] {
        Self::sorted(&self.adds_by[perm.section_index()], &self.adds, perm)
    }

    fn dels_in(&self, perm: IndexPermutation) -> &[Triple] {
        Self::sorted(&self.dels_by[perm.section_index()], &self.dels, perm)
    }

    pub(crate) fn stores_nothing(&self) -> bool {
        self.base_empty && self.adds.is_empty()
    }

    pub(crate) fn size_hint(&self) -> Option<u64> {
        self.base
            .size_hint()
            .map(|n| n.saturating_add(self.adds.len() as u64))
    }

    /// Heap bytes of the edits (both orders built so far included).
    pub(crate) fn heap_bytes(&self) -> u64 {
        let t = std::mem::size_of::<Triple>() as u64;
        let built: u64 = self
            .adds_by
            .iter()
            .chain(&self.dels_by)
            .filter_map(|c| c.get())
            .map(|v| v.capacity() as u64)
            .sum();
        (self.adds.capacity() as u64 + self.dels.capacity() as u64 + built) * t
    }

    pub(crate) fn scan_is_ordered(&self, pattern: Pattern, perm: IndexPermutation) -> bool {
        self.base_empty || self.base.scan_is_ordered(perm, pattern)
    }

    /// The visible matches of `pattern`, in `perm`'s order when the second
    /// value says so: the base's minus the tombstones, merged with the
    /// additions. `cut` slices the base's tiles for a shard of a query on
    /// several threads; the additions then go to the one shard `cut` gives
    /// the whole of a one-tile range.
    pub(crate) fn scan<'a>(
        &'a self,
        pattern: Pattern,
        perm: IndexPermutation,
        cut: Option<Cut<'_>>,
    ) -> (Boxed<'a>, bool) {
        let pat = perm.order_pattern(pattern);
        let adds = self.adds_in(perm);
        let dels = self.dels_in(perm);
        let any_add = matching(adds, pat).next().is_some();
        let any_del = matching(dels, pat).next().is_some();
        let ordered = self.scan_is_ordered(pattern, perm);
        if !any_add && !any_del {
            // The common probe: the edits do not touch it.
            if self.base_empty {
                return (Box::new(std::iter::empty()), true);
            }
            return (
                Box::new(self.base.scan_iter_in(pattern, perm, cut)),
                ordered,
            );
        }
        let back = move |k: Triple| perm.back(k);
        if let Some(cut) = cut {
            return (self.scan_cut(pattern, perm, pat, cut), false);
        }
        if self.base_empty {
            return (Box::new(matching(adds, pat).map(back)), true);
        }
        let base = self.base.scan_iter_in(pattern, perm, None);
        if ordered {
            let merge = DeltaMerge {
                perm,
                base: (Box::new(base) as Boxed<'a>).peekable(),
                dels: (Box::new(matching(dels, pat)) as Boxed<'a>).peekable(),
                adds: (Box::new(matching(adds, pat)) as Boxed<'a>).peekable(),
            };
            return (Box::new(merge), true);
        }
        // A base stream out of order (a clustered order with no bound lead):
        // the additions first, then the base's rows that are neither deleted
        // nor added.
        let added: Vec<Triple> = matching(adds, pat).map(back).collect();
        let added_set: HashSet<Triple> = added.iter().copied().collect();
        let deleted: HashSet<Triple> = matching(dels, pat).map(back).collect();
        let rest = base.filter(move |t| !deleted.contains(t) && !added_set.contains(t));
        (Box::new(added.into_iter().chain(rest)), false)
    }

    /// [`scan`](Self::scan) for one shard: its slice of the base minus the
    /// tombstones, and, in the shard that owns them, the additions the base
    /// does not hold.
    fn scan_cut<'a>(
        &'a self,
        pattern: Pattern,
        perm: IndexPermutation,
        pat: [Option<u32>; 3],
        cut: Cut<'_>,
    ) -> Boxed<'a> {
        let back = move |k: Triple| perm.back(k);
        let deleted: HashSet<Triple> = matching(self.dels_in(perm), pat).map(back).collect();
        let base: Boxed<'a> = if self.base_empty {
            Box::new(std::iter::empty())
        } else {
            Box::new(
                self.base
                    .scan_iter_in(pattern, perm, Some(cut))
                    .filter(move |t| !deleted.contains(t)),
            )
        };
        if cut(0, 1) != (0, 1) {
            return base;
        }
        let added: Vec<Triple> = matching(self.adds_in(perm), pat)
            .map(back)
            .filter(|&(s, p, o)| {
                self.base_empty
                    || self
                        .base
                        .scan_iter((Some(s), Some(p), Some(o)))
                        .next()
                        .is_none()
            })
            .collect();
        Box::new(added.into_iter().chain(base))
    }

    /// The batched pull form of a scan (see [`GraphIndex::scan_batch`]).
    pub(crate) fn scan_batch(
        &self,
        pattern: Pattern,
        cursor: u64,
        max_rows: usize,
        perm: IndexPermutation,
    ) -> (Vec<Triple>, u64, bool) {
        let (it, _) = self.scan(pattern, perm, None);
        let skip = cursor as usize;
        let mut out: Vec<Triple> = it.skip(skip).take(max_rows + 1).collect();
        let done = out.len() <= max_rows;
        out.truncate(max_rows);
        let next = (skip + out.len()) as u64;
        out.sort_unstable();
        (out, next, done)
    }

    /// A planner estimate: the base's, plus the additions that match exactly.
    /// Tombstones are not subtracted, so the figure stays an upper bound and
    /// an estimate of 0 still means nothing matches.
    pub(crate) fn estimate(&self, pattern: Pattern, total: u64) -> f64 {
        let base = if self.base_empty {
            0.0
        } else {
            self.base.estimate_matches(pattern, total)
        };
        if pattern == (None, None, None) {
            return base + self.adds.len() as f64;
        }
        let perm = GraphIndex::best_permutation_in(self.base.perms(), pattern);
        base + matching(self.adds_in(perm), perm.order_pattern(pattern)).count() as f64
    }

    /// The stored bytes a scan of `pattern` routes to: the base's (the edits
    /// are in memory).
    pub(crate) fn routed_bytes(&self, pattern: Pattern) -> u64 {
        if self.base_empty {
            0
        } else {
            crate::bgp::routed_scan_bytes(&self.base, pattern)
        }
    }

    /// The least and greatest leading id of section `si`, the additions'
    /// included.
    pub(crate) fn leading_bounds(&self, si: usize) -> Option<(u32, u32)> {
        let perm = ALL_PERMS[si];
        let adds = self.adds_in(perm);
        let mine = match (adds.first(), adds.last()) {
            (Some(a), Some(b)) => Some((a.0, b.0)),
            _ => None,
        };
        let base = if self.base_empty {
            None
        } else {
            self.base.leading_bounds(si)
        };
        match (base, mine) {
            (Some((a, b)), Some((c, d))) => Some((a.min(c), b.max(d))),
            (x, y) => x.or(y),
        }
    }

    /// The least of `base_next(base)` and the first added leading id at or
    /// after `a` in section `si`. A leading id the base reports may have all
    /// its triples deleted: callers probe it and move on.
    pub(crate) fn next_leading_with(
        &self,
        si: usize,
        a: u32,
        base_next: impl Fn(&GraphIndex) -> Option<u32>,
    ) -> Option<u32> {
        let adds = self.adds_in(ALL_PERMS[si]);
        let i = adds.partition_point(|k| k.0 < a);
        let mine = adds.get(i).map(|k| k.0);
        let base = if self.base_empty {
            None
        } else {
            base_next(&self.base)
        };
        match (base, mine) {
            (Some(x), Some(y)) => Some(x.min(y)),
            (x, y) => x.or(y),
        }
    }
}

/// A base stream sorted in `perm`'s order, minus the tombstones, merged with
/// the additions; both edit streams are sorted keys (`perm.forward`).
struct DeltaMerge<'a> {
    perm: IndexPermutation,
    base: Peekable<Boxed<'a>>,
    dels: Peekable<Boxed<'a>>,
    adds: Peekable<Boxed<'a>>,
}

impl Iterator for DeltaMerge<'_> {
    type Item = Triple;

    fn next(&mut self) -> Option<Triple> {
        loop {
            let kb = self.base.peek().map(|&t| self.perm.forward(t));
            if let Some(kb) = kb {
                while self.dels.peek().is_some_and(|&kd| kd < kb) {
                    self.dels.next();
                }
                if self.dels.peek() == Some(&kb) {
                    self.base.next();
                    self.dels.next();
                    continue;
                }
            }
            let ka = self.adds.peek().copied();
            return match (kb, ka) {
                (None, None) => None,
                (Some(_), None) => self.base.next(),
                (None, Some(ka)) => {
                    self.adds.next();
                    Some(self.perm.back(ka))
                }
                (Some(kb), Some(ka)) => match kb.cmp(&ka) {
                    std::cmp::Ordering::Less => self.base.next(),
                    std::cmp::Ordering::Greater => {
                        self.adds.next();
                        Some(self.perm.back(ka))
                    }
                    std::cmp::Ordering::Equal => {
                        self.adds.next();
                        self.base.next()
                    }
                },
            };
        }
    }
}

// --------------------------------------------------------------- graphs ---

/// The named graphs of a file with some of them edited: the file's slot,
/// and a [`DeltaIndex`] for every edited or new graph.
pub(crate) struct OverlayNamed {
    pub(crate) base: NamedGraphsSlot,
    base_count: usize,
    /// Edited graphs of the file: its ordinal → `graphs` position.
    touched: HashMap<usize, usize>,
    /// Graphs the file lacks (ordinals `base_count..`): `graphs` positions.
    added: Vec<usize>,
    by_name: HashMap<String, usize>,
    pub(crate) graphs: Vec<EditedGraph>,
}

/// One edited (or new) named graph.
pub(crate) struct EditedGraph {
    pub(crate) name: String,
    /// The file's ordinal of the graph, when the file has it.
    pub(crate) base_ordinal: Option<usize>,
    /// Additions and tombstones, until the graph's index is built.
    pending: Mutex<Option<(Vec<Triple>, Vec<Triple>)>>,
    has_adds: bool,
    view: OnceLock<Box<GraphIndex>>,
    /// Every quad of the file's graph is deleted and nothing is added.
    empty: OnceLock<bool>,
    failed: AtomicBool,
}

impl EditedGraph {
    /// The graph's index, the edits laid over the file's: built on first use.
    fn view(&self, base: &NamedGraphsSlot) -> Option<&GraphIndex> {
        if let Some(v) = self.view.get() {
            return Some(v);
        }
        let handle = match self.base_ordinal {
            Some(i) => match base.graph_handle(i) {
                Some(h) => h,
                None => {
                    self.failed.store(true, Ordering::Relaxed);
                    return None;
                }
            },
            None => Arc::new(GraphIndex::empty_with(PermSet::ALL)),
        };
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if self.view.get().is_none() {
            let (adds, dels) = pending.take().unwrap_or_default();
            let _ = self
                .view
                .set(Box::new(GraphIndex::with_delta(handle, adds, dels)));
        }
        self.view.get().map(|v| &**v)
    }

    /// Is nothing of this graph visible? Then it is not listed.
    pub(crate) fn hidden(&self, base: &NamedGraphsSlot) -> bool {
        if self.has_adds {
            return false;
        }
        *self.empty.get_or_init(|| match self.view(base) {
            // At most one row past the tombstones is read.
            Some(v) => v.scan_iter((None, None, None)).next().is_none(),
            None => false,
        })
    }
}

impl OverlayNamed {
    fn new(
        base: NamedGraphsSlot,
        dict: &Dictionary,
        mut edits: Vec<(String, Vec<Triple>, Vec<Triple>)>,
    ) -> Self {
        // A stable order: new graphs are listed by name.
        edits.sort_by(|a, b| a.0.cmp(&b.0));
        let base_count = base.count();
        let mut touched = HashMap::new();
        let mut added = Vec::new();
        let mut by_name = HashMap::new();
        let mut graphs = Vec::new();
        for (name, adds, dels) in edits {
            let base_ordinal = base.ordinal_of(dict, &name);
            if base_ordinal.is_none() && adds.is_empty() {
                continue; // tombstones of a graph the file does not have
            }
            let at = graphs.len();
            match base_ordinal {
                Some(i) => {
                    touched.insert(i, at);
                }
                None => added.push(at),
            }
            by_name.insert(name.clone(), at);
            graphs.push(EditedGraph {
                name,
                base_ordinal,
                has_adds: !adds.is_empty(),
                pending: Mutex::new(Some((adds, dels))),
                view: OnceLock::new(),
                empty: OnceLock::new(),
                failed: AtomicBool::new(false),
            });
        }
        OverlayNamed {
            base,
            base_count,
            touched,
            added,
            by_name,
            graphs,
        }
    }

    pub(crate) fn count(&self) -> usize {
        self.base_count + self.added.len()
    }

    /// The edited graph at ordinal `i`, if it is one.
    fn edited(&self, i: usize) -> Option<&EditedGraph> {
        let at = if i < self.base_count {
            *self.touched.get(&i)?
        } else {
            *self.added.get(i - self.base_count)?
        };
        self.graphs.get(at)
    }

    /// The file's slot, when ordinal `i` is one of its graphs the edits do
    /// not touch.
    pub(crate) fn untouched_base(&self, i: usize) -> Option<&NamedGraphsSlot> {
        (i < self.base_count && !self.touched.contains_key(&i)).then_some(&self.base)
    }

    pub(crate) fn name_at<'a>(
        &'a self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<&'a str> {
        match self.edited(i) {
            Some(g) => (!g.hidden(&self.base)).then_some(g.name.as_str()),
            None if i < self.base_count => self.base.name_at(dict, i, exhaustive),
            None => None,
        }
    }

    pub(crate) fn name_owned(
        &self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<String> {
        match self.edited(i) {
            Some(g) => (!g.hidden(&self.base)).then(|| g.name.clone()),
            None if i < self.base_count => self.base.name_owned(dict, i, exhaustive),
            None => None,
        }
    }

    pub(crate) fn graph_at<'a>(
        &'a self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<(&'a str, &'a GraphIndex)> {
        match self.edited(i) {
            Some(g) if g.hidden(&self.base) => None,
            Some(g) => Some((g.name.as_str(), g.view(&self.base)?)),
            None if i < self.base_count => self.base.graph_at(dict, i, exhaustive),
            None => None,
        }
    }

    pub(crate) fn find<'a>(&'a self, dict: &Dictionary, iri: &str) -> Option<&'a GraphIndex> {
        match self.by_name.get(iri) {
            Some(&at) => self.graphs[at].view(&self.base),
            None => self.base.find(dict, iri),
        }
    }

    fn heap_bytes(&self) -> u64 {
        let t = std::mem::size_of::<Triple>() as u64;
        self.graphs
            .iter()
            .map(|g| {
                let pending = g
                    .pending
                    .lock()
                    .map(|p| {
                        p.as_ref()
                            .map_or(0, |(a, d)| (a.len() + d.len()) as u64 * t)
                    })
                    .unwrap_or(0);
                let view = g
                    .view
                    .get()
                    .and_then(|v| v.delta())
                    .map_or(0, DeltaIndex::heap_bytes);
                g.name.len() as u64 + pending + view
            })
            .sum()
    }

    fn views(&self) -> impl Iterator<Item = &GraphIndex> {
        self.graphs
            .iter()
            .filter_map(|g| g.view.get().map(|v| &**v))
    }

    pub(crate) fn load_incomplete(&self) -> bool {
        self.base.load_incomplete()
            || self.graphs.iter().any(|g| g.failed.load(Ordering::Relaxed))
            || self.views().any(GraphIndex::load_incomplete)
    }

    pub(crate) fn reset_load_failures(&self) {
        self.base.reset_load_failures();
        for g in &self.graphs {
            g.failed.store(false, Ordering::Relaxed);
        }
        for v in self.views() {
            v.reset_load_failure();
        }
    }

    pub(crate) fn directory_bytes(&self) -> u64 {
        self.base.directory_bytes() + self.views().map(GraphIndex::directory_bytes).sum::<u64>()
    }

    pub(crate) fn set_tile_cap(&self, cap: u64) {
        self.base.set_tile_cap(cap);
        for v in self.views() {
            if v.is_lazy() {
                v.set_cache_cap(cap);
            }
        }
    }

    pub(crate) fn release(&mut self, dict: &Dictionary, iri: &str) {
        if !self.by_name.contains_key(iri) {
            self.base.release(dict, iri);
        }
    }
}

#[cfg(test)]
mod tests;
